import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZelqioError } from "../shared/errors";
import { runsState } from "../shared/runs";
import type { ProviderCatalogData } from "../shared/providers";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";
import type { UsageSnapshot } from "../shared/usage";
import { AttemptJournal } from "../server/attempt-journal";
import { ProviderExhaustion } from "../server/provider-exhaustion";
import { classifyCreateFailure, RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput, trimHistory } from "../server/run-manager";
import { VersionedStore } from "../server/store";

const HOUR = 3_600_000;
const START = Date.parse("2026-11-27T12:00:00Z");

function provider(id: string): ProviderCatalogData["providers"][number] {
  return {
    id, label: id, status: "ready", enabled: true, source: "builtin",
    models: [{ id: `${id}-model`, label: id, isDefault: true, selectable: true, thinkingOptions: [{ id: "low", label: "Low", isDefault: false }, { id: "high", label: "High", isDefault: true }] }],
    modes: [],
  };
}

class FakePaseo implements AgentPort {
  agents = new Map<string, AgentSnapshot & { provider: string; model: string; prompt: string; sent: string[] }>();
  created: CreateAgentInput[] = [];
  byKey = new Map<string, string>();
  replies = new Map<string, string>();
  failCreate = false;
  unreadable = false;
  queues = new Map<string, { depth: number; held: boolean } | null>();
  reopened: string[] = [];
  reopenWorks = true;
  reopenable = true;

  async queue(id: string) { return this.queues.get(id) ?? null; }
  async reopen(id: string) {
    if (!this.reopenable) throw new Error("not restorable");
    this.reopened.push(id);
    if (this.reopenWorks) this.agents.get(id)!.status = "running";
  }

  async create(input: CreateAgentInput) {
    if (this.failCreate) throw Object.assign(new Error("create failed"), { name: "DaemonRpcError" });
    const known = this.byKey.get(input.key);
    if (known) return { id: known };
    this.created.push(input);
    const id = `agent-${this.agents.size + 1}`;
    this.byKey.set(input.key, id);
    this.agents.set(id, { id, status: "running", lastError: null, pendingPermissions: 0, archived: false, restorable: false, lastUserMessageAt: null, provider: input.provider, model: input.model, prompt: input.prompt, sent: [] });
    return { id };
  }
  async snapshot(id: string) {
    if (this.unreadable) throw new Error("daemon unreachable");
    return this.agents.get(id) ?? null;
  }
  async send(id: string, text: string, messageId: string) {
    const agent = this.agents.get(id)!;
    if (agent.sent.includes(messageId)) return;
    agent.sent.push(messageId);
    void text;
    agent.status = "running";
    agent.lastError = null;
  }
  async lastReply(id: string) { return this.replies.get(id) ?? null; }
  async stop(id: string) { this.agents.get(id)!.status = "idle"; }
  async recentActivity(id: string) { return `activity of ${id}`; }
  firstMessages = new Map<string, string>();
  async firstUserMessage(id: string) { return this.firstMessages.get(id) ?? null; }
  finish(id: string, reply: string) { const agent = this.agents.get(id)!; agent.status = "idle"; agent.lastError = null; this.replies.set(id, reply); }
  fail(id: string, message: string) { const agent = this.agents.get(id)!; agent.status = "error"; agent.lastError = message; }
}

