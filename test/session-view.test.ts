import { describe, expect, it } from "vitest";
import { resources } from "../client/resources";
import { knownReasons, reasonKey, sessionStateKeys, type KnownReason } from "../client/session-view";
import type { AuthorityVerdict } from "../server/coordinator-authority";
import { deriveSessionState, type SessionState } from "../shared/session-state";
import type { RunStatus } from "../shared/runs";

function state(runStatus: RunStatus, authority: "authoritative" | "unverified" | "revoked" | "reconcile" | null): SessionState {
  return deriveSessionState({ runStatus, authority: authority ? { status: authority } : null, epoch: 1, provider: "p", model: "m" });
}

function resolve(language: "en" | "es", key: string): unknown {
  return `session.${key}`.split(".").reduce<unknown>((node, part) => (node as Record<string, unknown> | undefined)?.[part], resources[language]);
}

describe("composer session pill state", () => {
  it("hides the pill where Zelqio neither manages the session nor was asked to", () => {
    expect(sessionStateKeys({ runId: null, intent: "disabled", state: null, failed: false }).shown).toBe(false);
  });

  it("shows Unconfirmed when Automatic was requested and no run is stamped yet", () => {
    const keys = sessionStateKeys({ runId: null, intent: "automatic", state: null, failed: false });
    expect(keys).toMatchObject({ shown: true, short: "short.unconfirmed", tone: "warning" });
  });

  it.each(["unverified", "revoked", "reconcile", null] as const)("shows Unconfirmed for a running session whose authority is %s", (authority) => {
    const keys = sessionStateKeys({ runId: "run-1", intent: "automatic", state: state("running", authority), failed: false });
    expect(keys.short).toBe("short.unconfirmed");
    expect(keys.tone).not.toBe("success");
  });

  it("shows Active only when the coordinator is authoritative", () => {
    const keys = sessionStateKeys({ runId: "run-1", intent: "automatic", state: state("running", "authoritative"), failed: false });
    expect(keys).toMatchObject({ short: "short.active", tone: "success" });
  });

  it("keeps the remaining states", () => {
    expect(sessionStateKeys({ runId: "run-1", intent: "disabled", state: null, failed: false }).short).toBe("short.checking");
    expect(sessionStateKeys({ runId: "run-1", intent: "disabled", state: null, failed: true }).short).toBe("short.unknown");
    expect(sessionStateKeys({ runId: "run-1", intent: "disabled", state: state("waiting_quota", "unverified"), failed: false }).short).toBe("short.waitingQuota");
    expect(sessionStateKeys({ runId: "run-1", intent: "disabled", state: state("delivered", null), failed: false }).short).toBe("short.finished");
  });

  it("resolves every label it can produce in English and Spanish", () => {
    const cases = [
      sessionStateKeys({ runId: null, intent: "automatic", state: null, failed: false }),
      sessionStateKeys({ runId: null, intent: "disabled", state: null, failed: false }),
      sessionStateKeys({ runId: "r", intent: "disabled", state: null, failed: false }),
      sessionStateKeys({ runId: "r", intent: "disabled", state: null, failed: true }),
      ...(["running", "waiting_quota", "delivered", "queued"] as const).flatMap(status =>
        (["authoritative", "unverified"] as const).map(authority => sessionStateKeys({ runId: "r", intent: "automatic", state: state(status, authority), failed: false }))),
    ];
    for (const language of ["en", "es"] as const) {
      for (const keys of cases) {
        expect(typeof resolve(language, keys.label)).toBe("string");
        expect(typeof resolve(language, keys.short)).toBe("string");
      }
      expect(typeof resolve(language, "readOnly")).toBe("string");
      expect(typeof resolve(language, "open")).toBe("string");
    }
  });

  it("describes every authority reason the server reports in English and Spanish, and leaves unknown codes as they are", () => {
    // Fails the typecheck when the server adds or removes a reason without updating the client list.
    type ServerReason = Extract<AuthorityVerdict, { reason: string }>["reason"];
    const same: [KnownReason] extends [ServerReason] ? ([ServerReason] extends [KnownReason] ? true : false) : false = true;
    expect(same).toBe(true);
    expect(new Set(knownReasons).size).toBe(knownReasons.length);
    for (const language of ["en", "es"] as const) {
      for (const reason of knownReasons) {
        const text = resolve(language, `reasons.${reason}`);
        expect(typeof text).toBe("string");
        expect(text).not.toContain("_");
      }
      expect(resolve(language, "reasonCode")).toContain("{{code}}");
    }
    expect(reasonKey("no_session_binding")).toBe("no_session_binding");
    expect(reasonKey("something_new")).toBeNull();
    expect(reasonKey(null)).toBeNull();
  });
});
