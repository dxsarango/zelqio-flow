import type { RunSummary } from "../shared/run-views";

const deliveryStops = ["blocked", "review", "manual", "remote_denied"];

/** A delivery that stopped and still waits: one whose pull request was later merged no longer does. */
const stopped = (run: RunSummary) => !run.resolution && deliveryStops.includes(run.delivery?.state ?? "");

/** A run a person has to look at: recorded attention, a stall, a result to review, a model authorization or a delivery that stopped. */
export function needsAttention(run: RunSummary): boolean {
  return run.attention || run.stalled || run.outcome?.state === "needs_review" ||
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
  return run.outcome?.state === "needs_review" ? "flow.outcomeReview" : "flow.actionNeeded";
}

export const recentWindowMs = 7 * 86_400_000;
export const isTerminal = (run: Pick<RunSummary, "status">) => run.status === "delivered" || run.status === "failed" || run.status === "cancelled";

/**
 * `pending`: a person has something to do now: open work that needs a look, or a finished run whose follow-up is recent.
 * `past`: an older finished run that ended in failure or with a follow-up. Zelqio keeps no record that it was resolved, so it
 * stays visible and counted, but it is not presented as a pending intervention. Nothing is hidden or marked resolved.
 */
export type AttentionClass = "pending" | "past";

export function attentionClass(run: RunSummary, now: number): AttentionClass | null {
  if (run.status === "cancelled") return null;
  if (!(needsAttention(run) || run.status === "failed")) return null;
  if (!isTerminal(run)) return "pending";
  return run.updatedAt >= now - recentWindowMs ? "pending" : "past";
}

export const deliveredRecently = (run: RunSummary, now: number) => run.status === "delivered" && run.updatedAt >= now - recentWindowMs;

export const isOpen = (run: RunSummary) => run.status === "running" || run.status === "waiting_quota" || run.status === "queued";
