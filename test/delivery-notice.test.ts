import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { AttemptJournal } from "../server/attempt-journal";
import { deliveryNotice, DeliveryNotices } from "../server/delivery-notice";
import type { GitDelivery } from "../server/git-delivery";
import { deleteLocalState, purgeFinished } from "../server/retention";
import { RunManager, type AgentPort } from "../server/run-manager";
import { VersionedStore } from "../server/store";
import { runsState, type RunDelivery, type RunRecord } from "../shared/runs";
import { defaultSettings } from "../shared/settings";

const sha = "a".repeat(40);
const run = (delivery: RunDelivery, extra: Partial<RunRecord> = {}) =>
  ({ id: "run", parentRunId: null, prompt: "private request text", current: { agentId: "agent-1" }, delivery, ...extra }) as RunRecord;
const pr = "https://github.com/o/r/pull/12";

let directory: string;
beforeEach(async () => { directory = await mkdtemp(join(tmpdir(), "zelqio-notice-")); });
afterEach(() => rm(directory, { recursive: true, force: true }));

/** Every file of the plugin's directory, so a run identifier left anywhere in them is seen. */
const everything = async () => (await Promise.all((await readdir(directory)).map(name => readFile(join(directory, name), "utf8")))).join("\n");
const notice = (runId: string, fact: string) => ({ run: runId, fact, input: { title: fact, body: "b" } });

it("announces a published pull request with its commit, review and test evidence, and no request text", () => {
  const published = run({ state: "checks", sha, prUrl: pr },
    { reviews: [{ sha, reviewerRunId: "rev", verdict: "approved", independent: true, at: 1 }] });
  const tasks = [{ parentRunId: "run", capability: "test", status: "delivered" }] as RunRecord[];
  const told = deliveryNotice(run({ state: "pending" }), published, tasks)!;
  expect(told).toEqual({ run: "run", fact: `published:${sha}`, input: { title: "PR #12 published · publicada",
    body: "aaaaaaa · review ✓ · QA finished · terminado",
    key: `zelqio:published:${sha}:run`, open: { type: "agent", agentId: "agent-1" } } });
  expect(JSON.stringify(told)).not.toContain("private");
});

it("says nothing while a delivery only waits, and tells a failed check, a block, a merge and a local commit once each", () => {
  const waiting = run({ state: "checks", sha, prUrl: pr });
  expect(deliveryNotice(run({ state: "pending" }), run({ state: "pending" }), [])).toBeNull();
  expect(deliveryNotice(waiting, run({ state: "review", sha, prUrl: pr, reason: "human_approval_required" }), [])).toBeNull();
  expect(deliveryNotice(waiting, waiting, [])).toBeNull();
  const failed = deliveryNotice(waiting, run({ state: "review", sha, prUrl: pr, reason: "checks_failed" }), [])!;
  expect(failed.input).toMatchObject({ title: "PR #12 checks failed · checks fallidos", body: "aaaaaaa · checks_failed" });
  // A corrected commit on the same pull request is published again.
  expect(deliveryNotice(waiting, run({ state: "checks", sha: "b".repeat(40), prUrl: pr }), [])?.fact).toBe(`published:${"b".repeat(40)}`);
  expect(deliveryNotice(waiting, run({ state: "merged", sha, prUrl: pr }), [])?.input.title).toBe("PR #12 merged · fusionada");
  expect(deliveryNotice(waiting, run({ state: "blocked", reason: "base_diverged", sha }), [])?.input.body).toBe("base_diverged");
  expect(deliveryNotice(run({ state: "pending" }), run({ state: "local", sha }), [])?.input.title).toBe("Local commit ready · Commit local listo");
  // A block that will be retried is not announced, and the key stays within what Paseo accepts.
  expect(deliveryNotice(waiting, run({ state: "blocked", reason: "git_evidence_unavailable", sha, prUrl: pr, nextAt: 1 }), [])).toBeNull();
  expect(deliveryNotice(waiting, run({ state: "merged", sha, prUrl: pr }, { id: "r".repeat(200) }), [])!.input.key!.length).toBe(128);
});

it("never claims a publication, a review or CI it cannot show, and identifies no unpublished commit", () => {
  const before = run({ state: "pending" });
  const review = (verdict: "approved" | "changes_requested", at: number) => ({ sha, reviewerRunId: "rev", verdict, independent: true, at });
  // An approval after an unresolved change request on the same commit is still failed evidence.
  const contested = run({ state: "checks", sha, prUrl: pr }, { reviews: [review("changes_requested", 1), review("approved", 2)] });
  expect(deliveryNotice(before, contested, [])!.input.body).toBe("aaaaaaa · review ✗");
  expect(deliveryNotice(before, run({ state: "checks", sha, prUrl: pr }), [])!.input.body).not.toContain("CI");
  // The pull request may not hold this commit: a person is needed, and nothing is published.
  for (const reason of ["remote_access_denied", "delivery_settings_changed", "approval_invalidated"]) {
    const held = deliveryNotice(before, run({ state: "review", sha, prUrl: pr, reason }, { reviews: [review("approved", 1)] }), [])!;
    expect(held.input).toMatchObject({ title: "Delivery needs you · La entrega te necesita", body: reason });
  }
  expect(deliveryNotice(before, run({ state: "review", sha, prUrl: pr, reason: "awaiting_pull_request_head" }), [])).toBeNull();
  const tasks = [{ parentRunId: "run", capability: "test", status: "delivered" }] as RunRecord[];
  for (const delivery of [{ state: "local" as const }, { state: "direct" as const }, { state: "manual" as const, reason: "dirty" }, { state: "remote_denied" as const },
    { state: "blocked" as const, reason: "remote_ref_changed", prUrl: pr }]) {
    const told = deliveryNotice(before, run({ ...delivery, sha }, { reviews: [review("approved", 1)] }), tasks)!;
    expect(JSON.stringify(told.input)).not.toContain("aaaaaaa");
    expect(told.input.body).not.toMatch(/review|QA/);
  }
});

