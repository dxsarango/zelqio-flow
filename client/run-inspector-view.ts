import type { EvidencePreviewProjection } from "../shared/evidence-preview";

type Check = EvidencePreviewProjection["evidence"]["local"][number];
type OutcomeState = "ok" | "needs_review" | null | undefined;

const agentOutcomeCommand = "agent outcome";

/** The reserved local evidence entry that reports the agent's outcome is not a check Zelqio ran. */
export function isAgentOutcomeCheck(check: Pick<Check, "command">): boolean {
  return check.command === agentOutcomeCommand;
}

/** Splits the projected evidence so the agent outcome is shown apart from the local checks. */
export function splitInspectorEvidence(evidence: EvidencePreviewProjection["evidence"]) {
  return {
    agentOutcome: evidence.local.find(isAgentOutcomeCheck) ?? null,
    local: evidence.local.filter(check => !isAgentOutcomeCheck(check)),
    ci: evidence.ci,
  };
}

/** The agent outcome describes a result, never a passed check, even when the agent reported no failure signals. */
export function agentOutcomeStatusKey(state: OutcomeState): "runList.outcome.ok" | "runList.outcome.needsReview" | "runList.outcome.notAssessed" {
  return state === "needs_review" ? "runList.outcome.needsReview"
    : state === "ok" ? "runList.outcome.ok"
      : "runList.outcome.notAssessed";
}
