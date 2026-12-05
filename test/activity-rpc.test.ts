import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server";
import { VersionedStore } from "../server/store";
import { activityGetRpc } from "../shared/activity";
import { runRecord, runsState, type RunRecord } from "../shared/runs";
import { zelqioSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

const CANARY = "PROMPT-CANARY-TEXT";

function run(id: string, change: Partial<RunRecord> = {}): RunRecord {
  const at = Date.now() - 1000;
  return runRecord.parse({
    id, prompt: CANARY, role: "developer", capability: "implement", complexity: null, cwd: "/work/repo", status: "delivered",
    current: null, attempts: 1, suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: null,
    attention: false, result: CANARY, error: CANARY, history: [], createdAt: at, updatedAt: at, ...change,
  });
}

describe("activity.get RPC", () => {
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

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-activity-"));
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

  it("is registered, strict and accepts only an optional limit", () => {
    expect(activityGetRpc.name).toBe("zelqio.activity.get");
    expect(activityGetRpc.input.safeParse({}).success).toBe(true);
    expect(activityGetRpc.input.safeParse({ limit: 5 }).success).toBe(true);
    expect(activityGetRpc.input.safeParse({ limit: 0 }).success).toBe(false);
    expect(activityGetRpc.input.safeParse({ limit: 201 }).success).toBe(false);
    expect(activityGetRpc.input.safeParse({ runId: "x" }).success).toBe(false);
    expect(start().methods()).toContain("zelqio.activity.get");
  });

  it("returns an empty state without runs", async () => {
    expect(await start().call(activityGetRpc, {})).toMatchObject({ ok: true, data: { totalRuns: 0, truncated: false, providers: [], runs: [] } });
  });

  it("projects a coordinator with children, delivery, attention and history kinds", async () => {
    const now = Date.now();
    await seed([
      run("coord", { status: "running", current: { agentId: "a1", provider: "codex", model: "m", startedAt: now - 500 }, updatedAt: now - 10 }),
      run("child-1", { parentRunId: "coord", delivery: { state: "review" }, attention: true, updatedAt: now - 20,
        history: [{ at: now - 90, kind: "queued" }, { at: now - 80, kind: "started" }, { at: now - 30, kind: "delivered" }] }),
      run("child-2", { parentRunId: "coord", dependsOn: ["child-1"], status: "waiting_quota", suspended: { claude: now - 200 }, updatedAt: now - 30,
        history: [{ at: now - 90, kind: "queued" }, { at: now - 60, kind: "exhausted" }, { at: now - 50, kind: "waiting" }] }),
    ]);
    const result = await start().call(activityGetRpc, {});
    if (!result.ok) throw new Error("expected data");
    const [coord, one, two] = result.data.runs;
    expect(result.data.totalRuns).toBe(3);
    expect(coord).toMatchObject({ id: "coord", parentRunId: null, childRunIds: ["child-1", "child-2"], status: "running", provider: "codex" });
    expect(one).toMatchObject({ id: "child-1", parentRunId: "coord", attention: true, deliveryState: "review", lastEvent: { kind: "delivered" }, history: { queued: 1, started: 1, delivered: 1 } });
    expect(coord.dependsOn).toEqual([]);
    expect(two).toMatchObject({ dependsOn: ["child-1"], status: "waiting_quota", history: { queued: 1, exhausted: 1, waiting: 1 } });
    expect(result.data.providers.map(p => [p.providerId, p.activity.state, p.reentry, p.quota.state])).toEqual([
      ["claude", "inactive", "waiting_for_quota", "unknown"],
      ["codex", "active", "not_suspended", "unknown"],
    ]);
  });

  it("limits the listing, most recent first", async () => {
    const now = Date.now();
    await seed([run("old", { updatedAt: now - 300 }), run("new", { updatedAt: now - 10 }), run("mid", { updatedAt: now - 100 })]);
    const result = await start().call(activityGetRpc, { limit: 2 });
    if (!result.ok) throw new Error("expected data");
    expect(result.data).toMatchObject({ totalRuns: 3, truncated: true });
    expect(result.data.runs.map(item => item.id)).toEqual(["new", "mid"]);
  });

  it("never exposes prompt, result, error, title, cwd or notes", async () => {
    await seed([run("r", { title: CANARY, history: [{ at: 1, kind: "progress", note: CANARY }], stall: { lastProgressAt: 1 } })]);
    const result = await start().call(activityGetRpc, {});
    const text = JSON.stringify(result);
    expect(text).not.toContain(CANARY);
    expect(text).not.toContain("/work/repo");
  });
});
