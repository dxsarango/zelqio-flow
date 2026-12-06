import type { CoordinatorLease } from "./watchdog";

/** What a session claims about itself. A matching agent id, metadata or tool set is a claim, never proof. */
export interface AuthorityClaim {
  agent: string;
  epoch: number;
  /** Provider, model and provider-internal session id currently serving the agent. */
  session: { provider: string; model: string; sessionId: string };
}

export type AuthorityVerdict =
  | { status: "authoritative"; epoch: number }
  | { status: "unverified"; reason: "no_lease" | "invalid_lease" | "lease_expired" | "no_session_binding" | "coordination_tools_unavailable" | "coordination_tools_unverified" }
  | { status: "revoked"; reason: "other_agent" | "newer_epoch" }
  | { status: "reconcile"; reason: "provider_switched" | "model_switched" | "session_replaced" };

const time = (value: number) => Number.isSafeInteger(value) && value >= 0;

/**
 * The lease a run record already implies: its current agent, its attempt number as the epoch, valid while the run is
 * live. A terminal or queued run has an expired lease (or none), so it can never be reopened by a claim. When the
 * record carries a lease for the same attempt and agent, its recorded expiry is used instead.
 */
export function runLease(run: {
  id: string; status: string; attempts: number; updatedAt: number;
  current: { agentId: string; startedAt: number } | null;
  lease?: { epoch: number; agentId: string; acquiredAt: number; progressedAt: number; expiresAt: number };
}): CoordinatorLease | null {
  if (!run.current) return null;
  if (run.lease && run.lease.agentId === run.current.agentId && run.lease.epoch === run.attempts) {
    return {
      agent: run.lease.agentId, epoch: run.lease.epoch, checkpoint: run.id,
      acquiredAt: run.lease.acquiredAt, expiresAt: run.lease.expiresAt,
    };
  }
  const live = run.status === "running" || run.status === "waiting_quota";
  return {
    agent: run.current.agentId, epoch: run.attempts, checkpoint: run.id, acquiredAt: run.current.startedAt,
    expiresAt: live ? Number.MAX_SAFE_INTEGER : Math.max(run.updatedAt, run.current.startedAt + 1),
  };
}

/**
 * Decides whether a claimant is the one coordinator. It reads a lease and a binding recorded at the effect boundary
 * and changes nothing: it never creates, extends or transfers a lease. Only `authoritative` allows coordinating
 * effects (delegating, writing planning state, integrating). Every other verdict means to stop and reconcile.
 *
 * `bound` is the provider session the lease was last confirmed against. After a provider or model switch the agent id
 * and epoch still match, so the binding is what tells a continued session from a replaced one; the boundary must
 * re-confirm it (a fresh `advance` on the same epoch) before the claimant may act again.
 */
export function evaluateCoordinatorAuthority(request: {
  lease: CoordinatorLease | null;
  bound: AuthorityClaim["session"] | null;
  claim: AuthorityClaim;
  now: number;
}): AuthorityVerdict {
  const { lease, bound, claim, now } = request;
  if (!lease) return { status: "unverified", reason: "no_lease" };
  if (!time(now) || !time(lease.epoch) || lease.epoch === 0 || !time(lease.acquiredAt) || !time(lease.expiresAt)
    || lease.expiresAt <= lease.acquiredAt || !time(claim.epoch) || !claim.agent.trim()
    || !claim.session.provider.trim() || !claim.session.model.trim() || !claim.session.sessionId.trim() || now < lease.acquiredAt) {
    return { status: "unverified", reason: "invalid_lease" };
  }
  if (lease.agent !== claim.agent) return { status: "revoked", reason: "other_agent" };
  if (lease.epoch > claim.epoch) return { status: "revoked", reason: "newer_epoch" };
  if (lease.epoch < claim.epoch || now >= lease.expiresAt) return { status: "unverified", reason: lease.epoch < claim.epoch ? "invalid_lease" : "lease_expired" };
  if (!bound?.provider.trim() || !bound.model.trim() || !bound.sessionId.trim()) return { status: "unverified", reason: "no_session_binding" };
  if (bound.provider !== claim.session.provider) return { status: "reconcile", reason: "provider_switched" };
  if (bound.model !== claim.session.model) return { status: "reconcile", reason: "model_switched" };
  if (bound.sessionId !== claim.session.sessionId) return { status: "reconcile", reason: "session_replaced" };
  return { status: "authoritative", epoch: lease.epoch };
}
