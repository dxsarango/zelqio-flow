import { describe, expect, it } from "vitest";
import { deriveSessionState, managedRunId, sessionStateSchema } from "../shared/session-state";

const target = { epoch: 2, provider: "opencode", model: "opencode/deepseek-v4.1-flash-free" };

describe("effective session state", () => {
  it("is active only while running with a confirmed authority", () => {
    expect(deriveSessionState({ runStatus: "running", authority: { status: "authoritative" }, ...target })).toMatchObject({
      status: "active", authority: "authoritative", reason: null, ...target,
    });
  });

  it("is linked, not active, when the authority is unverified, revoked or reconciling", () => {
    for (const authority of [
      { status: "unverified", reason: "no_session_binding" },
      { status: "revoked", reason: "other_agent" },
      { status: "reconcile", reason: "provider_switched" },
    ] as const) {
      expect(deriveSessionState({ runStatus: "running", authority, ...target })).toMatchObject({
        status: "linked", authority: authority.status, reason: authority.reason,
      });
    }
  });

  it("keeps waiting_quota distinct even when the authority is still valid", () => {
    expect(deriveSessionState({ runStatus: "waiting_quota", authority: { status: "authoritative" }, ...target })).toMatchObject({
      status: "waiting_quota", authority: "authoritative",
    });
  });

  it("treats a queued run as linked, never active", () => {
    expect(deriveSessionState({ runStatus: "queued", authority: null, ...target })).toMatchObject({
      status: "linked", authority: "none", reason: null,
    });
  });

  it("treats every terminal status as finished and drops the authority", () => {
    for (const runStatus of ["delivered", "failed", "cancelled"] as const) {
      expect(deriveSessionState({ runStatus, authority: { status: "authoritative" }, ...target })).toMatchObject({
        status: "finished", authority: "none", reason: null, runStatus,
      });
    }
  });

  it("round-trips through the RPC schema", () => {
    const state = deriveSessionState({ runStatus: "running", authority: { status: "authoritative" }, ...target });
    expect(sessionStateSchema.parse(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });
});

describe("managed session identity", () => {
  it("reads only the exact own run id the server stamps", () => {
    expect(managedRunId({ "zelqio.run": "run-abc" })).toBe("run-abc");
    expect(managedRunId({})).toBeNull();
    expect(managedRunId({ "zelqio.run": 42 })).toBeNull();
    expect(managedRunId({ "zelqio.run": "bad id with spaces" })).toBeNull();
    expect(managedRunId(Object.create({ "zelqio.run": "run-abc" }))).toBeNull();
  });
});
