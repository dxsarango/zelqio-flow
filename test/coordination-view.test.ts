import { describe, expect, it } from "vitest";
import { goalLimit, keepsKey, keyFor, outcomeOfError, outcomeOfRun, requestKey, startBlocker } from "../client/coordination-view";
import type { CoordinatorPreview } from "../shared/coordination";
import { ZelqioError } from "../shared/errors";
import { runSubmitInput, type RunRecord } from "../shared/runs";

const preview: CoordinatorPreview = {
  coordinator: { provider: "alpha", model: "alpha-model" }, reasons: [], strategy: "balanced", strategySource: "global",
  mode: "review_first", workflow: "pull_request", remoteAuthorization: "per_project", workspace: "worktree",
  permissions: "native_review", localExecution: "ask_per_task", extraUsage: false,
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

  it("reuses the key only for the same checkout and goal", () => {
    let count = 0;
    const make = () => `nc-${++count}`;
    const first = keyFor(null, "/work/repo", "Review.", make);
    expect(keyFor(first, "/work/repo", "  Review.  ", make)).toBe(first);
    expect(keyFor(first, "/work/repo", "Review again.", make).key).toBe("nc-2");
    expect(keyFor(first, "/work/other", "Review.", make).key).toBe("nc-3");
  });
});