describe("run manager: real orchestration loop over native agents", () => {
  let directory: string;
  let now: number;
  let paseo: FakePaseo;
  let usage: UsageSnapshot | null;
  let probeFails: boolean;
  let settings: ZelqioSettings;
  let catalog: ProviderCatalogData;

  const build = (extra: { recheckMs?: number; maxConcurrent?: number; maxAttempts?: number; stallMs?: number; roles?: import("../shared/roles").RolesConfig; exhaustion?: ProviderExhaustion } = {}) => new RunManager({
    port: paseo,
    store: new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
    attempts: new AttemptJournal(directory, () => now),
    exhaustion: extra.exhaustion,
    readCatalog: async () => catalog,
    readUsage: async () => { if (probeFails) throw new Error("probe down"); return usage; },
    readSettings: async () => settings,
    readRoles: async () => extra.roles ?? {},
    clock: () => now,
    recheckMs: extra.recheckMs ?? 5 * 60_000,
    maxConcurrent: extra.maxConcurrent,
    maxAttempts: extra.maxAttempts,
    stallMs: extra.stallMs,
  });
  const use = (id: string, use: "primary" | "auxiliary", funding: "subscription" | "free" | "consumption" = "subscription") => {
    settings = { ...settings, providers: { ...settings.providers, [id]: { use, funding } } };
  };
  const submit = (manager: RunManager) => manager.submit({ prompt: "Add a health endpoint", cwd: "/work/repo" });
  const report = (sourceId: string, remainingPct: number | null, status: "fresh" | "exhausted", resetsAt: number | null, fetchedAt = now): UsageSnapshot["reports"][number] => ({
    sourceId, status: "available", fetchedAt: new Date(fetchedAt).toISOString(),
    windows: [{ id: "five_hour", status, remainingPct, resetsAt: resetsAt === null ? null : new Date(resetsAt).toISOString(), durationSeconds: 18000 }],
  });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-runs-"));
    now = START;
    paseo = new FakePaseo();
    usage = null;
    probeFails = false;
    catalog = { providers: [provider("alpha"), provider("beta")], generatedAt: new Date(START).toISOString() };
    settings = { ...defaultSettings(), providers: {} };
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it("selects an authorized model, lets Paseo run the agent and delivers its answer", async () => {
    use("alpha", "primary");
    const manager = build();
    const run = await submit(manager);
    expect(run.status).toBe("running");
    expect(paseo.created).toHaveLength(1);
    expect(paseo.created[0]).toMatchObject({ provider: "alpha", model: "alpha-model", cwd: "/work/repo", prompt: "Add a health endpoint" });
    expect(paseo.created[0].metadata["zelqio.run"]).toBe(run.id);

    await manager.tick();
    expect((await manager.list())[0].status).toBe("running");
    paseo.finish("agent-1", "Done: /health returns 200.");
    await manager.tick();
    expect((await manager.list())[0]).toMatchObject({ status: "delivered", result: "Done: /health returns 200." });
  });

  it("records how long a worker waited for a person to answer a permission, without touching the run", async () => {
    use("alpha", "primary");
    const manager = build();
    const run = await submit(manager);
    manager.permissionRequested("agent-1", "p1", "bash");
    now = START + 5_000;
    manager.permissionRequested("agent-1", "p2", "read");
    await manager.permissionResolved("agent-1", "p2", "allow");
    now = START + 99 * 60_000;
    await manager.permissionResolved("agent-1", "p1", "allow");
    await manager.permissionResolved("agent-1", "unknown", "allow");
    const [stored] = await manager.list();
    const notes = stored.history.filter(entry => entry.note?.startsWith("waited"));
    expect(notes).toHaveLength(1);
    expect(notes[0].note).toBe("waited 99 min for a person to answer a bash request (allowed)");
    expect(stored).toMatchObject({ id: run.id, status: "running", attention: false });
  });

  it("keeps an agent that waits on its own work open, and flags it for a person when it stays quiet", async () => {
    use("alpha", "primary");
    const manager = build({ stallMs: 60_000 });
    await submit(manager);
    paseo.finish("agent-1", "Started a long command.");
    Object.assign(paseo.agents.get("agent-1")!, { waiting: true, updatedAt: START });
    await manager.tick();
    expect((await manager.list())[0]).toMatchObject({ status: "running", attention: false });

    now = START + 120_000;
    await manager.tick();
    await manager.tick();
    const [held] = await manager.list();
    expect(held).toMatchObject({ status: "running", attention: true, stall: { lastProgressAt: START } });
    expect(held.history.filter(entry => entry.kind === "stalled")).toHaveLength(1);

    paseo.agents.get("agent-1")!.waiting = false;
    await manager.tick();
    expect((await manager.list())[0]).toMatchObject({ status: "delivered", attention: false });
  });

  it("replaces a limited agent only once it no longer waits on its own work, without ever interrupting it", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build();
    await submit(manager);
    const stop = vi.spyOn(paseo, "stop");
    paseo.agents.get("agent-1")!.waiting = true;
    paseo.fail("agent-1", "You've hit your usage limit. Try again in 2 hours.");
    await manager.tick();
    let [run] = await manager.list();
    expect(run).toMatchObject({ status: "waiting_quota" });
    now = run.resumeAt! + 1;
    await manager.tick();
    [run] = await manager.list();
    expect(paseo.created).toHaveLength(1);

    paseo.agents.get("agent-1")!.waiting = false;
    now = run.resumeAt! + 1;
    await manager.tick();
    expect(paseo.created.map(item => item.provider)).toEqual(["alpha", "beta"]);
    expect(stop).not.toHaveBeenCalled();
  });

  it("does not replace an agent that woke up while the replacement was being chosen", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build();
    await submit(manager);
    paseo.fail("agent-1", "You've hit your usage limit. Try again in 2 hours.");
    const read = paseo.snapshot.bind(paseo);
    let reads = 0;
    vi.spyOn(paseo, "snapshot").mockImplementation(async id => {
      const snapshot = await read(id);
      return snapshot && ++reads > 1 ? { ...snapshot, status: "running" as const, lastError: null } : snapshot;
    });
    await manager.tick();
    expect(paseo.created).toHaveLength(1);
    expect((await manager.list())[0]).toMatchObject({ status: "waiting_quota" });
  });

  it("does not send a resume to an agent that woke up while the reset was being verified", async () => {
    use("alpha", "primary");
    const manager = build({ recheckMs: 500 });
    await submit(manager);
    paseo.fail("agent-1", "You've hit your usage limit. Try again in 2 hours.");
    await manager.tick();
    let [run] = await manager.list();
    now = run.resumeAt! + 1;
    usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
    const read = paseo.snapshot.bind(paseo);
    let reads = 0;
    vi.spyOn(paseo, "snapshot").mockImplementation(async id => {
      const snapshot = await read(id);
      return snapshot && ++reads > 1 ? { ...snapshot, status: "running" as const, lastError: null } : snapshot;
    });
    await manager.tick();
    [run] = await manager.list();
    expect(run).toMatchObject({ status: "waiting_quota", pending: null });
    expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
  });

  it("says at once that a coordinator was opened without coordination tools, and only once", async () => {
    use("alpha", "primary");
    const manager = build();
    const run = await manager.submit({ prompt: "Coordinate", cwd: "/work/repo", role: "orchestrator", capability: "coordinate" });
    manager.sessionTools("agent-1", ["zelqio_delegate"]);
    await manager.tick();
    await manager.tick();
    let [stored] = await manager.list();
    expect(stored).toMatchObject({ id: run.id, status: "running", attention: true });
    expect(stored.history.filter(entry => entry.note?.startsWith("Paseo opened this coordinator without"))).toHaveLength(1);

    // A later open that has them clears the flag; the history keeps what happened.
    manager.sessionTools("agent-1", []);
    await manager.tick();
    [stored] = await manager.list();
    expect(stored.attention).toBe(false);
  });

  it("never uses a provider the user switched off", async () => {
    use("alpha", "primary");
    use("beta", "primary");
    settings.providers.alpha = { use: "off", funding: "subscription" };
    const manager = build();
    await submit(manager);
    expect(paseo.created.map(item => item.provider)).toEqual(["beta"]);
  });

  it("fails clearly when no authorized model exists, without creating anything", async () => {
    const manager = build();
    const run = await submit(manager);
    expect(run.status).toBe("failed");
    expect(run.error).toMatch(/No authorized model/);
    expect(paseo.created).toHaveLength(0);
  });

  it("keeps the work and hands it to another authorized provider when the limit is reached", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build();
    await submit(manager);
    expect(paseo.created[0].provider).toBe("alpha");
    paseo.fail("agent-1", "You've hit your usage limit. Try again in 2 hours.");
    await manager.tick();

    const [run] = await manager.list();
    expect(run.status).toBe("running");
    expect(run.current).toMatchObject({ provider: "beta", agentId: "agent-2" });
    expect(run.suspended).toHaveProperty("alpha");
    expect(paseo.created).toHaveLength(2);
    expect(paseo.created[1].prompt).toContain("Add a health endpoint");
    expect(paseo.created[1].prompt).toContain("activity of agent-1");
    expect(paseo.agents.get("agent-1")?.archived).toBe(false);
    expect(run.history.map(entry => entry.kind)).toEqual(["queued", "started", "exhausted", "reassigned"]);

    paseo.finish("agent-2", "Done by beta.");
    await manager.tick();
    expect((await manager.list())[0]).toMatchObject({ status: "delivered", result: "Done by beta." });
  });

  it("waits for the reset and resumes the same agent exactly once", async () => {
    use("alpha", "primary");
    const manager = build();
    await submit(manager);
    paseo.fail("agent-1", "Usage limit reached. Try again in 2 hours.");
    await manager.tick();
    let [run] = await manager.list();
    expect(run).toMatchObject({ status: "waiting_quota", resumeAt: START + 2 * HOUR + 30_000 });
    expect(paseo.created).toHaveLength(1);

    now = START + HOUR;
    await manager.tick();
    expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);

    now = START + 2 * HOUR + 31_000;
    usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
    await manager.tick();
    await manager.tick();
    [run] = await manager.list();
    expect(run.status).toBe("running");
    expect(paseo.agents.get("agent-1")!.sent).toHaveLength(1);
    expect(run.history.map(entry => entry.kind)).toContain("resumed");
    expect(paseo.created).toHaveLength(1);

    paseo.finish("agent-1", "Finished after the reset.");
    await manager.tick();
    expect((await manager.list())[0]).toMatchObject({ status: "delivered", result: "Finished after the reset." });
  });

  it("does not resume while Paseo still reports the quota as exhausted, and does once fresh quota appears", async () => {
    use("alpha", "primary");
    const manager = build();
    await submit(manager);
    usage = { status: "available", reports: [report("alpha", 0, "exhausted", START + 2 * HOUR)] };
    paseo.fail("agent-1", "Usage limit reached.");
    await manager.tick();
    expect((await manager.list())[0]).toMatchObject({ status: "waiting_quota", resumeAt: START + 2 * HOUR + 30_000 });

    now = START + 2 * HOUR + 31_000;
    usage = { status: "available", reports: [report("alpha", 0, "exhausted", START + 3 * HOUR, now)] };
    await manager.tick();
    let [run] = await manager.list();
    expect(run.status).toBe("waiting_quota");
    expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
    expect(run.resumeAt).toBeGreaterThan(now);

    now = START + 3 * HOUR + 31_000;
    usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
    await manager.tick();
    [run] = await manager.list();
    expect(run.status).toBe("running");
    expect(paseo.agents.get("agent-1")!.sent).toHaveLength(1);
  });

  describe("verified reset", () => {
    const wait = async (manager: RunManager) => {
      await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      await manager.tick();
      return (await manager.list())[0];
    };

    it("resumes when Paseo reports fresh quota observed after the wait began", async () => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 50, "fresh", null, now)] };
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "running" });
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(1);
    });

    it.each([
      ["missing", () => null],
      ["stale", () => ({ status: "available", reports: [report("alpha", 80, "fresh", null, now - 10 * 60_000)] }) as UsageSnapshot],
      ["observed before the wait", () => ({ status: "available", reports: [report("alpha", 80, "fresh", null, START)] }) as UsageSnapshot],
      ["exhausted", () => ({ status: "available", reports: [report("alpha", 0, "exhausted", now + HOUR, now)] }) as UsageSnapshot],
    ])("does not resume or fail on a %s report", async (_name, make) => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      usage = make();
      await manager.tick();
      const [run] = await manager.list();
      expect(run).toMatchObject({ status: "waiting_quota", attention: false, unverifiedChecks: 1 });
      expect(run.resumeAt).toBeGreaterThanOrEqual(now + 5 * 60_000);
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
    });

    it("does not resume a provider that Paseo does not report on: nothing verifies its reset", async () => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("beta", 80, "fresh", null, now)] };
      await manager.tick();
      const [run] = await manager.list();
      expect(run).toMatchObject({ status: "waiting_quota", unverifiedChecks: 1 });
      expect(run.suspended).toHaveProperty("alpha");
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
    });

    it("keeps the exhaustion threshold and never sends a resume twice when sending it failed", async () => {
      use("alpha", "primary");
      const manager = build({ recheckMs: 500 });
      const waiting = await wait(manager);
      const reset = waiting.verifyAfter!;
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
      const send = vi.spyOn(paseo, "send").mockRejectedValueOnce(new Error("daemon unreachable"));
      await manager.tick();
      let [run] = await manager.list();
      expect(run).toMatchObject({ status: "waiting_quota", verifyAfter: reset, pending: { kind: "resume", key: `${run.id}-r1` } });
      expect(send).toHaveBeenCalledTimes(1);

      // The agent stayed idle: the send cannot be shown to have failed, so it is not repeated and a person is asked.
      for (let check = 0; check < 3; check++) {
        now = run.resumeAt! + 1;
        usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
        await manager.tick();
        [run] = await manager.list();
      }
      expect(run).toMatchObject({ status: "waiting_quota", attention: true, pending: { kind: "resume" } });
      expect(send).toHaveBeenCalledTimes(1);
      expect(run.history.filter(entry => entry.note?.startsWith("The resume could not be confirmed"))).toHaveLength(1);
      expect(run.history.filter(entry => entry.kind === "resumed")).toHaveLength(0);
    });

    it("confirms a resume whose send failed once the agent is seen running", async () => {
      use("alpha", "primary");
      const manager = build({ recheckMs: 500 });
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
      const send = vi.spyOn(paseo, "send").mockImplementationOnce(async id => {
        paseo.agents.get(id)!.status = "running"; // Delivered, but the reply was lost.
        throw new Error("connection reset");
      });
      await manager.tick();
      let [run] = await manager.list();
      expect(run).toMatchObject({ status: "waiting_quota", pending: { kind: "resume" } });

      now = run.resumeAt! + 1;
      await manager.tick();
      [run] = await manager.list();
      expect(run).toMatchObject({ status: "running", pending: null, attention: false });
      expect(run.suspended).not.toHaveProperty("alpha");
      expect(run.history.filter(entry => entry.kind === "resumed")).toHaveLength(1);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it.each([
      ["absent", "running", { status: "waiting_quota", pending: { kind: "resume" } }],
      ["latest", "running", { status: "running", pending: null }],
      ["latest", "idle", { status: "running", pending: null }],
      ["superseded", "idle", { status: "waiting_quota", pending: { kind: "resume" } }],
      ["unknown", "running", { status: "running", pending: null }],
    ] as const)("judges a resume whose send failed by the message itself (%s, %s)", async (evidence, status, expected) => {
      use("alpha", "primary");
      const read = vi.fn(async () => evidence);
      Object.assign(paseo, { messageEvidence: read });
      const manager = build({ recheckMs: 500 });
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
      const send = vi.spyOn(paseo, "send").mockImplementationOnce(async id => {
        Object.assign(paseo.agents.get(id)!, { status, lastError: undefined }); // The turn that took it cleared the limit error.
        throw new Error("connection reset");
      });
      await manager.tick();
      let [run] = await manager.list();
      now = run.resumeAt! + 1;
      await manager.tick();
      [run] = await manager.list();
      expect(run).toMatchObject(expected);
      expect(read).toHaveBeenCalledWith("agent-1", `${run.id}-r1`);
      expect(send).toHaveBeenCalledTimes(1);
      delete (paseo as { messageEvidence?: unknown }).messageEvidence;
    });

    it("keeps a running agent's resume held, stoppable and never replaced once it reads absent", async () => {
      use("alpha", "primary");
      const manager = build({ recheckMs: 500 });
      const waiting = await wait(manager);
      let evidence: "absent" | "unknown" = "absent";
      Object.assign(paseo, { messageEvidence: vi.fn(async () => evidence) });
      // A stop between marking the resume and recording its outcome: running, with the resume still pending.
      const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
      await store.update(state => ({ result: null, next: { runs: state.runs.map(entry => ({ ...entry, status: "running" as const, resumeAt: null,
        pending: { kind: "resume" as const, key: `${entry.id}-r1` } })) } }));
      Object.assign(paseo.agents.get(waiting.current!.agentId)!, { status: "running", lastError: undefined });
      const look = async () => { await manager.tick(); return (await manager.list())[0]!; };
      const held = { status: "running", pending: { kind: "resume" }, attention: true };
      expect(await look()).toMatchObject(held);
      evidence = "unknown";
      expect(await look()).toMatchObject(held);
      use("beta", "auxiliary"); // A target that could take the work over.
      Object.assign(paseo.agents.get(waiting.current!.agentId)!, { status: "closed", restorable: false });
      expect(await look()).toMatchObject({ status: "running", pending: { kind: "resume" } });
      expect(paseo.created).toHaveLength(1);
      expect((await manager.list())[0]!.history.filter(entry => entry.note?.startsWith("The timeline does not hold"))).toHaveLength(1);
      delete (paseo as { messageEvidence?: unknown }).messageEvidence;
    });

    it("keeps a waiting run held through failed reads and a session that reads closed", async () => {
      use("alpha", "primary");
      let evidence: "absent" | "unknown" | "latest" = "absent";
      Object.assign(paseo, { messageEvidence: vi.fn(async () => evidence) });
      const manager = build({ recheckMs: 500 });
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
      vi.spyOn(paseo, "send").mockImplementationOnce(async id => {
        Object.assign(paseo.agents.get(id)!, { status: "running", lastError: undefined });
        throw new Error("connection reset");
      });
      const look = async () => {
        now = (await manager.list())[0]!.resumeAt! + 1;
        await manager.tick();
        return (await manager.list())[0]!;
      };
      await manager.tick();
      expect(await look()).toMatchObject({ status: "waiting_quota", attention: true });
      evidence = "unknown";
      expect(await look()).toMatchObject({ status: "waiting_quota", pending: { kind: "resume" } });
      use("beta", "auxiliary");
      Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
      expect(await look()).toMatchObject({ status: "waiting_quota", pending: { kind: "resume" } });
      expect(paseo.created).toHaveLength(1);
      Object.assign(paseo.agents.get("agent-1")!, { status: "running" });
      evidence = "latest";
      expect(await look()).toMatchObject({ status: "running", pending: null });
      delete (paseo as { messageEvidence?: unknown }).messageEvidence;
    });

    it("does not take an agent that is only waiting on its own work as proof that a resume arrived", async () => {
      use("alpha", "primary");
      const manager = build({ recheckMs: 500 });
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
      const send = vi.spyOn(paseo, "send").mockImplementationOnce(async id => {
        Object.assign(paseo.agents.get(id)!, { status: "idle", waiting: true });
        throw new Error("connection reset");
      });
      await manager.tick();
      let [run] = await manager.list();
      now = run.resumeAt! + 1;
      await manager.tick();
      [run] = await manager.list();
      expect(run).toMatchObject({ pending: { kind: "resume" } });
      expect(run.history.filter(entry => entry.kind === "resumed")).toHaveLength(0);
      expect(send).toHaveBeenCalledTimes(1);
    });

    it("does not resume when Paseo could not produce the report of that provider", async () => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [{ sourceId: "alpha", status: "error", fetchedAt: null, windows: [] } as unknown as UsageSnapshot["reports"][number]] };
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "waiting_quota", unverifiedChecks: 1 });
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
    });

    it("does not accept a sample taken before the reset time it was waiting for", async () => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 30_000;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, waiting.resumeAt! - 30_000)] };
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "waiting_quota", unverifiedChecks: 1 });
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
    });

    // Every unverified check moved the next check time, and the sample had to be newer than that moving time, so a sample
    // taken after the reset but before the next scheduled check could never verify the wait.
    it("resumes on a sample taken after the reset even when it is older than the next scheduled check", async () => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      const reset = waiting.resumeAt!;
      expect(waiting.verifyAfter).toBe(reset);
      now = reset + 1;
      usage = null;
      await manager.tick();
      const [unverified] = await manager.list();
      expect(unverified).toMatchObject({ status: "waiting_quota", unverifiedChecks: 1, verifyAfter: reset });
      // Paseo refreshed after the reset, but before the check scheduled next: it is still a sample after the reset.
      const sampled = reset + 60_000;
      expect(sampled).toBeLessThan(unverified.resumeAt!);
      now = unverified.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, sampled)] };
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "running" });
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(1);
    });

    // The note that asks a person to look (after 6 unverified checks) is not a new wait, and must not move the threshold.
    it("still accepts a sample taken after the reset once a person has been asked to look", async () => {
      use("alpha", "primary");
      // A short check interval puts six unverified checks within the sample's freshness.
      const manager = build({ recheckMs: 500 });
      let run = await wait(manager);
      const reset = run.verifyAfter!;
      now = reset + 1;
      const sampled = now;
      for (let check = 1; check <= 6; check++) {
        now = Math.max(now, run.resumeAt!) + 1;
        await manager.tick();
        [run] = await manager.list();
      }
      expect(run).toMatchObject({ status: "waiting_quota", attention: true, unverifiedChecks: 6, verifyAfter: reset });
      expect(run.history.at(-1)!.at).toBeGreaterThan(sampled);
      now = run.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, sampled)] };
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "running" });
    });

    it("keeps the threshold while the usage probe fails, and still rejects a sample older than it", async () => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      const reset = waiting.verifyAfter!;
      now = waiting.resumeAt! + 1;
      probeFails = true;
      await manager.tick();
      const [failed] = await manager.list();
      expect(failed).toMatchObject({ status: "waiting_quota", unverifiedChecks: 1, verifyAfter: reset });
      probeFails = false;
      now = failed.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, reset - 1)] };
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "waiting_quota", unverifiedChecks: 2, verifyAfter: reset });
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
    });

    it("fixes the threshold of a wait recorded before it had one at its current check time", async () => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
      await store.update(state => ({ result: undefined, next: { ...state, runs: state.runs.map(run => ({ ...run, verifyAfter: undefined })) } }));
      const fixed = waiting.resumeAt!;
      now = fixed + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, fixed - 1)] };
      await manager.tick();
      const [unverified] = await manager.list();
      expect(unverified).toMatchObject({ status: "waiting_quota", verifyAfter: fixed });
      now = unverified.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, fixed + 60_000)] };
      await manager.tick();
      const [resumed] = await manager.list();
      expect(resumed.status).toBe("running");
      expect(resumed.verifyAfter).toBeUndefined();
    });

    it("backs off the checks once a person has been asked to look", async () => {
      use("alpha", "primary");
      const manager = build();
      let [run] = [await wait(manager)];
      const gaps: number[] = [];
      for (let check = 1; check <= 9; check++) {
        now = run.resumeAt! + 1;
        await manager.tick();
        [run] = await manager.list();
        gaps.push(run.resumeAt! - now);
      }
      expect(gaps[7]).toBeGreaterThan(gaps[5]);
      expect(Math.max(...gaps)).toBeLessThanOrEqual(6 * 60 * 60_000);
    });

    it("treats a failed usage probe as unverified", async () => {
      use("alpha", "primary");
      const manager = build();
      const waiting = await wait(manager);
      now = waiting.resumeAt! + 1;
      probeFails = true;
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "waiting_quota", unverifiedChecks: 1 });
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
    });

    it("flags attention only after the bound of unverified checks, still not failed", async () => {
      use("alpha", "primary");
      const manager = build();
      let [run] = [await wait(manager)];
      for (let check = 1; check <= 6; check++) {
        now = run.resumeAt! + 1;
        await manager.tick();
        [run] = await manager.list();
        expect(run.status).toBe("waiting_quota");
        expect(run.attention).toBe(check >= 6);
      }
      expect(run.history.at(-1)?.note).toMatch(/could not be verified/);
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
    });

    it("still reassigns to an authorized alternative when the reset is not verified", async () => {
      use("alpha", "primary");
      use("beta", "auxiliary");
      usage = { status: "available", reports: [report("beta", 0, "exhausted", START + HOUR)] };
      const manager = build();
      const waiting = await wait(manager);
      expect(waiting.status).toBe("waiting_quota");
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 0, "exhausted", now + HOUR, now), report("beta", 80, "fresh", null, now)] };
      await manager.tick();
      expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
      expect(paseo.created.map(item => item.provider)).toEqual(["alpha", "beta"]);
      expect((await manager.list())[0]).toMatchObject({ status: "running", current: { provider: "beta" } });
    });
  });

  it("delivers a resumed turn that finishes before a tick sees the agent running", async () => {
    use("alpha", "primary");
    const manager = build();
    await submit(manager);
    paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
    await manager.tick();
    const [waiting] = await manager.list();
    now = waiting.resumeAt! + 1;
    usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
    const send = vi.spyOn(paseo, "send").mockImplementation(async id => {
      paseo.finish(id, "Finished immediately after the reset");
    });

    await manager.tick();
    await Promise.all([manager.onAgentUpdate("agent-1"), manager.tick()]);
    const [run] = await manager.list();
    expect(run).toMatchObject({ status: "delivered", result: "Finished immediately after the reset", pending: null });
    expect(run.history.filter(event => event.kind === "resumed")).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("treats an ordinary failure as a failure, never as a quota problem", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build();
    await submit(manager);
    paseo.fail("agent-1", "TypeError: cannot read properties of undefined");
    await manager.tick();
    expect((await manager.list())[0]).toMatchObject({ status: "failed" });
    expect(paseo.created).toHaveLength(1);
  });

  it("never reassigns work to a pay-per-use provider", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary", "consumption");
    settings.consumptionOptIn = true;
    const manager = build();
    await submit(manager);
    paseo.fail("agent-1", "You've hit your usage limit. Try again in 1 hour.");
    await manager.tick();
    const [run] = await manager.list();
    expect(run.status).toBe("waiting_quota");
    expect(paseo.created).toHaveLength(1);
  });

  it("queues work beyond the concurrency limit and starts it when a slot frees", async () => {
    use("alpha", "primary");
    const manager = build({ maxConcurrent: 1 });
    const first = await submit(manager);
    const second = await submit(manager);
    expect(first.status).toBe("running");
    expect(second.status).toBe("queued");
    paseo.finish("agent-1", "first done");
    await manager.tick();
    const runs = await manager.list();
    expect(runs.find(run => run.id === first.id)?.status).toBe("delivered");
    expect(runs.find(run => run.id === second.id)?.status).toBe("running");
    expect(paseo.created).toHaveLength(2);
  });

  it("stops reassigning after the attempt limit and waits instead", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build({ maxAttempts: 1 });
    await submit(manager);
    paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
    await manager.tick();
    expect((await manager.list())[0].status).toBe("waiting_quota");
    expect(paseo.created).toHaveLength(1);
  });

  it("survives a restart without creating a second agent for the same attempt", async () => {
    use("alpha", "primary");
    const first = build();
    const run = await submit(first);
    // Simulate a crash after the create request was sent but before the agent id was recorded.
    const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
    await store.update(state => ({ result: undefined, next: { runs: state.runs.map(entry => ({ ...entry, current: null, pending: { kind: "create" as const, key: `${run.id}-a1` } })) } }));

    const restarted = build();
    await restarted.recoverAfterRestart();
    const [recovered] = await restarted.list();
    expect(paseo.created).toHaveLength(1);
    expect(recovered.current?.agentId).toBe("agent-1");
    expect(recovered.pending).toBeNull();
  });

  describe("a quota handoff survives a restart before the replacement agent is created", () => {
    const snapshotDirectory = async () => new Map(await Promise.all((await readdir(directory)).map(async name => [name, await readFile(join(directory, name))] as const)));
    const restoreDirectory = async (files: Map<string, Buffer>) => {
      for (const name of await readdir(directory)) await rm(join(directory, name), { recursive: true, force: true });
      for (const [name, content] of files) await writeFile(join(directory, name), content);
    };

    it("normal reassignment records the handoff, then clears it once the new agent is confirmed", async () => {
      use("alpha", "primary");
      use("beta", "auxiliary");
      const manager = build();
      await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      await manager.tick();
      const [run] = await manager.list();
      expect(run).toMatchObject({ status: "running", attempts: 2, current: { agentId: "agent-2", provider: "beta" }, pending: null });
      expect(run.handoff).toBeUndefined();
      expect(run.history.map(event => event.kind)).toContain("reassigned");
      expect(paseo.created).toHaveLength(2);
      expect(paseo.created[1].prompt).toContain("Recent activity of the previous agent");
    });

    it("re-creates the agent with the recorded target, prompt and attempt key after a crash during creation", async () => {
      use("alpha", "primary");
      use("beta", "auxiliary");
      const manager = build();
      const run = await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      let crashed: Map<string, Buffer> | undefined;
      let attempted: CreateAgentInput | undefined;
      vi.spyOn(paseo, "create").mockImplementationOnce(async input => {
        crashed = await snapshotDirectory();
        attempted = input;
        throw new Error("daemon died");
      });
      await manager.tick();
      // The process died inside create: only what was persisted before it survives.
      await restoreDirectory(crashed!);
      expect(paseo.created).toHaveLength(1);
      const [persisted] = await build().list();
      expect(persisted).toMatchObject({ status: "running", attempts: 2, pending: { kind: "create", key: `${run.id}-a2` }, current: { agentId: "agent-1" } });
      expect(persisted.handoff).toMatchObject({ key: `${run.id}-a2`, reason: "quota", fromAgentId: "agent-1", fromEpoch: 1, target: { provider: "beta", model: "beta-model" }, prompt: attempted!.prompt.split("\n\nWork in the assigned")[0] });

      // Routing and activity would now give a different answer; the recorded decision must win while it is still authorized.
      use("alpha", "primary");
      paseo.recentActivity = async () => "something else entirely";
      const restarted = build();
      await restarted.recoverAfterRestart();
      expect(paseo.created).toHaveLength(2);
      expect(paseo.created[1]).toMatchObject({ key: attempted!.key, provider: "beta", model: "beta-model", prompt: attempted!.prompt });
      const [recovered] = await restarted.list();
      expect(recovered).toMatchObject({ status: "running", attempts: 2, pending: null, current: { agentId: "agent-2", provider: "beta" } });
      expect(recovered.handoff).toBeUndefined();
      await restarted.recoverAfterRestart();
      expect(paseo.created).toHaveLength(2);
    });

    it("does not execute a recorded target the owner disabled, whether or not its creation was requested", async () => {
      for (const created of [true, false]) {
        paseo = new FakePaseo();
        settings = { ...defaultSettings(), providers: {} };
        use("alpha", "primary");
        use("beta", "auxiliary");
        const manager = build();
        const run = await submit(manager);
        paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
        if (created) vi.spyOn(paseo, "create").mockImplementationOnce(async () => { throw new Error("daemon died"); });
        else vi.spyOn(AttemptJournal.prototype, "reserve").mockRejectedValueOnce(new Error("daemon died"));
        await manager.tick().catch(() => undefined);
        expect((await build().list()).find(entry => entry.id === run.id)!.handoff).toMatchObject({ target: { provider: "beta" } });
        settings.providers.beta = { use: "off", funding: "subscription" };
        const restarted = build();
        await restarted.recoverAfterRestart();
        await restarted.tick();
        expect(paseo.created.filter(input => input.provider === "beta" && input.key.endsWith("-a2"))).toHaveLength(0);
        const after = (await restarted.list()).find(entry => entry.id === run.id)!;
        expect(after.status).toBe("failed");
        expect(after.handoff).toBeUndefined();
        if (created) expect(after).toMatchObject({ attention: true, error: expect.stringContaining("no longer authorized") });
        vi.restoreAllMocks();
      }
    });

    it("does not replace an agent that a person archived while the plugin was down", async () => {
      use("alpha", "primary");
      use("beta", "auxiliary");
      const manager = build();
      await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      vi.spyOn(AttemptJournal.prototype, "reserve").mockRejectedValueOnce(new Error("daemon died"));
      await manager.tick().catch(() => undefined);
      expect((await build().list())[0].handoff).toBeDefined();
      paseo.agents.get("agent-1")!.archived = true;
      const restarted = build();
      await restarted.recoverAfterRestart();
      expect(paseo.created).toHaveLength(1);
      expect((await restarted.list())[0]).toMatchObject({ status: "failed", error: "The agent is no longer available." });
      expect((await restarted.list())[0].handoff).toBeUndefined();
    });

    it("also re-creates it when the crash came right after the decision was recorded", async () => {
      use("alpha", "primary");
      use("beta", "auxiliary");
      const manager = build();
      const run = await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      vi.spyOn(AttemptJournal.prototype, "reserve").mockRejectedValueOnce(new Error("daemon died"));
      await manager.tick().catch(() => undefined);
      const [persisted] = await build().list();
      expect(persisted).toMatchObject({ attempts: 1, pending: null, current: { agentId: "agent-1" } });
      expect(persisted.handoff).toMatchObject({ key: `${run.id}-a2`, target: { provider: "beta", model: "beta-model" } });
      const prompt = persisted.handoff!.prompt;

      const restarted = build();
      await restarted.recoverAfterRestart();
      expect(paseo.created).toHaveLength(2);
      expect(paseo.created[1]).toMatchObject({ key: `${run.id}-a2`, provider: "beta" });
      expect(paseo.created[1].prompt.startsWith(prompt)).toBe(true);
      const [recovered] = await restarted.list();
      expect(recovered).toMatchObject({ status: "running", attempts: 2, pending: null, current: { agentId: "agent-2" } });
      expect(recovered.handoff).toBeUndefined();
    });

    it("launches a handoff that was persisted while the run waits with no resume time, when saving the pending create failed", async () => {
      use("alpha", "primary");
      use("beta", "auxiliary");
      const manager = build();
      const run = await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      vi.spyOn(AttemptJournal.prototype, "reserve").mockRejectedValueOnce(new Error("save failed"));
      await manager.tick();
      const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
      await store.update(state => ({ result: undefined, next: { runs: state.runs.map(entry => ({ ...entry, status: "waiting_quota" as const, resumeAt: null })) } }));
      const [idle] = await manager.list();
      expect(idle).toMatchObject({ status: "waiting_quota", resumeAt: null, pending: null });
      expect(idle.handoff).toMatchObject({ key: `${run.id}-a2` });
      expect(paseo.created).toHaveLength(1);

      await manager.tick();
      expect(paseo.created).toHaveLength(2);
      expect(paseo.created[1]).toMatchObject({ key: `${run.id}-a2`, provider: "beta" });
      const [launched] = await manager.list();
      expect(launched).toMatchObject({ status: "running", attempts: 2, pending: null, current: { agentId: "agent-2" } });
      expect(launched.handoff).toBeUndefined();
      await manager.tick();
      expect(paseo.created).toHaveLength(2);
    });

    it("does not replace an archived agent from a persisted handoff on a tick either", async () => {
      use("alpha", "primary");
      use("beta", "auxiliary");
      const manager = build();
      await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      vi.spyOn(AttemptJournal.prototype, "reserve").mockRejectedValueOnce(new Error("save failed"));
      await manager.tick();
      paseo.agents.get("agent-1")!.archived = true;
      await manager.tick();
      expect(paseo.created).toHaveLength(1);
      expect((await manager.list())[0]).toMatchObject({ status: "failed", error: "The agent is no longer available." });
    });
  });

  describe("an ambiguous create failure keeps the run recoverable", () => {
    const timeout = () => Object.assign(new Error("Request timed out"), { name: "DaemonConnectionError" });
    /** Paseo creates the agent under the key, then the answer is lost. */
    const lostAnswer = (times = 1) => {
      const original = paseo.create.bind(paseo);
      const spy = vi.spyOn(paseo, "create");
      for (let index = 0; index < times; index += 1) spy.mockImplementationOnce(async input => { await original(input); throw timeout(); });
    };

    it("classifies refusals as definite and everything that may have reached Paseo as ambiguous", () => {
      expect(classifyCreateFailure(new Error("Request timed out"), "agent")).toBe("ambiguous");
      expect(classifyCreateFailure(timeout(), "agent")).toBe("ambiguous");
      expect(classifyCreateFailure("boom", "agent")).toBe("ambiguous");
      expect(classifyCreateFailure(new ZelqioError("unavailable", "down"), "agent")).toBe("ambiguous");
      expect(classifyCreateFailure(new ZelqioError("internal", "oops"), "agent")).toBe("ambiguous");
      expect(classifyCreateFailure(new ZelqioError("invalid_input", "Unknown role"), "agent")).toBe("definite");
      expect(classifyCreateFailure(new ZelqioError("not_found", "no agent type"), "agent")).toBe("definite");
      expect(classifyCreateFailure(new ZelqioError("disabled", "off"), "agent")).toBe("definite");
      expect(classifyCreateFailure(Object.assign(new Error("refused"), { name: "DaemonRpcError" }), "agent")).toBe("definite");
      expect(classifyCreateFailure(Object.assign(new Error("password"), { name: "DaemonAuthenticationError" }), "agent")).toBe("definite");
      // The worktree failed before any agent request was made, whatever the error looks like.
      expect(classifyCreateFailure(timeout(), "worktree")).toBe("definite");
    });

    it("keeps the pending create, requests the same key again on the next tick and finds the agent Paseo already made", async () => {
      use("alpha", "primary");
      lostAnswer();
      const manager = build();
      const run = await submit(manager);
      expect(run).toMatchObject({ status: "running", pending: { kind: "create", key: `${run.id}-a1` }, createFailures: { key: `${run.id}-a1`, count: 1 } });
      expect(run.current).toBeNull();
      expect(paseo.created).toHaveLength(1);

      await manager.tick();
      expect(paseo.created).toHaveLength(1);
      const [recovered] = await manager.list();
      expect(recovered).toMatchObject({ status: "running", pending: null, current: { agentId: "agent-1" } });
      expect(recovered.createFailures).toBeUndefined();
      paseo.finish("agent-1", "Done.");
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "delivered", result: "Done." });
    });

    it("keeps the handoff too, and recovers the replacement under the same key", async () => {
      use("alpha", "primary");
      use("beta", "auxiliary");
      const manager = build();
      const run = await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      lostAnswer();
      await manager.tick();
      const [pending] = await manager.list();
      expect(pending).toMatchObject({ status: "running", attempts: 2, pending: { kind: "create", key: `${run.id}-a2` }, current: { agentId: "agent-1" } });
      expect(pending.handoff).toMatchObject({ key: `${run.id}-a2`, target: { provider: "beta" } });

      await manager.tick();
      expect(paseo.created).toHaveLength(2);
      const [recovered] = await manager.list();
      expect(recovered).toMatchObject({ status: "running", attempts: 2, pending: null, current: { agentId: "agent-2", provider: "beta" } });
      expect(recovered.handoff).toBeUndefined();
    });

    it("also recovers on a restart", async () => {
      use("alpha", "primary");
      lostAnswer();
      await submit(build());
      const restarted = build();
      await restarted.recoverAfterRestart();
      expect(paseo.created).toHaveLength(1);
      expect((await restarted.list())[0]).toMatchObject({ status: "running", pending: null, current: { agentId: "agent-1" } });
    });

    it("fails the run after the third consecutive ambiguous failure for the same key", async () => {
      use("alpha", "primary");
      vi.spyOn(paseo, "create").mockImplementation(async () => { throw timeout(); });
      const manager = build();
      const run = await submit(manager);
      expect(run).toMatchObject({ status: "running", createFailures: { count: 1 } });
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "running", createFailures: { count: 2 } });
      await manager.tick();
      const [failed] = await manager.list();
      expect(failed).toMatchObject({ status: "failed", pending: null, error: "Request timed out" });
      expect(failed.handoff).toBeUndefined();
      expect(paseo.create).toHaveBeenCalledTimes(3);
      await manager.tick();
      expect(paseo.create).toHaveBeenCalledTimes(3);
    });

    it("fails at once on a definite refusal, as before", async () => {
      use("alpha", "primary");
      vi.spyOn(paseo, "create").mockRejectedValueOnce(new ZelqioError("invalid_input", "Unknown agent type."));
      const run = await submit(build());
      expect(run).toMatchObject({ status: "failed", pending: null, error: "Unknown agent type." });
      expect(run.createFailures).toBeUndefined();
    });
  });

  describe("a lost agent is reassigned instead of failing the run", () => {
    it("hands a run whose agent disappeared to a replacement, with reason agent_lost and its history kept", async () => {
      use("alpha", "primary");
      const manager = build();
      const run = await submit(manager);
      Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
      await manager.tick();
      const [after] = await manager.list();
      expect(after).toMatchObject({ id: run.id, status: "running", attempts: 2, current: { agentId: "agent-2" }, pending: null });
      expect(after.handoff).toBeUndefined();
      expect(after.history.map(event => event.kind)).toEqual(["queued", "started", "reassigned"]);
      expect(paseo.created[1].key).toBe(`${run.id}-a2`);
      expect(paseo.created[1].prompt).toContain("its agent is no longer available");
    });

    it("records the handoff with reason agent_lost before the replacement is created", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
      let persisted: Awaited<ReturnType<RunManager["list"]>>[number] | undefined;
      vi.spyOn(paseo, "create").mockImplementationOnce(async () => {
        [persisted] = await build().list();
        throw new Error("daemon died");
      });
      await manager.tick();
      expect(persisted!.handoff).toMatchObject({ reason: "agent_lost", fromAgentId: "agent-1", fromEpoch: 1, target: { provider: "alpha" } });
    });

    it("still fails the run when it has no attempts left", async () => {
      use("alpha", "primary");
      const manager = build({ maxAttempts: 1 });
      await submit(manager);
      Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "failed", error: "The agent is no longer available." });
      expect(paseo.created).toHaveLength(1);
    });

    it("still fails the run when no authorized target is available", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
      settings = { ...settings, providers: {} };
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "failed", error: "The agent is no longer available." });
      expect(paseo.created).toHaveLength(1);
    });

    describe("bounded recovery of the coordinator", () => {
      it("reopens a closed restorable session once and keeps the same agent when it comes back", async () => {
        use("alpha", "primary");
        const manager = build();
        const run = await submit(manager);
        Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: true });
        await manager.tick();
        const [after] = await manager.list();
        expect(paseo.reopened).toEqual(["agent-1"]);
        expect(after).toMatchObject({ id: run.id, status: "running", attempts: 1, current: { agentId: "agent-1" }, recovery: { epoch: 1, reopens: 1 } });
        expect(paseo.created).toHaveLength(1);
        await manager.tick();
        expect(paseo.reopened).toEqual(["agent-1"]);
        expect((await manager.list())[0].attempts).toBe(1);
      });

      it("waits for a reopen to show, then replaces the agent once and never reopens twice", async () => {
        use("alpha", "primary");
        paseo.reopenWorks = false;
        const manager = build();
        await submit(manager);
        Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: true });
        await manager.tick();
        now += 30_000;
        await manager.tick();
        expect(paseo.reopened).toEqual(["agent-1"]);
        expect(paseo.created).toHaveLength(1);
        now += 31_000;
        await manager.tick();
        const [after] = await manager.list();
        expect(paseo.reopened).toEqual(["agent-1"]);
        expect(after).toMatchObject({ status: "running", attempts: 2, current: { agentId: "agent-2" } });
        expect(after.recovery).toBeUndefined();
      });

      it("replaces at once when the session cannot be restored, and when the port cannot reopen", async () => {
        use("alpha", "primary");
        const manager = build();
        await submit(manager);
        Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
        await manager.tick();
        expect(paseo.reopened).toEqual([]);
        expect((await manager.list())[0]).toMatchObject({ attempts: 2, current: { agentId: "agent-2" } });
      });

      it("never replaces under a reopen whose outcome is unknown: it holds the run for a person without looping", async () => {
        use("alpha", "primary");
        paseo.reopenable = false;
        const manager = build();
        await submit(manager);
        Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: true });
        await manager.tick();
        for (let index = 0; index < 4; index += 1) {
          now += 61_000;
          await manager.tick();
        }
        expect(paseo.created).toHaveLength(1);
        expect((await manager.list())[0]).toMatchObject({ status: "running", attempts: 1, current: { agentId: "agent-1" }, attention: true, recovery: { reopens: 1, reopened: "ambiguous" } });
        expect((await manager.list())[0].history.filter(event => event.kind === "stalled")).toHaveLength(1);
      });

      it("does not reopen a session that no longer matches the authorized provider and model", async () => {
        use("alpha", "primary");
        const manager = build();
        await submit(manager);
        Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: true, provider: "gamma" });
        await manager.tick();
        expect(paseo.reopened).toEqual([]);
        expect((await manager.list())[0]).toMatchObject({ attempts: 2, current: { agentId: "agent-2" } });
      });

      it("leaves a run whose replacement is being created to its own path", async () => {
        use("alpha", "primary");
        const manager = build();
        await submit(manager);
        Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: true });
        vi.spyOn(paseo, "create").mockImplementationOnce(async () => { throw new Error("daemon died"); });
        // Replacement creation was requested and not confirmed: the handoff stays recorded.
        paseo.reopenable = false;
        await manager.tick();
        const before = await manager.list();
        await manager.onAgentUpdate("agent-1");
        expect(await manager.list()).toEqual(before);
        expect(paseo.reopened.length).toBeLessThanOrEqual(1);
      });

      it("does not write a stale record back over a replacement confirmed while Paseo was being read", async () => {
        use("alpha", "primary");
        const manager = build();
        await submit(manager);
        paseo.unreadable = true;
        for (let index = 0; index < 3; index += 1) {
          now += 20 * 60_000;
          await manager.tick();
        }
        expect((await manager.list())[0].recovery?.probeFailures).toBeGreaterThan(0);
        paseo.unreadable = false;
        const seen = await paseo.snapshot("agent-1");
        const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
        vi.spyOn(paseo, "snapshot").mockImplementationOnce(async () => {
          // Another writer confirms a replacement while this read is in flight.
          await store.update(state => ({ result: undefined, next: runsState.parse({ runs: state.runs.map(run => ({
            ...run, attempts: 2, current: { ...run.current!, agentId: "agent-2" }, lease: undefined, recovery: { epoch: 2, reopens: 0, probeFailures: 2, probeFailedAt: now },
          })) }) }));
          return seen;
        });
        await manager.tick();
        expect((await store.update(state => ({ result: state.runs }))) [0]).toMatchObject({ attempts: 2, current: { agentId: "agent-2" } });
        expect((await manager.list())[0].recovery).toMatchObject({ epoch: 2, probeFailures: 2 });
      });

      it("creates exactly one replacement when two ticks race over a lost agent", async () => {
        use("alpha", "primary");
        const manager = build();
        await submit(manager);
        Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
        await Promise.all([manager.tick(), manager.tick(), manager.onAgentUpdate("agent-1")]);
        expect(paseo.created).toHaveLength(2);
        expect((await manager.list())[0]).toMatchObject({ attempts: 2, current: { agentId: "agent-2" } });
      });

      it("keeps an idle agent running while messages wait in its queue, and flags a held queue", async () => {
        use("alpha", "primary");
        const manager = build();
        await submit(manager);
        paseo.finish("agent-1", "Done.");
        paseo.queues.set("agent-1", { depth: 1, held: false });
        await manager.tick();
        expect((await manager.list())[0]).toMatchObject({ status: "running", attention: false });
        paseo.queues.set("agent-1", { depth: 1, held: true });
        await manager.tick();
        expect((await manager.list())[0]).toMatchObject({ status: "running", attention: true });
        paseo.queues.set("agent-1", { depth: 0, held: false });
        await manager.tick();
        expect((await manager.list())[0].status).toBe("delivered");
      });

      it("treats an unreadable queue as unknown, not as pending", async () => {
        use("alpha", "primary");
        const manager = build();
        await submit(manager);
        paseo.finish("agent-1", "Done.");
        paseo.queues.set("agent-1", null);
        await manager.tick();
        expect((await manager.list())[0].status).toBe("delivered");
      });
    });

    it("does not treat a lost agent as a quota recovery: the suspended provider is not reused without fresh quota", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      await manager.tick();
      const waiting = (await manager.list())[0];
      expect(waiting.status).toBe("waiting_quota");
      Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
      now = waiting.resumeAt! + 1;
      await manager.tick();
      expect(paseo.created).toHaveLength(1);
      expect((await manager.list())[0]).toMatchObject({ status: "failed", error: "The agent is no longer available." });
    });

    it("reassigns a lost waiting agent to the same provider once Paseo reports fresh quota after the suspension", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      await manager.tick();
      const waiting = (await manager.list())[0];
      Object.assign(paseo.agents.get("agent-1")!, { status: "closed", restorable: false });
      now = waiting.resumeAt! + 1;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "running", attempts: 2, current: { agentId: "agent-2", provider: "alpha" } });
    });
  });

  it("resumes a persisted agent that Paseo projects as closed after a daemon restart", async () => {
    use("alpha", "primary");
    const first = build();
    const run = await submit(first);
    paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
    await first.tick();
    const waiting = (await first.list())[0];
    expect(waiting.status).toBe("waiting_quota");
    const agent = paseo.agents.get("agent-1")!;
    Object.assign(agent, { status: "closed", restorable: true });

    const restarted = build();
    await restarted.recoverAfterRestart();
    expect((await restarted.list())[0]).toEqual(waiting);
    now = waiting.resumeAt! + 1;
    usage = { status: "available", reports: [report("alpha", 95, "fresh", null)] };
    await restarted.tick();
    await restarted.tick();
    paseo.finish("agent-1", "Delivered after restart");
    await restarted.onAgentUpdate(agent.id);
    expect((await restarted.list())[0]).toMatchObject({
      id: run.id, status: "delivered", result: "Delivered after restart", current: { agentId: agent.id }, attempts: 1,
    });
    expect(agent.sent).toHaveLength(1);
    expect(paseo.created).toHaveLength(1);
  });

  it("can be cancelled and then ignores the agent", async () => {
    use("alpha", "primary");
    const manager = build();
    const run = await submit(manager);
    await manager.cancel(run.id);
    paseo.finish("agent-1", "late");
    await manager.tick();
    expect((await manager.list())[0].status).toBe("cancelled");
  });

  it("settles a failed creation as not_launched so repeated failures do not consume attempt slots", async () => {
    use("alpha", "primary");
    paseo.failCreate = true;
    const manager = build({ maxConcurrent: 1 });
    for (let index = 0; index < 3; index++) expect((await submit(manager)).status).toBe("failed");
    const entries = (await new AttemptJournal(directory, () => now).read()).entries;
    expect(entries).toHaveLength(3);
    expect(entries.every(item => item.status === "settled" && item.outcome === "not_launched")).toBe(true);
    paseo.failCreate = false;
    expect((await submit(manager)).status).toBe("running");
  });

  it("reconciles a reserved attempt of a terminal run after a restart", async () => {
    use("alpha", "primary");
    paseo.failCreate = true;
    vi.spyOn(AttemptJournal.prototype, "settle").mockResolvedValueOnce({ status: "blocked" });
    const manager = build({ maxConcurrent: 1 });
    expect((await submit(manager)).status).toBe("failed");
    expect((await new AttemptJournal(directory, () => now).read()).entries[0].status).toBe("reserved");
    await build({ maxConcurrent: 1 }).recoverAfterRestart();
    expect((await new AttemptJournal(directory, () => now).read()).entries[0]).toMatchObject({ status: "settled", outcome: "not_launched" });
  });

  it("adopts an agent created natively and then handles its limit like any other run", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build();
    const native = await paseo.create({ key: "native-1", provider: "alpha", model: "alpha-model", cwd: "/work/repo", prompt: "Refactor the parser", title: "t", metadata: {} });
    paseo.firstMessages.set(native.id, "Refactor the parser");
    const adopted = await manager.adopt({ agentId: native.id, provider: "alpha", model: "alpha-model", cwd: "/work/repo" });
    expect(adopted).toMatchObject({ status: "running", prompt: "Refactor the parser" });
    expect((await manager.adopt({ agentId: native.id, provider: "alpha", model: "alpha-model", cwd: "/work/repo" })).id).toBe(adopted.id);
    expect(await manager.list()).toHaveLength(1);

    paseo.fail(native.id, "Usage limit reached. Try again in 3 hours.");
    await manager.tick();
    const [run] = await manager.list();
    expect(run.current?.provider).toBe("beta");
    expect(paseo.created.at(-1)?.prompt).toContain("Refactor the parser");
  });

  it("reads a limit that arrives as the last reply of a finished turn, not as an error", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build();
    await submit(manager);
    paseo.finish("agent-1", "You've hit your limit \u00b7 resets in 3 hours");
    await manager.tick();
    const [run] = await manager.list();
    expect(run.status).toBe("running");
    expect(run.current?.provider).toBe("beta");
    expect(run.history.map(entry => entry.kind)).toContain("exhausted");
  });

  it("does not mistake a long normal answer that mentions limits for a limit", async () => {
    use("alpha", "primary");
    const manager = build();
    await submit(manager);
    paseo.finish("agent-1", `Implemented the endpoint. ${"The rate limit and usage limit settings are documented. ".repeat(12)}`);
    await manager.tick();
    expect((await manager.list())[0].status).toBe("delivered");
  });

  it("uses the structured error from the turn that failed, including its code", async () => {
    use("alpha", "primary");
    const manager = build();
    await submit(manager);
    paseo.agents.get("agent-1")!.status = "error";
    await manager.onAgentUpdate("agent-1", { error: { message: "Request failed", code: "usage_limit_exceeded" } });
    expect((await manager.list())[0].status).toBe("waiting_quota");
  });

  it("stops acting when the user wrote to the agent after the limit", async () => {
    use("alpha", "primary");
    const manager = build();
    await submit(manager);
    paseo.agents.get("agent-1")!.lastUserMessageAt = START - 1000;
    paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
    await manager.tick();
    expect((await manager.list())[0].status).toBe("waiting_quota");
    paseo.agents.get("agent-1")!.lastUserMessageAt = START + 10 * 60_000;
    now = START + HOUR + 60_000;
    await manager.tick();
    const [run] = await manager.list();
    expect(run.status).toBe("cancelled");
    expect(run.history.at(-1)?.note).toMatch(/took over/);
    expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
  });

  it("notices a user turn while waiting even when the initial prompt had no native user timestamp", async () => {
    use("alpha", "primary");
    const manager = build();
    const run = await submit(manager);
    paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
    await manager.onAgentUpdate("agent-1");
    expect((await manager.list())[0]).toMatchObject({ status: "waiting_quota", userBaseline: null });

    // An older user entry can appear after the agent timeline is restored.
    paseo.agents.get("agent-1")!.lastUserMessageAt = START - 1000;
    await manager.onAgentUpdate("agent-1");
    expect((await manager.list())[0].status).toBe("waiting_quota");

    now += 1000;
    paseo.agents.get("agent-1")!.lastUserMessageAt = now;
    paseo.finish("agent-1", "Finished by the user");
    await manager.onAgentUpdate("agent-1");
    expect((await manager.list())[0]).toMatchObject({ id: run.id, status: "cancelled" });
    now += 2 * HOUR;
    await manager.tick();
    expect(paseo.agents.get("agent-1")!.sent).toHaveLength(0);
  });

  it("removes credentials before passing conversation text to another provider", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build();
    await manager.submit({ prompt: "Use token=abcd1234efgh5678ijkl to call the API", cwd: "/work/repo" });
    paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
    await manager.tick();
    expect(paseo.created[1].prompt).not.toContain("abcd1234efgh5678ijkl");
    expect(paseo.created[1].prompt).toContain("[redacted]");
  });

  it("chooses a reasoning level for the model from the request and the strategy", async () => {
    use("alpha", "primary");
    const manager = build();
    await manager.submit({ prompt: "Fix a typo", cwd: "/work/repo" });
    expect(paseo.created[0].thinkingOptionId).toBe("low");
    await manager.submit({ prompt: "Redesign the module", cwd: "/work/repo", complexity: "high" });
    expect(paseo.created[1].thinkingOptionId).toBe("high");
  });

  it("honours a role's preferred provider and a custom role the user defined", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build({ roles: {
      overrides: { developer: { candidates: [{ provider: "beta" }] } },
      custom: [{ id: "doc_writer", kind: "custom", label: "Doc writer", capabilities: ["docs"], candidates: [{ provider: "alpha" }] }],
    } });
    await manager.submit({ prompt: "Implement it", cwd: "/work/repo" });
    await manager.submit({ prompt: "Write the docs", cwd: "/work/repo", role: "doc_writer", capability: "docs" });
    expect(paseo.created.map(item => item.provider)).toEqual(["beta", "alpha"]);
    await expect(manager.submit({ prompt: "x", cwd: "/work/repo", role: "nobody" })).rejects.toThrow(/Unknown role/);
  });
  describe("stall detection", () => {
    const MINUTE = 60_000;
    const quiet = (id: string, since: number) => { paseo.agents.get(id)!.updatedAt = since; };

    it("flags a running agent that made no progress for a long time, once, without touching it", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      quiet("agent-1", now);
      now += 44 * MINUTE;
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "running", attention: false });
      now += 2 * MINUTE;
      await manager.tick();
      await manager.tick();
      const [run] = await manager.list();
      expect(run).toMatchObject({ status: "running", attention: true, stall: { lastProgressAt: START } });
      expect(run.history.filter(event => event.kind === "stalled")).toEqual([
        expect.objectContaining({ agentId: "agent-1", note: "no progress for 46 minutes" }),
      ]);
      expect(paseo.created).toHaveLength(1);
      expect(paseo.agents.get("agent-1")).toMatchObject({ status: "running", sent: [] });
    });

    it("clears the flag when the agent makes progress again", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      quiet("agent-1", now);
      now += 60 * MINUTE;
      await manager.tick();
      expect((await manager.list())[0].stall).toBeDefined();
      quiet("agent-1", now - MINUTE);
      await manager.tick();
      const [run] = await manager.list();
      expect(run).toMatchObject({ attention: false });
      expect(run).not.toHaveProperty("stall");
      expect(run.history.map(event => event.kind).slice(-2)).toEqual(["stalled", "progress"]);
    });

    it("uses the turn start when the agent has no later update, and a configured threshold", async () => {
      use("alpha", "primary");
      const manager = build({ stallMs: 10 * MINUTE });
      await submit(manager);
      paseo.agents.get("agent-1")!.turnStartedAt = now;
      now += 11 * MINUTE;
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ attention: true, stall: { lastProgressAt: START } });
    });

    it("never flags an agent that waits for a permission the user must answer", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      quiet("agent-1", now);
      paseo.agents.get("agent-1")!.pendingPermissions = 1;
      now += 3 * HOUR;
      await manager.tick();
      const [run] = await manager.list();
      expect(run).toMatchObject({ attention: true });
      expect(run).not.toHaveProperty("stall");
      expect(run.history.some(event => event.kind === "stalled")).toBe(false);
    });

    it("replaces the stall flag with the permission request when one appears", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      quiet("agent-1", now);
      now += HOUR;
      await manager.tick();
      expect((await manager.list())[0].stall).toBeDefined();
      paseo.agents.get("agent-1")!.pendingPermissions = 1;
      await manager.tick();
      const [run] = await manager.list();
      expect(run).toMatchObject({ attention: true });
      expect(run).not.toHaveProperty("stall");
    });

    it("does not confuse a stall with waiting for quota", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      quiet("agent-1", now);
      now += HOUR;
      await manager.tick();
      expect((await manager.list())[0].stall).toBeDefined();
      paseo.fail("agent-1", "Usage limit reached. Try again in 1 hour.");
      await manager.tick();
      const waiting = (await manager.list())[0];
      expect(waiting).toMatchObject({ status: "waiting_quota", attention: false });
      expect(waiting).not.toHaveProperty("stall");
      now += 5 * HOUR;
      await manager.tick();
      expect((await manager.list())[0].history.filter(event => event.kind === "stalled")).toHaveLength(1);
    });

    it("does not flag an agent without a known update time or when the check is off", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      now += 5 * HOUR;
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ attention: false });
      expect((await manager.list())[0]).not.toHaveProperty("stall");
      const off = build({ stallMs: 0 });
      quiet("agent-1", START);
      await off.tick();
      expect((await off.list())[0]).not.toHaveProperty("stall");
    });

    it("clears the flag when the run delivers its answer", async () => {
      use("alpha", "primary");
      const manager = build();
      await submit(manager);
      quiet("agent-1", now);
      now += HOUR;
      await manager.tick();
      paseo.finish("agent-1", "Done.");
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "delivered", attention: false });
      expect((await manager.list())[0]).not.toHaveProperty("stall");
    });
  });

  it("keeps the first message of an adopted agent once it exists, so a handoff can carry the task", async () => {
    use("alpha", "primary");
    use("beta", "auxiliary");
    const manager = build();
    const native = await paseo.create({ key: "native-2", provider: "alpha", model: "alpha-model", cwd: "/work/repo", prompt: "x", title: "t", metadata: {} });
    const adopted = await manager.adopt({ agentId: native.id, provider: "alpha", model: "alpha-model", cwd: "/work/repo" });
    expect(adopted.prompt).toMatch(/previous agent's conversation/);
    paseo.firstMessages.set(native.id, "Document the parser");
    await manager.tick();
    expect((await manager.list())[0].prompt).toBe("Document the parser");
  });
  describe("a limit is remembered across runs", () => {
    const LIMIT = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 159h47m13s.";
    const RESET = START + (159 * 3600 + 47 * 60 + 13) * 1000;
    const remember = () => new ProviderExhaustion(directory, () => now);
    const exhaustAlpha = async (manager: RunManager) => {
      await submit(manager);
      paseo.fail(`agent-${paseo.agents.size}`, LIMIT);
      await manager.tick();
    };
    beforeEach(() => {
      use("alpha", "primary");
      use("beta", "auxiliary");
    });

    it("starts the next run on the next candidate at once, without a wasted turn", async () => {
      const manager = build({ exhaustion: remember() });
      await exhaustAlpha(manager);
      expect(paseo.created.map(item => item.provider)).toEqual(["alpha", "beta"]);
      await submit(manager);
      expect(paseo.created.map(item => item.provider)).toEqual(["alpha", "beta", "beta"]);
      expect(await remember().active()).toEqual({ alpha: START });
    });

    it("admits the provider again once the reset time has passed, and refreshes the record if it is still exhausted", async () => {
      const manager = build({ exhaustion: remember() });
      await exhaustAlpha(manager);
      now = RESET - 1000;
      await submit(manager);
      expect(paseo.created.at(-1)?.provider).toBe("beta");
      now = RESET + 1000;
      await submit(manager);
      expect(paseo.created.at(-1)?.provider).toBe("alpha");
      paseo.fail(`agent-${paseo.agents.size}`, "Quota reached.");
      await manager.tick();
      expect(await remember().active()).toEqual({ alpha: now });
    });

    it("excludes a provider for six hours when no reset time is known", async () => {
      const manager = build({ exhaustion: remember() });
      await submit(manager);
      paseo.fail("agent-1", "Quota reached.");
      await manager.tick();
      now = START + 6 * HOUR - 1000;
      await submit(manager);
      expect(paseo.created.at(-1)?.provider).toBe("beta");
      now = START + 6 * HOUR + 1000;
      await submit(manager);
      expect(paseo.created.at(-1)?.provider).toBe("alpha");
    });

    it("is cleared by a Paseo report for the provider that is newer than the record", async () => {
      const manager = build({ exhaustion: remember() });
      await exhaustAlpha(manager);
      now = START + HOUR;
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, START - 60_000)] };
      await submit(manager);
      expect(paseo.created.at(-1)?.provider).toBe("beta");
      usage = { status: "available", reports: [report("alpha", 80, "fresh", null, now)] };
      await submit(manager);
      expect(paseo.created.at(-1)?.provider).toBe("alpha");
      expect(await remember().active()).toEqual({});
    });

    it("keeps providers independent", async () => {
      catalog = { ...catalog, providers: [...catalog.providers, provider("gamma")] };
      use("gamma", "auxiliary");
      const manager = build({ exhaustion: remember() });
      await exhaustAlpha(manager);
      paseo.fail(`agent-${paseo.agents.size}`, LIMIT);
      await manager.tick();
      expect(paseo.created.map(item => item.provider)).toEqual(["alpha", "beta", "gamma"]);
      await submit(manager);
      expect(paseo.created.at(-1)?.provider).toBe("gamma");
      expect(Object.keys(await remember().active()).sort()).toEqual(["alpha", "beta"]);
    });

    it("survives a restart, and old state without the file works", async () => {
      expect(await readdir(directory)).not.toContain("provider-exhaustion.json");
      await submit(build({ exhaustion: remember() }));
      expect(paseo.created.at(-1)?.provider).toBe("alpha");
      paseo.fail("agent-1", LIMIT);
      await build({ exhaustion: remember() }).tick();
      expect(await readdir(directory)).toContain("provider-exhaustion.json");
      await submit(build({ exhaustion: remember() }));
      expect(paseo.created.at(-1)?.provider).toBe("beta");
    });

    it("does not remember a transient rate limit", async () => {
      const manager = build({ exhaustion: remember() });
      await submit(manager);
      paseo.fail("agent-1", "429 Too many requests. Try again in 1 minute.");
      await manager.tick();
      expect(await remember().active()).toEqual({});
    });
  });

});

it("never trims away the note that holds a pending resume", () => {
  const mark = { at: 1, kind: "waiting" as const, note: "The timeline does not hold the resume; it is not sent again until a person checks the agent." };
  const later = Array.from({ length: 250 }, (_, at) => ({ at: at + 2, kind: "progress" as const }));
  const run = (history: unknown[], pending: unknown = { kind: "resume", key: "run-r1" }) => ({ history, pending }) as never;
  const kept = trimHistory(run([mark, ...later]));
  expect(kept).toHaveLength(200);
  expect(kept[0]).toEqual(mark);
  // Released resumes and runs with nothing pending keep only the newest entries.
  expect(trimHistory(run([mark, ...later], null))).not.toContainEqual(mark);
  expect(trimHistory(run([mark, { at: 1, kind: "resumed" }, ...later]))).not.toContainEqual(mark);
});
