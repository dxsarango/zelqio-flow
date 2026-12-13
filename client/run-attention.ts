import type { RunSummary } from "../shared/run-views";

const deliveryStops = ["blocked", "review", "manual", "remote_denied"];

/** A pull request was the requested delivery: it is published and merging it is the owner's own step, not an incident. */
export const awaitingManualMerge = (run: RunSummary) =>
  run.delivery?.state === "review" && run.delivery.reason === "merge_not_authorized" && run.delivery.prUrl !== null;

/** A delivery that stopped and still waits: not one later merged outside Zelqio Flow, nor a pull request awaiting its merge. */
const stopped = (run: RunSummary) => !run.resolution && deliveryStops.includes(run.delivery?.state ?? "") && !awaitingManualMerge(run);

/** A run a person has to look at: recorded attention, a stall, a result to review, a model authorization or a delivery that stopped. */
function needsAttention(run: RunSummary): boolean {
  return run.status === "failed" || run.attention || run.stalled || run.outcome?.state === "needs_review" ||
    run.local?.state === "proposed" || run.local?.state === "postponed" || stopped(run);
}

export function attentionMessage(run: RunSummary) {
  if (run.local?.state === "proposed" || run.local?.state === "postponed") return "flow.modelApproval";
  if (run.stalled) return "flow.stalled";
  const delivery = run.delivery;
  if (delivery && stopped(run)) {
    switch (delivery.reason) {
      case "integration_worktree_dirty": return "flow.deliveryReasons.integrationDirty";
      case "sensitive_content": return "flow.deliveryReasons.sensitiveContent";
      case "main_checkout": return "flow.deliveryReasons.mainCheckout";
      case "operation_pending": return "flow.deliveryReasons.operationPending";
    }
    if (delivery.state === "review") return "flow.deliveryReview";
    if (delivery.state === "manual") return "flow.deliveryReasons.manual";
    if (delivery.state === "remote_denied") return "flow.deliveryReasons.remoteDenied";
    return "flow.deliveryReasons.blocked";
  }
  if (run.outcome?.state === "needs_review") return "flow.outcomeReview";
  if (run.status === "failed") return "overview.failed";
  return "flow.actionNeeded";
}

export const runViews = ["active", "attention", "history"] as const;
export type RunView = typeof runViews[number];
export type RunClassification = Record<RunView, boolean>;
export type RunCounts = Record<RunView, number>;

export function pendingDelivery(run: RunSummary): "pending" | "checks" | undefined {
  const state = run.delivery?.state;
  if (run.status === "delivered" && (state === "pending" || state === "checks")) return state;
}

export function classifyRun(run: RunSummary): RunClassification {
  // The agent can have finished while the coordination still has delivery work in progress.
  const active = run.status === "running" || run.status === "queued" || run.status === "waiting_quota" ||
    pendingDelivery(run) !== undefined;
  const attention = !run.acknowledgement && needsAttention(run);
  return { active, attention, history: !active && !attention };
}

export function countRuns(runs: readonly RunSummary[]): RunCounts {
  const counts = { active: 0, attention: 0, history: 0 };
  for (const run of runs) {
    const classification = classifyRun(run);
    for (const view of runViews) if (classification[view]) counts[view]++;
  }
  return counts;
}
