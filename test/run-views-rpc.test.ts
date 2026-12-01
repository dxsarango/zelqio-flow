import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server";
import { buildRunPage } from "../server/run-views";
import { VersionedStore } from "../server/store";
import { runsGetRpc, runsPageRpc, runViewLimits } from "../shared/run-views";
import { runRecord, runsListRpc, runsState, type RunRecord } from "../shared/runs";
import { zelqioSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

const MARKER = "PROMPT-MARKER-TEXT";
const NOW = 1_800_000_000_000;

function run(id: string, change: Partial<RunRecord> = {}): RunRecord {
  return runRecord.parse({
    id, prompt: MARKER, role: "developer", capability: "implement", complexity: null, cwd: "/work/repo", status: "delivered",
    current: null, attempts: 1, suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: 42,
    attention: false, result: MARKER, error: MARKER, history: [], createdAt: NOW - 5000, updatedAt: NOW - 1000, ...change,
  });
}

describe("runs.page and runs.get", () => {
  let directory: string;
  let cleanup: (() => void) | undefined;
  let previous: string | undefined;

  const start = () => {
    const values = zelqioSettings.parse({});
    const paseo = { workspaces: { list: async () => ({ entries: [] }) } } as never;
    const mock = createMockServer({ paseo }, id => (id === "general" ? { status: "ready", revision: "1", values } : { status: "invalid", revision: "0", error: "mock" }));
    cleanup = contribute(mock.server) as () => void;
    return mock;
  };
  const seed = (runs: RunRecord[]) => new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }).save({ runs });
  const page = async (mock: ReturnType<typeof start>, input: Record<string, unknown> = {}) => {
    const result = await mock.call(runsPageRpc, input as never);
    if (!result.ok) throw new Error(`expected data, got ${result.error.code}`);
    return result.data;
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-run-views-"));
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

  it("registers both RPCs and keeps runs.list as it was", () => {
    const methods = start().methods();
    expect(methods).toEqual(expect.arrayContaining(["zelqio.runs.page", "zelqio.runs.get", "zelqio.runs.list"]));
    expect(runsListRpc.input.safeParse({}).success).toBe(true);
    expect(runsListRpc.input.safeParse({ limit: 1 }).success).toBe(false);
  });

  it("has strict inputs", () => {
    const input = runsPageRpc.input;
    expect(input.safeParse({}).success).toBe(true);
    expect(input.safeParse({ cursor: "abc", limit: 100, status: "failed", projectKey: "/work/repo", provider: "codex", parentRunId: null }).success).toBe(true);
    expect(input.safeParse({ parentRunId: "coord" }).success).toBe(true);
    for (const bad of [{ limit: 0 }, { limit: 101 }, { limit: 1.5 }, { status: "paused" }, { cursor: "" }, { parentRunId: "a b" }, { cwd: "/x" }, { sha: "a".repeat(40) }, { path: "/x" }]) {
      expect(input.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(runsGetRpc.input.safeParse({ id: "r1" }).success).toBe(true);
    for (const bad of [{}, { id: "../x" }, { id: "r1", extra: 1 }, { id: "" }]) expect(runsGetRpc.input.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
  });

  it("returns an empty page without runs", async () => {
    expect(await page(start())).toMatchObject({ items: [], nextCursor: null, total: 0 });
  });

  it("orders by updatedAt then id and walks every page without gaps or repeats", async () => {
    await seed([
      run("b", { updatedAt: NOW - 100 }), run("a", { updatedAt: NOW - 100 }), run("c", { updatedAt: NOW - 50 }),
      run("d", { updatedAt: NOW - 300 }), run("e", { updatedAt: NOW - 200 }),
    ]);
    const mock = start();
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let step = 0; step < 5; step++) {
      const data = await page(mock, { limit: 2, ...(cursor ? { cursor } : {}) });
      expect(data.total).toBe(5);
      seen.push(...data.items.map(item => item.id));
      if (!data.nextCursor) break;
      cursor = data.nextCursor;
    }
    expect(seen).toEqual(["c", "a", "b", "e", "d"]);
    expect(await page(mock)).toMatchObject({ nextCursor: null, total: 5 });
  });

  it("keeps pagination stable when runs are inserted or updated while paging", () => {
    const base = [run("a", { updatedAt: NOW - 10 }), run("b", { updatedAt: NOW - 20 }), run("c", { updatedAt: NOW - 30 }), run("d", { updatedAt: NOW - 40 })];
    const first = buildRunPage(base, { limit: 2 }, () => NOW);
    expect(first.items.map(item => item.id)).toEqual(["a", "b"]);
    // A new run and an update to an earlier one land before the cursor; the next page is unchanged.
    const changed = [run("new", { updatedAt: NOW - 5 }), { ...base[0]!, updatedAt: NOW - 1 }, ...base.slice(1)];
    const second = buildRunPage(changed, { limit: 2, cursor: first.nextCursor! }, () => NOW);
    expect(second.items.map(item => item.id)).toEqual(["c", "d"]);
    expect(second.nextCursor).toBeNull();
    // The run the cursor points at may even disappear.
    expect(buildRunPage([base[0]!, base[2]!, base[3]!], { limit: 2, cursor: first.nextCursor! }, () => NOW).items.map(item => item.id)).toEqual(["c", "d"]);
  });

  it("refuses a tampered, malformed or foreign cursor as invalid_input", async () => {
    await seed([run("a"), run("b", { updatedAt: NOW - 2000 })]);
    const mock = start();
    const { nextCursor } = await page(mock, { limit: 1 });
    expect(nextCursor).toMatch(/^[A-Za-z0-9_-]+$/);
    const decoded = JSON.parse(Buffer.from(nextCursor!, "base64url").toString("utf8")) as Record<string, unknown>;
    const encode = (value: unknown) => Buffer.from(typeof value === "string" ? value : JSON.stringify(value)).toString("base64url");
    const bad = [
      "!!!", "not-a-cursor", `${nextCursor}x`, nextCursor!.slice(0, -2), `${nextCursor}=`,
      encode("{"), encode([]), encode("null"), encode({ ...decoded, extra: 1 }), encode({ updatedAt: "1", id: "a" }),
      encode({ updatedAt: -1, id: "a" }), encode({ updatedAt: 1.5, id: "a" }), encode({ updatedAt: 1, id: "../x" }), encode({ id: "a" }),
      encode(`{"id":"a",  "updatedAt":${String(decoded.updatedAt)}}`),
    ];
    for (const cursor of bad) {
      const result = await mock.call(runsPageRpc, { cursor } as never);
      expect(result, cursor).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    }
    expect(await mock.call(runsPageRpc, { cursor: nextCursor! })).toMatchObject({ ok: true });
  });

  it("filters by status, project, provider and parent", async () => {
    const target = (provider: string) => ({ agentId: "ag", provider, model: "m", startedAt: NOW - 3000 });
    await seed([
      run("root-1", { updatedAt: NOW - 10, current: target("codex"), projectKey: "/work/repo" }),
      run("child-1", { updatedAt: NOW - 20, parentRunId: "root-1", status: "failed", current: target("claude"), projectKey: "/work/repo" }),
      run("child-2", { updatedAt: NOW - 30, parentRunId: "root-1", status: "cancelled", cwd: "C:\\Work\\Other" }),
      run("legacy", { updatedAt: NOW - 40, cwd: "/work/repo/" }),
    ]);
    const mock = start();
    const ids = async (input: Record<string, unknown>) => (await page(mock, input)).items.map(item => item.id);
    expect(await ids({ status: "failed" })).toEqual(["child-1"]);
    expect(await ids({ provider: "codex" })).toEqual(["root-1"]);
    expect(await ids({ provider: "nobody" })).toEqual([]);
    expect(await ids({ parentRunId: "root-1" })).toEqual(["child-1", "child-2"]);
    expect(await ids({ parentRunId: null })).toEqual(["root-1", "legacy"]);
    // A run without a stored project key falls back to the key derived from its directory, as projects.list does.
    expect(await ids({ projectKey: "/work/repo" })).toEqual(["root-1", "child-1", "legacy"]);
    expect(await ids({ projectKey: "c:/work/other" })).toEqual(["child-2"]);
    const filtered = await page(mock, { projectKey: "/work/repo", limit: 1 });
    expect(filtered).toMatchObject({ total: 3 });
    expect(filtered.nextCursor).not.toBeNull();
  });

  it("never puts prompt, result, error, handoff or history text in a page", async () => {
    const long = `${"x".repeat(150)}${MARKER}`;
    await seed([
      run("r", {
        title: "Visible title", projectKey: "proj-a", attention: true, stall: { lastProgressAt: 1 },
        outcome: { state: "needs_review", notes: ["note one", "note two", long, MARKER, MARKER] },
        delivery: { state: "manual", reason: "needs a person", next: `run ${MARKER}`, sha: "a".repeat(40), prUrl: "https://github.com/o/r/pull/1", iteration: 2, approval: { id: "ap1", policyRevision: "p1", expiresAt: NOW + 1000 } },
        handoff: { key: "k", reason: "quota", fromAgentId: "ag", fromEpoch: 1, target: { provider: "codex", model: "m" }, prompt: MARKER },
        handledError: MARKER, adopted: { repository: "/secret/repo", head: "b".repeat(40), ref: "", dirty: [MARKER] },
        gitPlan: { repository: "/secret/repo", source: "s", baseRef: "refs/heads/main", baseSha: "c".repeat(40), branch: "feat/x", cwd: "/secret/wt" },
        history: [{ at: 1, kind: "failed", note: MARKER, provider: "codex" }, { at: 2, kind: "progress", note: MARKER }, { at: 3, kind: "progress" }],
      }),
    ]);
    const data = await page(start());
    const text = JSON.stringify(data);
    for (const forbidden of [MARKER, "/work/repo", "/secret", "userBaseline", "handoff", "run SECRET"]) expect(text).not.toContain(forbidden);
    const [item] = data.items;
    expect(item).toMatchObject({
      id: "r", title: "Visible title", attention: true, stalled: true, attempts: 1,
      outcome: { state: "needs_review" },
      delivery: { state: "manual", reason: "needs a person", sha: "a".repeat(40), prUrl: "https://github.com/o/r/pull/1", iteration: 2, fix: null, approval: { expiresAt: NOW + 1000 } },
      history: { failed: 1, progress: 2 },
    });
    expect(item!.outcome!.notes).toHaveLength(3);
    expect(item!.outcome!.notes[2]).toHaveLength(runViewLimits.note);
    expect(item!.delivery!.approval).toEqual({ expiresAt: NOW + 1000 });
    expect(Object.keys(item!).sort()).toEqual([
      "attempts", "attention", "capability", "createdAt", "current", "delivery", "effective", "history", "id", "local", "outcome", "parentRunId",
      "projectKey", "resumeAt", "role", "stalled", "status", "title", "updatedAt",
    ]);
  });

  it("clips the title to 120 characters and redacts secrets again", async () => {
    await seed([run("r", { title: `${"t".repeat(130)}` }), run("s", { title: "ghp_abcdefghijklmnopqrstuvwxyz0123", updatedAt: NOW - 2000 })]);
    const items = (await page(start())).items;
    expect(items[0]!.title).toHaveLength(runViewLimits.title);
    expect(items[1]!.title).toBe("[redacted]");
  });

  it("works with old state that lacks the optional fields", async () => {
    await seed([run("old")]);
    const mock = start();
    const [item] = (await page(mock)).items;
    expect(await mock.call(runsGetRpc, { id: "old" })).toMatchObject({ ok: true, data: { id: "old", delivery: null, outcome: null, events: [] } });
    expect(item).toMatchObject({
      id: "old", parentRunId: null, title: null, outcome: null, delivery: null, current: null, effective: null, resumeAt: null,
      stalled: false, projectKey: "/work/repo", history: {},
    });
  });

  it("returns the detail with excerpts, flags, events and children", async () => {
    const note = (c: string) => `${c}${"n".repeat(400)}`;
    await seed([
      run("coord", {
        projectKey: "proj-a", prompt: "p".repeat(600), result: "r".repeat(4000), error: "e".repeat(401), title: "Coordinator",
        history: [{ at: 10, kind: "started", provider: "codex", model: "m", agentId: "ag" }, { at: 11, kind: "progress", note: "a".repeat(300) }, { at: 12, kind: "failed" }],
      }),
      run("kid-1", { parentRunId: "coord", updatedAt: NOW - 20, prompt: "short", result: null, error: null }),
      run("kid-2", { parentRunId: "coord", updatedAt: NOW - 10 }),
      run("other", { updatedAt: NOW - 3000, prompt: note("q") }),
    ]);
    const mock = start();
    const result = await mock.call(runsGetRpc, { id: "coord" });
    if (!result.ok) throw new Error("expected data");
    const detail = result.data;
    expect(detail).toMatchObject({
      id: "coord", title: "Coordinator", childRunIds: ["kid-2", "kid-1"], history: { started: 1, progress: 1, failed: 1 },
      prompt: { text: "p".repeat(runViewLimits.prompt), truncated: true },
      result: { text: "r".repeat(4000), truncated: false },
      error: { text: "e".repeat(runViewLimits.error), truncated: true },
    });
    expect(detail.events).toEqual([
      { kind: "started", at: 10, provider: "codex", model: "m", agentId: "ag", note: null },
      { kind: "progress", at: 11, provider: null, model: null, agentId: null, note: "a".repeat(300) },
      { kind: "failed", at: 12, provider: null, model: null, agentId: null, note: null },
    ]);
    const kid = await mock.call(runsGetRpc, { id: "kid-1" });
    expect(kid).toMatchObject({ ok: true, data: { prompt: { text: "short", truncated: false }, result: null, error: null, childRunIds: [] } });
    const json = JSON.stringify(result);
    expect(json).not.toContain("userBaseline");
    expect(json).not.toContain("/work/repo");
  });

  it("clips a long result to 4000 characters and redacts every excerpt", async () => {
    const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
    await seed([run("r", {
      prompt: `use ${secret} now`, result: `${"z".repeat(3995)} ${secret}`, error: `failed with token=abcdefgh12345678`,
      history: [{ at: 1, kind: "progress", note: `saw ${secret}` }], handoff: undefined,
    })]);
    const result = await start().call(runsGetRpc, { id: "r" });
    if (!result.ok) throw new Error("expected data");
    expect(result.data.result).toMatchObject({ truncated: true });
    expect(result.data.result!.text).toHaveLength(runViewLimits.result);
    expect(result.data.prompt.text).toBe("use [redacted] now");
    expect(result.data.error!.text).toContain("[redacted]");
    expect(result.data.events[0]!.note).toBe("saw [redacted]");
    const json = JSON.stringify(result);
    expect(json).not.toContain(secret);
    expect(json).not.toContain("abcdefgh12345678");
  });

  it("never includes the handoff prompt or the baseline in the detail", async () => {
    await seed([run("r", {
      prompt: "plain", result: "plain", error: null,
      handoff: { key: "k", reason: "quota", fromAgentId: "ag", fromEpoch: 1, target: { provider: "codex", model: "m" }, prompt: MARKER },
      handledError: MARKER,
    })]);
    const result = await start().call(runsGetRpc, { id: "r" });
    expect(result).toMatchObject({ ok: true });
    expect(JSON.stringify(result)).not.toContain(MARKER);
  });

  it("reports an unknown run as not_found and refuses a bad id", async () => {
    const mock = start();
    expect(await mock.call(runsGetRpc, { id: "missing" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    // The contract refuses the input before the handler runs (the production wrapper turns that into invalid_input).
    await expect(mock.call(runsGetRpc, { id: "../x" } as never)).rejects.toThrow();
  });

  it("does not change the state it reads", async () => {
    await seed([run("a"), run("b", { updatedAt: NOW - 2000 })]);
    const mock = start();
    const before = await mock.call(runsListRpc, {});
    await page(mock);
    await mock.call(runsGetRpc, { id: "a" });
    expect(await mock.call(runsListRpc, {})).toEqual(before);
  });
});
