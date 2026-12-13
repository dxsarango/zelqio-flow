import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { classifyRun } from "../client/run-attention";
import { AttemptJournal } from "../server/attempt-journal";
import { deleteLocalState, purgeFinished } from "../server/retention";
import { atRest, mergeReconciler, RunResolutions } from "../server/run-resolutions";
import { buildRunDetail, buildRunPage } from "../server/run-views";
import { VersionedStore } from "../server/store";
import type { MergedPull } from "../shared/run-resolution";
import { runsGetRpc } from "../shared/run-views";
import { runRecord, runsState, type RunRecord } from "../shared/runs";

const sha = "a".repeat(40);
const prUrl = "https://github.com/o/r/pull/7";
const found: MergedPull = { prUrl, publishedSha: sha, mergedHeadSha: "b".repeat(40), mergeSha: "c".repeat(40), relation: "contained" };

const run = (id: string, extra: Partial<RunRecord> = {}): RunRecord => runRecord.parse({
  id, cwd: "/work/repo", prompt: "Update the notes", title: "Update the notes", role: "developer", capability: "implement",
  complexity: null, current: null, status: "delivered", attempts: 1, suspended: {}, resumeAt: null, pending: null,
  handledError: null, userBaseline: null, attention: false, result: null, error: null, history: [], createdAt: 1, updatedAt: 1,
  gitPlan: { repository: "/work/repo/.git", source: "/work/repo", baseRef: "refs/heads/main", baseSha: sha, branch: "feat/x" },
  delivery: { state: "blocked", sha, prUrl, reason: "pull_request_changed" }, ...extra,
});

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "zelqio-merge-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

it("looks only at finished runs whose pull request the delivery stopped following, a few at a time and ever less often", async () => {
  let now = 1_000_000;
  const runs = [
    run("blocked"), run("review", { delivery: { state: "review", sha, prUrl, reason: "merge_not_authorized" } }),
    run("checks", { delivery: { state: "checks", sha, prUrl } }), run("fourth"),
    run("followed", { delivery: { state: "review", sha, prUrl, nextAt: 5 } }),
    run("active", { status: "running" }),
    run("merged", { delivery: { state: "merged", sha, prUrl } }),
    run("unpublished", { delivery: { state: "remote_denied", sha } }),
  ];
  const resolutions = new RunResolutions(directory);
  const observe = vi.fn(async (entry: RunRecord) => entry.id === "blocked" ? found : null);
  const sweep = mergeReconciler({ runs: async () => runs, resolutions, observe, exclusive: work => work(), quiet: async () => true, clock: () => now });
  const looked = () => observe.mock.calls.map(call => call[0].id);
  await sweep();
  await sweep();
  expect(looked().sort()).toEqual(["blocked", "checks", "fourth", "review"]);
  expect([...(await resolutions.read())]).toEqual([["blocked", { ...found, run: "blocked", at: now }]]);
  observe.mockClear();
  await sweep();
  expect(looked()).toEqual([]);
  // Ten minutes, then twenty. A settled run is not read again.
  now += 10 * 60_000;
  await sweep();
  expect(looked().sort()).toEqual(["checks", "fourth", "review"]);
  observe.mockClear();
  now += 10 * 60_000;
  await sweep();
  expect(looked()).toEqual([]);
  // The runs themselves are never written.
  expect(runs[0]!.delivery).toEqual({ state: "blocked", sha, prUrl, reason: "pull_request_changed" });
});

it("records nothing for a run removed while it was being read, and survives a read that fails", async () => {
  const runs = [run("gone"), run("broken")];
  const resolutions = new RunResolutions(directory);
  const sweep = mergeReconciler({ runs: async () => [...runs], resolutions, clock: () => 1,
    observe: async entry => { if (entry.id === "broken") throw new Error("HTTP 500"); runs.splice(0); return found; },
    exclusive: work => work(), quiet: async () => true });
  await sweep();
  expect((await resolutions.read()).size).toBe(0);
});

it("records nothing when the delivery changed while it was being read or the run is not at rest", async () => {
  const runs = [run("taken"), run("busy"), run("unknown")];
  const resolutions = new RunResolutions(directory);
  const sweep = mergeReconciler({ runs: async () => [...runs], resolutions, clock: () => 1, exclusive: work => work(),
    observe: async entry => {
      if (entry.id === "taken") runs[0] = run("taken", { delivery: { state: "blocked", sha, prUrl, reason: "checkout_taken_over" } });
      return found;
    },
    quiet: async entry => { if (entry.id === "unknown") throw new Error("Paseo cannot be read"); return entry.id !== "busy"; } });
  await sweep();
  expect((await resolutions.read()).size).toBe(0);

  const working = run("working", { current: { agentId: "agent-1", provider: "p", model: "m", startedAt: 1 } });
  const idle = { status: "idle", pendingPermissions: 0 };
  const at = (agent: { status: string; waiting?: boolean; pendingPermissions: number } | null, open: "unpublished_work" | null = null,
    queued: { depth: number } | null = { depth: 0 }) =>
    atRest(working, found, { snapshot: async () => agent, queue: async () => queued, openWork: async () => open });
  expect(await at(idle)).toBe(true);
  expect(await at(null, null, null)).toBe(true);
  expect(await at({ status: "running", pendingPermissions: 0 })).toBe(false);
  expect(await at({ ...idle, waiting: true })).toBe(false);
  expect(await at({ ...idle, pendingPermissions: 1 })).toBe(false);
  expect(await at(idle, "unpublished_work")).toBe(false);
  // A stopped turn keeps its messages held while the agent reads idle.
  expect(await at(idle, null, { depth: 1 })).toBe(false);
  expect(await at(idle, null, null)).toBe(false);
});

