import { describe, expect, it } from "vitest";
import { baseChoice, basePickFor, baseStanding, baseToken, branchOfRef, chosenBase, draftProject, goalLimit, keepsKey, keyFor, outcomeOfError, outcomeOfRun, pinProject, requestKey, settleKey, startBlocker } from "../client/coordination-view";
import type { CoordinatorPreview } from "../shared/coordination";
import { ZelqioError } from "../shared/errors";
import { runSubmitInput, type RunRecord } from "../shared/runs";

const preview: CoordinatorPreview = {
  coordinator: { provider: "alpha", model: "alpha-model" }, reasons: [], strategy: "balanced", strategySource: "global",
  mode: "review_first", workflow: "pull_request", remoteAuthorization: "per_project", workspace: "worktree",
  permissions: "native_review", localExecution: "ask_per_task", extraUsage: false, base: null,
};
const ready = { project: "/work/repo", goal: "Review the change.", preview, failed: false };
const run = (patch: Partial<RunRecord>) => ({ id: "run-1", status: "running", current: null, ...patch }) as RunRecord;

describe("New coordination decisions", () => {
  it("starts only with a project, an eligible coordinator, a usable checkout and a goal", () => {
    expect(startBlocker(ready)).toBeNull();
    expect(startBlocker({ ...ready, project: null })).toBe("project");
    expect(startBlocker({ ...ready, failed: true })).toBe("unavailable");
    expect(startBlocker({ ...ready, preview: null })).toBe("loading");
    expect(startBlocker({ ...ready, preview: { ...preview, coordinator: null, reasons: ["provider_off"] } })).toBe("noCoordinator");
    expect(startBlocker({ ...ready, preview: { ...preview, workspace: "blocked" } })).toBe("workspace");
    expect(startBlocker({ ...ready, goal: "  \n " })).toBe("goal");
    expect(startBlocker({ ...ready, goal: "x".repeat(goalLimit + 1) })).toBe("goalTooLong");
    // A directory that is not a repository can still be coordinated.
    expect(startBlocker({ ...ready, preview: { ...preview, workspace: "directory" } })).toBeNull();
    expect(startBlocker({ ...ready, preview: { ...preview, workspace: "managed" } })).toBeNull();
    for (const workspace of ["retired", "inaccessible", "unverifiable"] as const) {
      expect(startBlocker({ ...ready, preview: { ...preview, workspace, coordinator: null } })).toBe("workspace");
    }
  });

  it("defaults to the exact configured integration ref even when the open branch is ahead or at the same commit", () => {
    const head = "a".repeat(40), tip = "b".repeat(40);
    const base = (behind: number, ahead: number, sha = tip) => ({ directory: "/work/repo", ref: "refs/heads/old/topic", sha: head,
      uncommitted: 0, integration: { ref: "origin/develop", sha, remote: "d".repeat(16), behind, ahead } });
    expect(branchOfRef(base(0, 0).ref)).toBe("old/topic");
    expect(baseStanding(base(0, 0, head))).toBe("current");
    expect(baseStanding(base(0, 2))).toBe("differs");
    expect(baseStanding({ ...base(0, 0), integration: null })).toBe("unknown");
    const sameBranch = { ...base(0, 0, head), ref: "refs/heads/develop" };
    expect(chosenBase(sameBranch, null)).toEqual({ ref: "refs/remotes/origin/develop", sha: head, remote: "d".repeat(16) });
    expect(chosenBase(sameBranch, "current")).toEqual({ ref: "refs/heads/develop", sha: head });
    expect(baseChoice(base(0, 0, head), null)).toBe("integration");
    expect(baseChoice(base(6, 2), null)).toBe("integration");
    expect(baseChoice(base(0, 2), null)).toBe("integration");
    expect(baseChoice(base(6, 2), "current")).toBe("current");
    expect(chosenBase(base(6, 2), null)).toEqual({ ref: "refs/remotes/origin/develop", sha: tip, remote: "d".repeat(16) });
    expect(chosenBase(base(6, 2), "current")).toEqual({ ref: "refs/heads/old/topic", sha: head });
    expect(baseToken(base(6, 2), null)).not.toBe(baseToken(base(6, 2), "current"));
    expect(baseToken(base(6, 2), null)).not.toBe(baseToken(base(7, 2, "c".repeat(40)), null));
    // The same ref and commit with the remote pointed elsewhere is not what was seen.
    expect(baseToken(base(6, 2), null)).not.toBe(baseToken({ ...base(6, 2), integration: { ...base(6, 2).integration, remote: "e".repeat(16) } }, null));
  });

  it("keeps explicit picks through a refresh of the same checkout and falls back to its open ref without integration", () => {
    const base = { directory: "/work/repo", ref: "refs/heads/topic", sha: "a".repeat(40), uncommitted: 0,
      integration: { ref: "origin/develop", sha: "b".repeat(40), remote: "d".repeat(16), behind: 1, ahead: 0 } };
    const pick = { project: ready.project, directory: base.directory, choice: "current" as const };
    const refreshed = { ...base, sha: "c".repeat(40) };
    expect(chosenBase(refreshed, basePickFor(pick, ready.project, refreshed))).toEqual({ ref: base.ref, sha: refreshed.sha });
    expect(basePickFor(pick, "/work/other", refreshed)).toBeNull();
    expect(basePickFor(pick, ready.project, { ...refreshed, directory: "/work/trees/topic" })).toBeNull();
    expect(chosenBase({ ...base, integration: null }, "integration")).toEqual({ ref: base.ref, sha: base.sha });
  });

  it("makes a request key the server accepts", () => {
    const key = requestKey(1_800_000_000_000, () => 0.999999);
    expect(runSubmitInput.parse({ prompt: "x", cwd: "/work/repo", key }).key).toBe(key);
    expect(requestKey(1, () => 0.1)).not.toBe(requestKey(1, () => 0.2));
  });

  it("reports a coordinator only when Paseo created one", () => {
    const current = { agentId: "agent-1", provider: "alpha", model: "alpha-model", startedAt: 1 };
    expect(outcomeOfRun(run({ current }))).toEqual({ kind: "started", runId: "run-1", agentId: "agent-1" });
    expect(outcomeOfRun(run({}))).toEqual({ kind: "accepted", runId: "run-1", state: "launching" });
    expect(outcomeOfRun(run({ status: "queued" }))).toEqual({ kind: "accepted", runId: "run-1", state: "queued" });
    expect(outcomeOfRun(run({ status: "waiting_quota", current }))).toMatchObject({ kind: "accepted", state: "waiting_quota" });
    expect(outcomeOfRun(run({ status: "failed", error: "Could not create the agent." }))).toEqual({ kind: "failed", runId: "run-1", message: "Could not create the agent." });
  });

  it("treats a lost answer as possibly started and keeps its key", () => {
    const refused = outcomeOfError(new ZelqioError("invalid_input", "Unknown role"));
    expect(refused.kind).toBe("rejected");
    for (const error of [new Error("RPC timed out"), new ZelqioError("unavailable", "Paseo is unavailable"), "closed"]) {
      expect(outcomeOfError(error).kind).toBe("unknown");
      expect(keepsKey(outcomeOfError(error))).toBe(true);
    }
    expect(keepsKey(refused)).toBe(true);
    expect(keepsKey(outcomeOfRun(run({ status: "failed" })))).toBe(false);
    expect(keepsKey(outcomeOfRun(run({ status: "queued" })))).toBe(true);
  });

  it("keeps a key for every unanswered request, also after sending something else", () => {
    let count = 0;
    const make = () => `nc-${++count}`;
    const keys = new Map<string, string>();
    const lost = outcomeOfError(new Error("RPC timed out"));
    expect(keyFor(keys, "/work/repo", "Review.", make)).toBe("nc-1");
    settleKey(keys, "/work/repo", "Review.", lost);
    expect(keyFor(keys, "/work/repo", "Something else.", make)).toBe("nc-2");
    expect(keyFor(keys, "/work/other", "Review.", make)).toBe("nc-3");
    // Back to the unanswered one: the server must see the same request.
    expect(keyFor(keys, "/work/repo", "  Review.  ", make)).toBe("nc-1");
    settleKey(keys, "/work/repo", "Review.", outcomeOfRun(run({ current: { agentId: "agent-1", provider: "alpha", model: "alpha-model", startedAt: 1 } })));
    expect(keyFor(keys, "/work/repo", "Review.", make)).toBe("nc-4");
  });

  it("tells a cancelled run from one that failed", () => {
    expect(outcomeOfRun(run({ status: "cancelled" }))).toEqual({ kind: "cancelled", runId: "run-1" });
    expect(keepsKey(outcomeOfRun(run({ status: "cancelled" })))).toBe(false);
  });

  it("never moves a pinned draft to another project", () => {
    expect(draftProject(["a", "b"], null, "b")).toBe("b");
    expect(draftProject(["a"], null, null)).toBe("a");
    expect(draftProject(["a", "b"], null, null)).toBeNull();
    expect(draftProject(["a", "b"], "a", "b")).toBe("a");
    expect(draftProject(["b"], "a", "b")).toBeNull();
    // Editing while the pinned project is not listed must not adopt the one now shown by the filter.
    const kept = pinProject("a", draftProject(["b"], "a", "b"));
    expect(kept).toBe("a");
    expect(draftProject(["b"], kept, "b")).toBeNull();
    expect(pinProject(null, "b")).toBe("b");
  });
});
