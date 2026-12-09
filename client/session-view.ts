import type { DraftOrchestration } from "../shared/orchestration";
import type { SessionAuthority, SessionState } from "../shared/session-state";

export type SessionTone = "muted" | "success" | "warning" | "danger";

const toneOf: Record<SessionAuthority, SessionTone> = {
  authoritative: "success",
  unverified: "warning",
  reconcile: "warning",
  revoked: "danger",
  none: "muted",
};

type LabelKey = "checking" | "unknown" | "unmanaged" | "linked" | "linkedUnstamped" | "active" | "waitingQuota" | "finished";
type ShortKey = `short.${"checking" | "unknown" | "unmanaged" | "unconfirmed" | "active" | "waitingQuota" | "finished"}`;

/** Translation keys under `session.` for the label and the compact label of a session's state. */
export interface SessionStateKeys {
  /** False when Zelqio neither manages the session nor was asked to: there is nothing to show. */
  shown: boolean;
  label: LabelKey;
  short: ShortKey;
  tone: SessionTone;
}

/**
 * What Zelqio can say about a running agent's session, from its own metadata and the read-only session.state RPC.
 * A session that asked for Automatic is "unconfirmed" until the server reports it active, which it does only when the
 * coordinator is authoritative for its epoch.
 */
export function sessionStateKeys(input: {
  runId: string | null;
  intent: DraftOrchestration;
  state: SessionState | null;
  failed: boolean;
}): SessionStateKeys {
  const shown = input.runId !== null || input.intent === "automatic";
  if (input.runId === null) {
    return input.intent === "automatic"
      ? { shown, label: "linkedUnstamped", short: "short.unconfirmed", tone: "warning" }
      : { shown, label: "unmanaged", short: "short.unmanaged", tone: "muted" };
  }
  if (input.failed) return { shown, label: "unknown", short: "short.unknown", tone: "warning" };
  const state = input.state;
  if (state === null) return { shown, label: "checking", short: "short.checking", tone: "muted" };
  switch (state.status) {
    case "active": return { shown, label: "active", short: "short.active", tone: toneOf[state.authority] };
    case "waiting_quota": return { shown, label: "waitingQuota", short: "short.waitingQuota", tone: "warning" };
    case "finished": return { shown, label: "finished", short: "short.finished", tone: "muted" };
    case "linked": return { shown, label: "linked", short: "short.unconfirmed", tone: toneOf[state.authority] };
  }
}

/** The authority reasons the server reports (server/coordinator-authority.ts), each with a translated description. */
export const knownReasons = [
  "no_lease", "invalid_lease", "lease_expired", "no_session_binding", "other_agent", "newer_epoch",
  "provider_switched", "model_switched", "session_replaced",
] as const;
export type KnownReason = typeof knownReasons[number];

/** A reason with a description, or null: an unknown code is shown as it is rather than guessed. */
export function reasonKey(reason: string | null): KnownReason | null {
  return reason !== null && (knownReasons as readonly string[]).includes(reason) ? reason as KnownReason : null;
}
