import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { AttemptJournal } from "../server/attempt-journal";
import { deliveryNotice, notifyOnce } from "../server/delivery-notice";
import type { GitDelivery } from "../server/git-delivery";
import { RunManager, type AgentPort } from "../server/run-manager";
import { VersionedStore } from "../server/store";
import { runsState, type RunDelivery, type RunRecord } from "../shared/runs";
import { defaultSettings } from "../shared/settings";

const sha = "a".repeat(40);
const run = (delivery: RunDelivery, extra: Partial<RunRecord> = {}) =>
  ({ id: "run", parentRunId: null, prompt: "private request text", current: { agentId: "agent-1" }, delivery, ...extra }) as RunRecord;
const pr = "https://github.com/o/r/pull/12";

it("announces a published pull request with its commit, review and test evidence, and no request text", () => {
  const published = run({ state: "checks", sha, prUrl: pr },
    { reviews: [{ sha, reviewerRunId: "rev", verdict: "approved", independent: true, at: 1 }] });
  const tasks = [{ parentRunId: "run", capability: "test", status: "delivered" }] as RunRecord[];
  const notice = deliveryNotice(run({ state: "pending" }), published, tasks)!;
  expect(notice).toEqual({ title: "PR #12 published · publicada", body: "aaaaaaa · review ✓ · QA finished · terminado",
    key: "zelqio:published:run", open: { type: "agent", agentId: "agent-1" } });
  expect(JSON.stringify(notice)).not.toContain("private");
});

it("says nothing while a delivery only waits, and tells a block, a merge and a local commit once each", () => {
  const waiting = run({ state: "checks", sha, prUrl: pr });
  expect(deliveryNotice(run({ state: "pending" }), run({ state: "pending" }), [])).toBeNull();
  expect(deliveryNotice(waiting, run({ state: "review", sha, prUrl: pr }), [])).toBeNull();
  expect(deliveryNotice(waiting, waiting, [])).toBeNull();
  expect(deliveryNotice(waiting, run({ state: "merged", sha, prUrl: pr }), [])?.title).toBe("PR #12 merged · fusionada");
  expect(deliveryNotice(waiting, run({ state: "blocked", reason: "checks_failed", sha }), [])?.body).toBe("aaaaaaa · checks_failed");
  expect(deliveryNotice(run({ state: "pending" }), run({ state: "local", sha }), [])?.title).toBe("Local commit ready · Commit local listo");
  // A block that will be retried is not announced, and the key stays within what Paseo accepts.
  expect(deliveryNotice(waiting, run({ state: "blocked", reason: "git_evidence_unavailable", sha, prUrl: pr, nextAt: 1 }), [])).toBeNull();
  expect(deliveryNotice(waiting, run({ state: "merged", sha, prUrl: pr }, { id: "r".repeat(200) }), [])!.key!.length).toBe(128);
});

it("notifies the change made by one look and never again, even if the notification fails", async () => {
  const directory = await mkdtemp(join(tmpdir(), "zelqio-notice-"));
  try {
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
    const announce = vi.fn(() => new Promise<never>(() => undefined));
    const settings = { ...defaultSettings(), providers: { alpha: { use: "primary" as const, funding: "subscription" as const } } };
    // A new notifier each time, as after a restart: what was told is read from disk.
    const build = (extra: { git?: GitDelivery } = {}) => new RunManager({
      port, store, attempts: new AttemptJournal(directory, () => 1_000), ...extra, announce: notifyOnce(directory, announce),
      readCatalog: async () => ({ generatedAt: new Date(0).toISOString(), providers: [{ id: "alpha", label: "alpha", status: "ready", enabled: true,
        source: "builtin", models: [{ id: "alpha-model", label: "alpha", isDefault: true, selectable: true, thinkingOptions: [] }], modes: [] }] }),
      readUsage: async () => null, readSettings: async () => settings, readRoles: async () => ({}), clock: () => 1_000,
    });
    const first = build();
    await first.submit({ prompt: "Add a health endpoint", cwd: "/work/repo" });
    status = "idle";
    await first.tick();
    await store.update(state => ({ result: null, next: { runs: state.runs.map(entry => ({ ...entry, delivery: { state: "pending" as const },
      gitPlan: { repository: "/work/repo", source: "/work/repo", baseRef: "refs/heads/main", baseSha: sha, branch: "feat/x", cwd: "/work/tree", workspaceId: "ws" } })) } }));
    const manager = build({ git });
    await manager.tick();
    await manager.tick();
    await build({ git }).recoverAfterRestart();
    expect((await manager.list())[0]!.delivery).toMatchObject({ state: "review", prUrl: pr });
    expect(announce).toHaveBeenCalledTimes(1);
    expect(deliver).toHaveBeenCalledTimes(1);
    // Going back and forth does not tell the same pull request again.
    await store.update(state => ({ result: null, next: { runs: state.runs.map(entry => ({ ...entry, delivery: { state: "pending" as const } })) } }));
    await manager.tick();
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(announce).toHaveBeenCalledTimes(1);
    await store.update(state => ({ result: null, next: { runs: state.runs.map(entry => ({ ...entry, delivery: { state: "pending" as const } })) } }));
    await build({ git }).tick();
    expect(announce).toHaveBeenCalledTimes(1);
    // The run record is left as the delivery wrote it.
    expect(JSON.stringify((await manager.list())[0]!.history)).not.toContain("notif");
  } finally { await rm(directory, { recursive: true, force: true }); }
});
