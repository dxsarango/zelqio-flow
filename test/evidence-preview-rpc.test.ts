import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server";
import { VersionedStore } from "../server/store";
import { evidencePreviewRpc } from "../shared/evidence-preview";
import { runRecord, runsState, type RunRecord } from "../shared/runs";
import { zelqioSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

const SHA = "c".repeat(40);
const CALLER_SHA = "d".repeat(40);

function run(id: string, change: Partial<RunRecord> = {}): RunRecord {
  const at = Date.now() - 1000;
  return runRecord.parse({
    id, prompt: "p", role: "developer", capability: "implement", complexity: null, cwd: "/work/repo", status: "delivered",
    current: null, attempts: 1, suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: null,
    attention: false, result: null, error: null, history: [], createdAt: at, updatedAt: at, ...change,
  });
}

describe("evidence.preview RPC", () => {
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
  const store = () => new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
  const seed = (runs: RunRecord[]) => store().save({ runs });

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-evidence-"));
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

  it("takes a run id only and rejects a caller-supplied SHA", () => {
    expect(evidencePreviewRpc.name).toBe("zelqio.evidence.preview");
    expect(evidencePreviewRpc.input.safeParse({ runId: "run-1" }).success).toBe(true);
    expect(evidencePreviewRpc.input.safeParse({ runId: "run-1", sha: CALLER_SHA }).success).toBe(false);
    expect(evidencePreviewRpc.input.safeParse({}).success).toBe(false);
  });

  it("answers an unknown run with not_found", async () => {
    await seed([]);
    const result = await start().call(evidencePreviewRpc, { runId: "missing" });
    expect(result).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  it("returns an explicit not-available result for a run without a candidate", async () => {
    await seed([run("plain"), run("none", { delivery: { state: "no_changes" } })]);
    const mock = start();
    expect(await mock.call(evidencePreviewRpc, { runId: "plain" })).toEqual({ ok: true, data: { available: false, reason: "no_candidate" } });
    expect(await mock.call(evidencePreviewRpc, { runId: "none" })).toEqual({ ok: true, data: { available: false, reason: "no_candidate" } });
  });

  it("projects a delivered run from its own record and writes nothing", async () => {
    await seed([run("done", { delivery: { state: "integrated", sha: SHA, prUrl: "https://github.com/o/r/pull/1" }, outcome: { state: "ok", notes: [] } })]);
    const before = await readFile(join(directory, "runs.json"), "utf8");
    await expect(start().call(evidencePreviewRpc, { runId: "done", sha: CALLER_SHA } as never)).rejects.toThrow(); // strict input: the caller cannot choose the SHA
    const ok = await start().call(evidencePreviewRpc, { runId: "done" });
    expect(ok).toMatchObject({
      ok: true,
      data: {
        available: true, deliveryState: "integrated", prUrl: "https://github.com/o/r/pull/1",
        projection: {
          candidateSha: SHA, ready: false,
          evidence: { local: [{ status: "NOT_RUN", limitations: ["partial_coverage"] }], ci: [{ status: "NOT_RUN", limitations: ["not_recorded"] }] },
        },
      },
    });
    expect(JSON.stringify(ok)).not.toContain(CALLER_SHA);
    expect(await readFile(join(directory, "runs.json"), "utf8")).toBe(before);
  });

  it("never reads a delivery state as a CI result", async () => {
    const states = ["integrated", "merged", "direct", "checks", "review", "blocked", "local", "remote_denied"] as const;
    await seed(states.map(state => run(state, { delivery: { state, sha: SHA }, outcome: { state: "ok", notes: [] } })));
    const mock = start();
    for (const state of states) {
      expect(await mock.call(evidencePreviewRpc, { runId: state })).toMatchObject({ data: { projection: { ready: false, evidence: { ci: [{ status: "NOT_RUN" }] } } } });
    }
  });

  it("does not report ready while checks are pending or the outcome needs review", async () => {
    await seed([
      run("pending", { delivery: { state: "checks", sha: SHA }, outcome: { state: "ok", notes: [] } }),
      run("review", { delivery: { state: "merged", sha: SHA }, outcome: { state: "needs_review", notes: ["x"] } }),
    ]);
    const mock = start();
    expect(await mock.call(evidencePreviewRpc, { runId: "pending" })).toMatchObject({ data: { projection: { ready: false, evidence: { ci: [{ status: "NOT_RUN" }] } } } });
    expect(await mock.call(evidencePreviewRpc, { runId: "review" })).toMatchObject({ data: { projection: { ready: false, evidence: { local: [{ status: "BLOCKED" }] } } } });
  });
});
