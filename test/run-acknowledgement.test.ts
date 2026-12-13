import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { classifyRun } from "../client/run-attention";
import { AttemptJournal } from "../server/attempt-journal";
import { deleteLocalState, purgeFinished } from "../server/retention";
import { acknowledgeable, acknowledgementReviewer, acknowledgeRun, incidentOf, RunAcknowledgements, withdrawForAgent } from "../server/run-acknowledgements";
import { unrest } from "../server/run-resolutions";
import { buildRunPage } from "../server/run-views";
import { VersionedStore } from "../server/store";
import { runRecord, runsState, type RunRecord } from "../shared/runs";

const sha = "a".repeat(40);
const run = (extra: Partial<RunRecord> = {}): RunRecord => runRecord.parse({
  id: "failed", cwd: "/work/repo", prompt: "Update the notes", title: "Update the notes", role: "developer", capability: "implement",
  complexity: null, current: null, status: "failed", attempts: 1, suspended: {}, resumeAt: null, pending: null,
  handledError: null, userBaseline: null, attention: true, result: null, error: "Stopped.", history: [], createdAt: 1, updatedAt: 1, ...extra,
});

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "zelqio-ack-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

it("offers nothing while a decision, a scheduled look or an unpublished commit is open", () => {
  expect(acknowledgeable(run())).toBe(true);
  expect(acknowledgeable(run({ delivery: { state: "blocked", sha, prUrl: "https://github.com/o/r/pull/7", reason: "pull_request_closed" } }))).toBe(true);
  expect(acknowledgeable(run({ delivery: { state: "pending" } }))).toBe(true);
  for (const open of [
    { status: "running" },
    { pending: { kind: "resume", key: "failed-r1" } },
    { delivery: { state: "review", sha, prUrl: "https://github.com/o/r/pull/7", nextAt: 5 } },
    { delivery: { state: "blocked", sha, reason: "remote_base_changed" } },
    { delivery: { state: "remote_denied", sha } },
    { delivery: { state: "blocked", reason: "worktree_changed" } },
    // The pull request may no longer hold the published commit, or was never read again.
    { delivery: { state: "blocked", sha, prUrl: "https://github.com/o/r/pull/7", reason: "pull_request_changed" } },
    { delivery: { state: "review", sha, prUrl: "https://github.com/o/r/pull/7", reason: "awaiting_pull_request_head" } },
    { delivery: { state: "blocked", reason: "operation_uncertain" } },
    { delivery: { state: "blocked", reason: "integration_worktree_dirty" } },
    { delivery: { state: "blocked", retained: true } },
    { status: "delivered", delivery: { state: "pending" } },
  ] as Partial<RunRecord>[]) expect(acknowledgeable(run(open)), JSON.stringify(open)).toBe(false);
});

it("marks exactly the incident that was seen, changes nothing else and comes back with the next one", async () => {
  const acknowledgements = new RunAcknowledgements(directory);
  let current = run();
  const deps = { runs: async () => [current], acknowledgements, open: async () => null, clock: () => 9 };
  const view = async () => buildRunPage([current], {}, () => 9, undefined, await acknowledgements.read()).items[0]!;
  const before = await view();
  expect(before.acknowledgeable).toBe(incidentOf(current));
  expect(classifyRun(before).attention).toBe(true);

  const record = structuredClone(current);
  await acknowledgeRun(deps, { id: "failed", incident: before.acknowledgeable! });
  expect(current).toEqual(record);
  const after = await view();
  expect(after).toMatchObject({ status: "failed", attention: true, acknowledgement: { at: 9 } });
  expect(after.acknowledgeable).toBeUndefined();
  expect(classifyRun(after)).toEqual({ active: false, attention: false, history: true });

  current = run({ history: [{ at: 12, kind: "failed" }] });
  expect(classifyRun(await view()).attention).toBe(true);
});