it("shows the resolution beside the recorded delivery and no longer asks for attention", () => {
  const entry = run("blocked", { reviews: [{ sha, reviewerRunId: "rev", verdict: "approved", independent: true, at: 1 }] });
  const resolutions = new Map([["blocked", { ...found, run: "blocked", at: 2 }]]);
  const before = buildRunPage([entry], {}, () => 3).items[0]!;
  expect(classifyRun(before).attention).toBe(true);
  const after = buildRunPage([entry], {}, () => 3, resolutions).items[0]!;
  expect(after.delivery).toMatchObject({ state: "blocked", reason: "pull_request_changed", sha });
  expect(after.resolution).toEqual({ ...found, at: 2, reviewedSha: sha });
  expect(classifyRun(after)).toEqual({ active: false, attention: false, history: true });
  expect((runsGetRpc.output.parse({ ok: true, data: buildRunDetail([entry], "blocked", () => 3, resolutions) }) as { data: { resolution?: MergedPull | null } }).data.resolution?.mergeSha).toBe(found.mergeSha);
  // Another candidate of the same run is another delivery, and other reasons for attention stay.
  const moved = run("blocked", { delivery: { state: "blocked", sha: "d".repeat(40), prUrl } });
  expect(buildRunPage([moved], {}, () => 3, resolutions).items[0]!.resolution).toBeUndefined();
  const review = run("blocked", { outcome: { state: "needs_review", notes: ["A delegated task failed."] } });
  expect(classifyRun(buildRunPage([review], {}, () => 3, resolutions).items[0]!).attention).toBe(true);
});

it("is forgotten with the retention of its run and with the local data", async () => {
  const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
  const attempts = new AttemptJournal(directory, () => 1_000);
  const resolutions = new RunResolutions(directory);
  const everything = async () => (await Promise.all((await readdir(directory)).map(name => readFile(join(directory, name), "utf8")))).join("\n");
  await resolutions.record({ ...found, run: "run-gone-1", at: 1 });
  await resolutions.record({ ...found, run: "run-gone-2", at: 1 });
  await purgeFinished({ store, attempts, resolutions, policy: { finishedDays: 30, resultDays: 30, maxFinishedRuns: 100 }, now: 1_000 });
  expect(await everything()).not.toContain("run-gone");
  await resolutions.record({ ...found, run: "run-gone-3", at: 1 });
  await deleteLocalState({ directory, store, attempts });
  expect((await readdir(directory)).filter(name => name.startsWith("run-resolutions"))).toEqual([]);
});

it("looks at an older run even when newer ones keep arriving", async () => {
  let now = 1_000_000;
  const runs = [run("old", { updatedAt: 10 })];
  const observe = vi.fn(async () => null);
  const sweep = mergeReconciler({ runs: async () => runs, resolutions: new RunResolutions(directory), observe, exclusive: work => work(), quiet: async () => true, clock: () => now });
  for (let round = 0; round < 3; round++) {
    for (let index = 0; index < 3; index++) runs.push(run(`new-${round}-${index}`, { updatedAt: now }));
    await sweep();
    now += 1_000;
  }
  expect(observe.mock.calls.map(call => (call as unknown as [RunRecord])[0].id)).toContain("old");
});

it("withdraws a recorded merge once the run is not at rest or cannot be read, also from the backup", async () => {
  let now = 1_000_000;
  const resolutions = new RunResolutions(directory);
  await resolutions.record({ ...found, run: "blocked", at: 1 });
  let quiet = () => Promise.resolve(true);
  const observe = vi.fn(async () => null);
  const sweep = mergeReconciler({ runs: async () => [run("blocked")], resolutions, observe, exclusive: work => work(), quiet: () => quiet(), clock: () => now });
  for (const [state, size] of [[() => Promise.resolve(true), 1], [() => Promise.reject(new Error("Paseo cannot be read")), 0]] as const) {
    quiet = state;
    await sweep();
    expect((await resolutions.read()).size).toBe(size);
    now += 5 * 60_000;
  }
  await sweep();
  expect(observe).toHaveBeenCalled();
  // A damaged file is not repaired from an older copy: nothing is taken as resolved.
  await resolutions.record({ ...found, run: "other", at: 2 });
  await writeFile(join(directory, "run-resolutions.json"), "{");
  expect((await resolutions.read()).size).toBe(0);
  // Nor when the file is gone and only the copy is left.
  await rm(join(directory, "run-resolutions.json"));
  expect(await readdir(directory)).toContain("run-resolutions.json.bak");
  expect((await resolutions.read()).size).toBe(0);
});
