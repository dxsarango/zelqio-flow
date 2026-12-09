import type { RunSummary } from "../shared/run-views";

const deliveryStops = ["blocked", "review", "manual", "remote_denied"];

/** A run a person has to look at: recorded attention, a stall, a result to review, a model authorization or a delivery that stopped. */
export function needsAttention(run: RunSummary): boolean {
  return run.attention || run.stalled || run.outcome?.state === "needs_review" ||
    run.local?.state === "proposed" || run.local?.state === "postponed" || deliveryStops.includes(run.delivery?.state ?? "");
}

export function attentionMessage(run: RunSummary) {
  if (run.local?.state === "proposed" || run.local?.state === "postponed") return "flow.modelApproval";
  if (run.stalled) return "flow.stalled";
  const delivery = run.delivery;
  if (delivery && deliveryStops.includes(delivery.state)) {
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
  return run.outcome?.state === "needs_review" ? "flow.outcomeReview" : "flow.actionNeeded";
}

export const isOpen = (run: RunSummary) => run.status === "running" || run.status === "waiting_quota" || run.status === "queued";
