import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server";
import { AttemptJournal } from "../server/attempt-journal";
import { ModelAvailability } from "../server/local-availability";
import { deriveModelFacts } from "../server/model-facts";
import { ProviderExhaustion } from "../server/provider-exhaustion";
import { resolveRoles } from "../server/roles";
import { route, type RoutingModelFacts } from "../server/router";
import { RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput } from "../server/run-manager";
import { VersionedStore } from "../server/store";
import { localAvailabilityRpc } from "../shared/local-availability";
import type { CatalogProvider, ProviderCatalogData } from "../shared/providers";
import { runsState } from "../shared/runs";
import { defaultSettings, isProbeUrl, providerSetting, zelqioSettings, type ZelqioSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

const developer = resolveRoles({}).find(({ id }) => id === "developer")!;
const provider = (id: string, ...models: string[]): CatalogProvider => ({
  id, label: id, enabled: true, status: "ready", modes: [],
  models: models.map((model, index) => ({ id: model, label: model, selectable: true, isDefault: index === 0, thinkingOptions: [] })),
});

describe("probe URL validation", () => {
  it.each([
    "http://localhost:8080", "https://127.0.0.1:1", "http://[::1]:65535", "http://localhost:8080/health", "http://127.0.0.1:80/a?b=c",
  ])("accepts %s", url => expect(isProbeUrl(url)).toBe(true));

  it.each([
    "http://example.com:80", "http://localhost", "http://localhost:", "http://localhost:0", "http://localhost:65536", "http://localhost:08080",
    "http://user@localhost:80", "http://user:pw@localhost:80", "http://localhost:80@evil.test:80", "ftp://localhost:21", "file:///etc/passwd",
    "http://localhost:80#frag", "http://localhost:80/a#frag", "http://127.0.0.2:80", "http://0.0.0.0:80", "http://localhost.evil.test:80",
    "http://LOCALHOST:80", "HTTP://localhost:80", "http://localhost:80 /x", "http://localhost:80\\@evil.test", "localhost:80", "",
    `http://localhost:80/${"a".repeat(200)}`,
  ])("rejects %j", url => expect(isProbeUrl(url)).toBe(false));

  it("is strict in the provider setting and old settings parse unchanged", () => {
    expect(providerSetting.safeParse({ use: "primary", funding: "local", availability: { m: { probeUrl: "http://localhost:8080" } } }).success).toBe(true);
    expect(providerSetting.safeParse({ use: "primary", funding: "local", availability: { m: { probeUrl: "http://example.com:8080" } } }).success).toBe(false);
    expect(providerSetting.safeParse({ use: "primary", funding: "local", availability: { m: { probeUrl: "http://localhost:8080", extra: 1 } } }).success).toBe(false);
    const old = { use: "primary", funding: "subscription", models: ["a"] };
    expect(providerSetting.parse(old)).toEqual(old);
    expect(zelqioSettings.parse({ providers: { alpha: old } }).providers.alpha).toEqual(old);
  });
});

describe("ModelAvailability probe", () => {
  const servers: Server[] = [];
  const listen = (handler: (request: IncomingMessage, response: import("node:http").ServerResponse) => void) => new Promise<{ server: Server; url: string }>(resolve => {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, "127.0.0.1", () => resolve({ server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/` }));
  });
  afterEach(async () => {
    await Promise.all(servers.splice(0).map(server => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); })));
  });

  it("is available when the server answers, and sends no headers beyond the defaults", async () => {
    const seen: IncomingMessage[] = [];
    const { url } = await listen((request, response) => { seen.push(request); response.end("ok"); });
    expect(await new ModelAvailability().probe(url)).toBe("available");
    expect(seen).toHaveLength(1);
    expect(seen[0].method).toBe("GET");
    for (const name of ["authorization", "cookie", "proxy-authorization", "content-length", "content-type"]) expect(seen[0].headers[name]).toBeUndefined();
  });

  it("counts a 401, a 403 and a 404 as an answer and tells them apart from a ready server", async () => {
    const detailOf = async (status: number) => {
      const { url } = await listen((_request, response) => { response.statusCode = status; response.end(); });
      const availability = new ModelAvailability();
      return { state: await availability.probe(url), entry: await availability.check("p", "m", url) };
    };
    expect(await detailOf(200)).toMatchObject({ state: "available", entry: { detail: "ready" } });
    expect(await detailOf(401)).toMatchObject({ state: "available", entry: { detail: "auth_rejected" } });
    expect(await detailOf(403)).toMatchObject({ state: "available", entry: { detail: "auth_rejected" } });
    expect(await detailOf(404)).toMatchObject({ state: "available", entry: { detail: "answering" } });
  });

  it("treats a server error as not ready: the server is up but a model that is still loading cannot serve", async () => {
    for (const status of [500, 503]) {
      const { url } = await listen((_request, response) => { response.statusCode = status; response.end(); });
      const availability = new ModelAvailability();
      expect(await availability.probe(url)).toBe("unavailable");
      expect(await availability.check("p", "m", url)).toMatchObject({ availability: "unavailable", detail: "not_ready" });
    }
  });

  it("is unavailable on a closed port", async () => {
    const { server, url } = await listen((_request, response) => response.end());
    await new Promise(resolve => server.close(resolve));
    expect(await new ModelAvailability().probe(url)).toBe("unavailable");
  });

  it("is unavailable when the connection is reset", async () => {
    const { url } = await listen(request => { request.socket.destroy(); });
    expect(await new ModelAvailability().probe(url)).toBe("unavailable");
  });

  it("is unavailable by timeout when the server never answers", async () => {
    const { url } = await listen(() => undefined);
    const started = Date.now();
    expect(await new ModelAvailability({ timeoutMs: 80 }).probe(url)).toBe("unavailable");
    expect(Date.now() - started).toBeLessThan(2_000);
  });

  it("does not follow a redirect and still counts the answer", async () => {
    let target = 0;
    const second = await listen((_request, response) => { target++; response.end(); });
    const { url } = await listen((_request, response) => { response.statusCode = 302; response.setHeader("location", second.url); response.end(); });
    expect(await new ModelAvailability().probe(url)).toBe("available");
    expect(target).toBe(0);
  });

  it("never reads the body and never throws on a body that does not end", async () => {
    const { url } = await listen((_request, response) => { response.write("partial"); });
    expect(await new ModelAvailability({ timeoutMs: 500 }).probe(url)).toBe("available");
  });

  it("never requests a URL that is not a loopback probe URL, and never throws", async () => {
    const calls: string[] = [];
    const availability = new ModelAvailability({ fetch: (async (input: string) => { calls.push(input); return new Response(); }) as unknown as typeof fetch });
    expect(await availability.probe("http://example.com:80/")).toBe("unavailable");
    expect(calls).toEqual([]);
    const failing = new ModelAvailability({ fetch: (() => { throw new Error("boom"); }) as unknown as typeof fetch });
    expect(await failing.probe("http://localhost:9/")).toBe("unavailable");
  });

  describe("cache and concurrency", () => {
    const stub = (answer: () => Promise<Response>) => {
      const calls: Array<{ url: string; init?: RequestInit }> = [];
      const fetchStub = (async (url: string, init?: RequestInit) => { calls.push({ url, init }); return answer(); }) as unknown as typeof fetch;
      return { calls, fetchStub };
    };

    it("uses only a GET with redirect error and no headers", async () => {
      const { calls, fetchStub } = stub(async () => new Response(null, { status: 200 }));
      await new ModelAvailability({ fetch: fetchStub }).probe("http://localhost:9/");
      expect(calls[0].init).toMatchObject({ method: "GET", redirect: "error" });
      expect(calls[0].init?.headers).toBeUndefined();
      expect(calls[0].init?.body).toBeUndefined();
    });

    it("caches both answers for 15 seconds, then probes again", async () => {
      let now = 1_000;
      let up = true;
      const { calls, fetchStub } = stub(async () => { if (!up) throw new TypeError("fetch failed"); return new Response(null); });
      const availability = new ModelAvailability({ fetch: fetchStub, now: () => now });
      expect(await availability.probe("http://localhost:9/")).toBe("available");
      up = false;
      now += 14_999;
      expect(await availability.probe("http://localhost:9/")).toBe("available");
      expect(calls).toHaveLength(1);
      now += 1;
      expect(await availability.probe("http://localhost:9/")).toBe("unavailable");
      expect(calls).toHaveLength(2);
      up = true;
      now += 14_999;
      expect(await availability.probe("http://localhost:9/")).toBe("unavailable");
      expect(calls).toHaveLength(2);
      now += 1;
      expect(await availability.probe("http://localhost:9/")).toBe("available");
      expect(calls).toHaveLength(3);
    });

    it("shares one in-flight probe between concurrent callers", async () => {
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const { calls, fetchStub } = stub(async () => { await gate; return new Response(null); });
      const availability = new ModelAvailability({ fetch: fetchStub });
      const all = Promise.all(Array.from({ length: 10 }, () => availability.probe("http://localhost:9/")));
      await new Promise(resolve => setTimeout(resolve, 10));
      release();
      expect(await all).toEqual(Array(10).fill("available"));
      expect(calls).toHaveLength(1);
    });

    it("keeps at most 4 probes in flight", async () => {
      let active = 0;
      let peak = 0;
      const { fetchStub } = stub(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise(resolve => setTimeout(resolve, 20));
        active--;
        return new Response(null);
      });
      const availability = new ModelAvailability({ fetch: fetchStub });
      const results = await Promise.all(Array.from({ length: 12 }, (_, index) => availability.probe(`http://localhost:${9000 + index}/`)));
      expect(results).toEqual(Array(12).fill("available"));
      expect(peak).toBe(4);
    });
  });

  it("records transitions in a ring of the last 20 events", async () => {
    let now = 0;
    let up = true;
    const availability = new ModelAvailability({ fetch: (async () => { if (!up) throw new TypeError("fetch failed"); return new Response(null); }) as unknown as typeof fetch, now: () => now });
    const url = "http://localhost:9/";
    expect(await availability.check("alpha", "m", url)).toMatchObject({ availability: "available", since: 0, checkedAt: 0 });
    now = 20_000;
    expect(await availability.check("alpha", "m", url)).toMatchObject({ availability: "available", since: 0, checkedAt: 20_000 });
    up = false;
    now = 40_000;
    expect(await availability.check("alpha", "m", url)).toMatchObject({ availability: "unavailable", since: 40_000 });
    expect(availability.events()).toEqual([
      { provider: "alpha", model: "m", from: "unknown", to: "available", at: 0 },
      { provider: "alpha", model: "m", from: "available", to: "unavailable", at: 40_000 },
    ]);
    for (let index = 0; index < 30; index++) {
      up = !up;
      now += 20_000;
      await availability.check("alpha", "m", url);
    }
    const events = availability.events();
    expect(events).toHaveLength(20);
    expect(events.at(-1)?.at).toBe(now);
  });
});

describe("routing with availability", () => {
  const facts = (availability?: RoutingModelFacts["availability"], funding: RoutingModelFacts["funding"] = "local"): RoutingModelFacts => ({
    funding, permitted: true, quota: { status: "fresh", remainingPct: 70 }, availability,
  });
  const decide = (local: RoutingModelFacts["availability"]) => route({
    catalog: { providers: [provider("alpha", "m"), provider("beta", "n")], generatedAt: "2026-12-01" },
    settings: { ...defaultSettings(), strategy: "economy", providers: { alpha: { use: "primary", funding: "local" }, beta: { use: "primary", funding: "subscription" } } },
    role: developer, capability: "implement", localAllowed: { provider: "alpha", model: "m" },
    models: new Map([["alpha", new Map([["m", facts(local)]])], ["beta", new Map([["n", facts(undefined, "subscription")]])]]),
  });

  it("excludes an unavailable model with resource_unavailable and falls to the next candidate", () => {
    const decision = decide("unavailable");
    expect(decision.selected).toEqual({ provider: "beta", model: "n" });
    expect(decision.excluded).toEqual([{ target: { provider: "alpha", model: "m" }, reason: "resource_unavailable" }]);
  });

  it.each(["available", "unknown", undefined] as const)("does not exclude a model whose availability is %s", state => {
    const decision = decide(state);
    expect(decision.selected).toEqual({ provider: "alpha", model: "m" });
    expect(decision.excluded).toEqual([]);
  });

  it("derives the fact only from a probe result", () => {
    const input = {
      catalog: { providers: [provider("alpha", "m", "k")], generatedAt: "2026-12-01" } as ProviderCatalogData,
      settings: { ...defaultSettings(), providers: { alpha: { use: "primary" as const, funding: "local" as const, models: ["m", "k"] } } },
      usage: null, now: 0,
    };
    const derived = deriveModelFacts({ ...input, availability: new Map([["alpha", new Map([["m", "unavailable" as const]])]]) });
    expect(derived.get("alpha")?.get("m")?.availability).toBe("unavailable");
    expect(derived.get("alpha")?.get("k")?.availability).toBeUndefined();
    expect(deriveModelFacts(input).get("alpha")?.get("m")?.availability).toBeUndefined();
  });
});

describe("RunManager with availability", () => {
  const catalog: ProviderCatalogData = {
    generatedAt: "2026-12-01T12:00:00.000Z",
    providers: [{ ...provider("alpha", "m"), modes: [{ id: "plan", label: "Plan" }] }, { ...provider("beta", "n"), modes: [{ id: "plan", label: "Plan" }] }],
  };
  const probeUrl = "http://127.0.0.1:9/health";

  class Port implements AgentPort {
    created: CreateAgentInput[] = [];
    async create(input: CreateAgentInput) { this.created.push(input); return { id: `agent-${this.created.length}` }; }
    async snapshot(id: string): Promise<AgentSnapshot> { return { id, status: "running", lastError: null, pendingPermissions: 0, archived: false, restorable: false, lastUserMessageAt: null }; }
    async send() {}
    async stop() {}
    async lastReply() { return ""; }
    async recentActivity() { return ""; }
    async firstUserMessage() { return null; }
    async failedTools() { return []; }
    async createWorktree() { return { cwd: "/wt", workspaceId: "ws" }; }
  }

  let directory: string;
  let up: boolean;
  let probes: number;
  let now: number;
  let port: Port;
  let exhaustion: ProviderExhaustion;
  const settings = (withProbe: boolean): ZelqioSettings => ({
    ...defaultSettings(), strategy: "economy",
    providers: {
      alpha: { use: "primary", funding: "local", ...(withProbe ? { availability: { m: { probeUrl } } } : {}) },
      beta: { use: "primary", funding: "subscription" },
    },
  });
  const manager = (withProbe: boolean, withDependency = true) => {
    const availability = new ModelAvailability({
      now: () => now,
      fetch: (async () => { probes++; if (!up) throw new TypeError("fetch failed"); return new Response(null); }) as unknown as typeof fetch,
    });
    return {
      availability,
      runs: new RunManager({
        port, exhaustion, clock: () => now,
        store: new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
        attempts: new AttemptJournal(directory),
        readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings(withProbe),
        ...(withDependency ? { availability } : {}),
      }),
    };
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-availability-"));
    up = true;
    probes = 0;
    now = 1_000_000;
    port = new Port();
    exhaustion = new ProviderExhaustion(directory, () => now);
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  // The local model runs only with the owner's per-task approval; its server availability never replaces it.
  const submit = async (runs: RunManager) => {
    const proposed = await runs.proposeLocal({
      title: "local", prompt: "Reply with exactly the words: ok.", cwd: "/work/repo", role: "reviewer", capability: "review",
      target: { provider: "alpha", model: "m" }, operations: "read_only", budgetMs: 300_000, objective: "ok", acceptance: "the word ok",
    });
    return runs.decideLocal({ runId: proposed.id, proposalId: proposed.local!.id, scopeDigest: proposed.local!.scopeDigest, outcome: "approved" });
  };

  it("uses the local model while its server answers", async () => {
    await submit(manager(true).runs);
    expect(port.created[0]).toMatchObject({ provider: "alpha", model: "m" });
    expect(probes).toBe(1);
  });

  it("skips an unavailable model without touching exhaustion memory or suspension, and returns when it answers again", async () => {
    const { runs } = manager(true);
    up = false;
    const first = await submit(runs);
    // An unavailable server is not a failure: the approved run waits, queued, and nothing else is used in its place.
    expect(port.created).toHaveLength(0);
    expect(first).toMatchObject({ status: "queued", suspended: {} });
    expect(await exhaustion.active()).toEqual({});
    up = true;
    now += 15_000;
    await runs.tick();
    expect(port.created[0]).toMatchObject({ provider: "alpha", model: "m" });
    expect(await exhaustion.active()).toEqual({});
  });

  it("keeps the approved run queued, not failed, when its server is unavailable", async () => {
    up = false;
    const only = { ...settings(true), providers: { alpha: settings(true).providers.alpha } };
    const runs = new RunManager({
      port, exhaustion, clock: () => now, availability: new ModelAvailability({ now: () => now, fetch: (async () => { throw new TypeError("fetch failed"); }) as unknown as typeof fetch }),
      store: new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(directory),
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => only,
    });
    const run = await submit(runs);
    expect(run.status).toBe("queued");
    expect(port.created).toHaveLength(0);
    expect(await exhaustion.active()).toEqual({});
    expect(run.suspended).toEqual({});
  });

  it("probes nothing when no model configures a probe URL, and without the dependency behaves as before", async () => {
    const first = manager(false).runs;
    const started = await submit(first);
    expect(probes).toBe(0);
    expect(port.created[0]).toMatchObject({ provider: "alpha", model: "m" });
    await first.cancel(started.id); // one run of Zelqio Flow per local target at a time
    up = false;
    await submit(manager(true, false).runs);
    expect(probes).toBe(0);
    expect(port.created[1]).toMatchObject({ provider: "alpha", model: "m" });
  });

  it("does not probe a model that was already excluded for another reason", async () => {
    const blocked = { ...settings(true), providers: { ...settings(true).providers, alpha: { ...settings(true).providers.alpha, use: "off" as const } } };
    const gated = new RunManager({
      port, clock: () => now, availability: new ModelAvailability({ now: () => now, fetch: (async () => { probes++; return new Response(null); }) as unknown as typeof fetch }),
      store: new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(directory),
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => blocked,
    });
    await gated.submit({ prompt: "Reply with exactly the words: ok.", cwd: "/work/repo" });
    expect(probes).toBe(0);
    expect(port.created[0]).toMatchObject({ provider: "beta" });
  });
});

describe("local.availability RPC", () => {
  let directory: string;
  let cleanup: (() => void) | undefined;
  let previous: string | undefined;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-local-rpc-"));
    previous = process.env.ZELQIO_FLOW_HOME;
    process.env.ZELQIO_FLOW_HOME = directory;
  });
  afterEach(async () => {
    cleanup?.();
    cleanup = undefined;
    if (previous === undefined) delete process.env.ZELQIO_FLOW_HOME;
    else process.env.ZELQIO_FLOW_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  });

  const start = (values: unknown) => {
    const paseo = { workspaces: { list: async () => ({ entries: [] }) } } as never;
    const mock = createMockServer({ paseo }, id => (id === "general" ? { status: "ready", revision: "1", values: zelqioSettings.parse(values) } : { status: "invalid", revision: "0", error: "mock" }));
    cleanup = contribute(mock.server) as () => void;
    return mock;
  };

  it("is registered, takes no input and reports nothing without a configured probe", async () => {
    expect(localAvailabilityRpc.name).toBe("zelqio.local.availability");
    expect(localAvailabilityRpc.input.safeParse({}).success).toBe(true);
    expect(localAvailabilityRpc.input.safeParse({ url: "http://localhost:1" }).success).toBe(false);
    const mock = start({ providers: { alpha: { use: "primary", funding: "subscription" } } });
    expect(mock.methods()).toContain("zelqio.local.availability");
    expect(await mock.call(localAvailabilityRpc, {})).toEqual({ ok: true, data: { models: [], events: [] } });
  });

  it("probes configured models, hides the URL and reports the first observation", async () => {
    const server = createServer((_request, response) => { response.statusCode = 401; response.end(); });
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const mock = start({ providers: {
        alpha: { use: "primary", funding: "local", availability: { m: { probeUrl: url } } },
        off: { use: "off", funding: "local", availability: { x: { probeUrl: url } } },
      } });
      const result = await mock.call(localAvailabilityRpc, {});
      expect(result).toMatchObject({ ok: true, data: { models: [{ provider: "alpha", model: "m", availability: "available" }], events: [{ provider: "alpha", model: "m", from: "unknown", to: "available" }] } });
      expect(JSON.stringify(result)).not.toContain(url);
    } finally {
      await new Promise(resolve => { server.closeAllConnections(); server.close(resolve); });
    }
  });
});