it("refuses a stale view, an open run and work that cannot be proven published", async () => {
  const acknowledgements = new RunAcknowledgements(directory);
  const current = run();
  const deps = (open: () => Promise<"operation_pending" | "unpublished_work" | "agent_active" | null>) => ({ runs: async () => [current], acknowledgements, open, clock: () => 9 });
  const incident = incidentOf(current);
  await expect(acknowledgeRun(deps(async () => null), { id: "failed", incident: "0".repeat(32) })).rejects.toThrow("changed since you read it");
  await expect(acknowledgeRun(deps(async () => null), { id: "other", incident })).rejects.toThrow("does not exist");
  await expect(acknowledgeRun(deps(async () => "operation_pending"), { id: "failed", incident })).rejects.toThrow("still pending");
  await expect(acknowledgeRun(deps(async () => "unpublished_work"), { id: "failed", incident })).rejects.toThrow("not published");
  await expect(acknowledgeRun(deps(async () => { throw new Error("unreadable checkout"); }), { id: "failed", incident })).rejects.toThrow("cannot be checked");
  await expect(acknowledgeRun(deps(async () => "agent_active"), { id: "failed", incident })).rejects.toThrow("still active");
  expect((await acknowledgements.read()).size).toBe(0);
});

it("forgets an acknowledgement with its run and with the local data", async () => {
  const acknowledgements = new RunAcknowledgements(directory);
  await acknowledgements.record({ run: "gone", incident: "x", at: 1 });
  await acknowledgements.record({ run: "kept", incident: "y", at: 1 });
  const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
  await store.update(() => ({ result: null, next: { runs: [run({ id: "kept", updatedAt: 1000 }), run({ id: "gone", updatedAt: 1 })] } }));
  const attempts = new AttemptJournal(directory);
  await purgeFinished({ store, attempts, acknowledgements, policy: { finishedDays: 30, resultDays: 30, maxFinishedRuns: 1 }, now: 1_000 });
  expect([...(await acknowledgements.read()).keys()]).toEqual(["kept"]);
  await deleteLocalState({ directory, store, attempts });
  expect((await readdir(directory)).filter(name => name.startsWith("run-acknowledgements"))).toEqual([]);
});

it("finds an agent that works, waits, asks for permission or cannot be read", async () => {
  const current = run({ current: { agentId: "agent-1", provider: "codex", model: "m", startedAt: 1 } });
  const idle = { status: "idle", pendingPermissions: 0 };
  const deps = (agent: { status: string; waiting?: boolean; pendingPermissions: number } | null, depth: number | null = 0) =>
    ({ snapshot: async () => agent, queue: async () => depth === null ? null : { depth }, openWork: async () => null });
  expect(await unrest(current, undefined, deps(idle))).toBeNull();
  expect(await unrest(current, undefined, deps(null, null))).toBeNull();
  for (const busy of [deps({ ...idle, status: "running" }), deps({ ...idle, waiting: true }), deps({ ...idle, pendingPermissions: 1 }),
    deps(idle, 1), deps(idle, null)]) expect(await unrest(current, undefined, busy)).toBe("agent_active");
});

it("withdraws a mark when its agent is active again, without bringing it back from the backup", async () => {
  const acknowledgements = new RunAcknowledgements(directory);
  const runs = [run({ id: "a", current: { agentId: "agent-a", provider: "codex", model: "m", startedAt: 1 } }), run({ id: "b" })];
  for (const entry of runs) await acknowledgements.record({ run: entry.id, incident: incidentOf(entry), at: 1 });
  await withdrawForAgent({ runs: async () => runs, acknowledgements }, "agent-a");
  expect([...(await acknowledgements.read()).keys()]).toEqual(["b"]);
  await rm(join(directory, "run-acknowledgements.json"));
  expect((await acknowledgements.read()).has("a")).toBe(false);
});

it("looks at a mark again and withdraws it once the run is no longer at rest", async () => {
  const acknowledgements = new RunAcknowledgements(directory);
  const current = run();
  await acknowledgements.record({ run: current.id, incident: incidentOf(current), at: 1 });
  let now = 0;
  let open: "unpublished_work" | null = null;
  const review = acknowledgementReviewer({ runs: async () => [current], acknowledgements, open: async () => open,
    exclusive: work => work(), clock: () => now });
  await review();
  open = "unpublished_work";
  now = 60_000;
  await review();
  expect((await acknowledgements.read()).size).toBe(1);
  now = 5 * 60_000;
  await review();
  expect((await acknowledgements.read()).size).toBe(0);
});