it("remembers per run across instances, never lets other runs push a run out, and forgets with the run", async () => {
  const send = vi.fn(async () => undefined);
  const ledger = new DeliveryNotices(directory, send);
  await ledger.announce(notice("kept-run", "published"));
  // Far more than any global limit would hold, told about other runs, then one more write to apply the bounds.
  await new VersionedStore({ dir: directory, name: "delivery-notices", version: 1, schema: z.any(), defaults: () => ({ told: [] }) })
    .update(state => ({ result: null, next: { told: [...state.told, ...Array.from({ length: 1500 }, (_, index) => ({ run: `other-${index % 30}`, fact: `fact-${index}` }))] } }));
  await ledger.announce(notice("other-0", "latest"));
  send.mockClear();
  await new DeliveryNotices(directory, send).announce(notice("kept-run", "published"));
  expect(send).not.toHaveBeenCalled();

  await new DeliveryNotices(directory, send).forget(id => id === "kept-run");
  expect(await everything()).not.toContain("other-");
  await ledger.announce(notice("kept-run", "published"));
  expect(send).not.toHaveBeenCalled();
});

it("is removed with the retention of its run and with the local data", async () => {
  const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
  const attempts = new AttemptJournal(directory, () => 1_000);
  const ledger = new DeliveryNotices(directory, async () => undefined);
  await ledger.announce(notice("run-gone-1", "merged"));
  await ledger.announce(notice("run-gone-1", "local"));
  await purgeFinished({ store, attempts, notices: ledger, policy: { finishedDays: 30, resultDays: 30, maxFinishedRuns: 100 }, now: 1_000 });
  expect(await everything()).not.toContain("run-gone-1");

  await ledger.announce(notice("run-gone-2", "merged"));
  await ledger.announce(notice("run-gone-2", "local"));
  await deleteLocalState({ directory, store, attempts });
  expect((await readdir(directory)).filter(name => name.startsWith("delivery-notices"))).toEqual([]);
});

it("notifies the change made by one look and never again, even if the notification fails", async () => {
  const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
  let status = "running";
  const port = {
    create: async () => ({ id: "agent-1" }),
    snapshot: async () => ({ id: "agent-1", status, lastError: null, pendingPermissions: 0, archived: false, restorable: false, lastUserMessageAt: null }),
    lastReply: async () => "Done.",
  } as unknown as AgentPort;
  const deliver = vi.fn(async () => ({ state: "review" as const, sha, prUrl: pr }));
  const git = { deliver, retire: async () => false } as unknown as GitDelivery;
  // Never answered: the manager must not wait for it.
  const send = vi.fn(() => new Promise<never>(() => undefined));
  const settings = { ...defaultSettings(), providers: { alpha: { use: "primary" as const, funding: "subscription" as const } } };
  // A new ledger each time, as after a restart or a reload: what was told is read from disk.
  const build = (extra: { git?: GitDelivery } = {}) => new RunManager({
    port, store, attempts: new AttemptJournal(directory, () => 1_000), ...extra, announce: new DeliveryNotices(directory, send).announce,
    readCatalog: async () => ({ generatedAt: new Date(0).toISOString(), providers: [{ id: "alpha", label: "alpha", status: "ready", enabled: true,
      source: "builtin", models: [{ id: "alpha-model", label: "alpha", isDefault: true, selectable: true, thinkingOptions: [] }], modes: [] }] }),
    readUsage: async () => null, readSettings: async () => settings, readRoles: async () => ({}), clock: () => 1_000,
  });
  const deliveryAgain = () => store.update(state => ({ result: null, next: { runs: state.runs.map(entry => ({ ...entry, delivery: { state: "pending" as const },
    gitPlan: { repository: "/work/repo", source: "/work/repo", baseRef: "refs/heads/main", baseSha: sha, branch: "feat/x", cwd: "/work/tree", workspaceId: "ws" } })) } }));
  const first = build();
  await first.submit({ prompt: "Add a health endpoint", cwd: "/work/repo" });
  status = "idle";
  await first.tick();
  await deliveryAgain();
  const manager = build({ git });
  await manager.tick();
  await manager.tick();
  await build({ git }).recoverAfterRestart();
  expect((await manager.list())[0]!.delivery).toMatchObject({ state: "review", prUrl: pr });
  expect(send).toHaveBeenCalledTimes(1);
  expect(deliver).toHaveBeenCalledTimes(1);
  // Going back and forth does not tell the same pull request again.
  await deliveryAgain();
  await manager.tick();
  await deliveryAgain();
  await build({ git }).tick();
  expect(deliver).toHaveBeenCalledTimes(3);
  expect(send).toHaveBeenCalledTimes(1);
  // The run record is left as the delivery wrote it.
  expect(JSON.stringify((await manager.list())[0]!.history)).not.toContain("notif");
});
