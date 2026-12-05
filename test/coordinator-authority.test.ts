import { describe, expect, it } from "vitest";
import { evaluateCoordinatorAuthority, runLease } from "../server/coordinator-authority";

const lease = { agent: "root", epoch: 3, checkpoint: "cp", acquiredAt: 100, expiresAt: 200 };
const session = { provider: "claude", model: "claude-model", sessionId: "s2" };
const claim = { agent: "root", epoch: 3, session };
const evaluate = (over: Partial<Parameters<typeof evaluateCoordinatorAuthority>[0]> = {}) =>
  evaluateCoordinatorAuthority({ lease, bound: session, claim, now: 150, ...over });

describe("coordinator authority", () => {
  it("accepts only the leased agent and epoch on the bound session within the lease", () => {
    expect(evaluate()).toEqual({ status: "authoritative", epoch: 3 });
  });

  it("does not infer authority from a matching agent id after a provider, model or session switch", () => {
    expect(evaluate({ bound: { provider: "codex", model: "claude-model", sessionId: "s1" } })).toEqual({ status: "reconcile", reason: "provider_switched" });
    expect(evaluate({ bound: { provider: "claude", model: "other-model", sessionId: "s2" } })).toEqual({ status: "reconcile", reason: "model_switched" });
    expect(evaluate({ bound: { provider: "claude", model: "claude-model", sessionId: "s1" } })).toEqual({ status: "reconcile", reason: "session_replaced" });
  });

  it("revokes an older epoch or another agent", () => {
    expect(evaluate({ lease: { ...lease, epoch: 4 } })).toEqual({ status: "revoked", reason: "newer_epoch" });
    expect(evaluate({ lease: { ...lease, agent: "other" } })).toEqual({ status: "revoked", reason: "other_agent" });
  });

  it("stays unverified without a lease, a binding or a live lease", () => {
    expect(evaluate({ lease: null })).toEqual({ status: "unverified", reason: "no_lease" });
    expect(evaluate({ bound: null })).toEqual({ status: "unverified", reason: "no_session_binding" });
    expect(evaluate({ now: 200 })).toEqual({ status: "unverified", reason: "lease_expired" });
    expect(evaluate({ claim: { ...claim, epoch: 4 } })).toEqual({ status: "unverified", reason: "invalid_lease" });
  });

  it("rejects malformed leases, clocks and claims", () => {
    for (const over of [
      { lease: { ...lease, epoch: 0 } }, { lease: { ...lease, expiresAt: 100 } }, { now: Number.NaN }, { now: 99 },
      { claim: { ...claim, agent: " " } }, { claim: { ...claim, session: { ...session, sessionId: "" } } },
      { claim: { ...claim, session: { ...session, model: "" } } },
    ]) expect(evaluate(over)).toEqual({ status: "unverified", reason: "invalid_lease" });
  });

  it("uses the recorded lease and lets it expire without a heartbeat", () => {
    const run = {
      id: "run-1", status: "running", attempts: 3, updatedAt: 120,
      current: { agentId: "root", startedAt: 100 },
      lease: { epoch: 3, agentId: "root", acquiredAt: 100, progressedAt: 110, expiresAt: 130 },
    };
    expect(runLease(run)).toMatchObject({ agent: "root", epoch: 3, acquiredAt: 100, expiresAt: 130 });
    expect(evaluate({ lease: runLease(run), now: 130 })).toEqual({ status: "unverified", reason: "lease_expired" });
    // A lease recorded for another agent or attempt is not reused: the record's current owner still defines it.
    expect(runLease({ ...run, lease: { ...run.lease, agentId: "other" } }))
      .toMatchObject({ agent: "root", expiresAt: Number.MAX_SAFE_INTEGER });
  });
});
