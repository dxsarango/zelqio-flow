import { z } from "zod";
import { defineZelqioRpc } from "./rpc";
import { runStatus, type RunStatus } from "./runs";

const reference = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);

/** The coordinator verdict as the read-only authority report emits it. `none` means it was never evaluated (terminal run). */
export const sessionAuthority = z.enum(["authoritative", "unverified", "revoked", "reconcile", "none"]);
export type SessionAuthority = z.infer<typeof sessionAuthority>;

/**
 * The effective state of a managed session as the plugin can observe it now. It combines the run record with the
 * authority verdict; it is not the draft intent (`zelqio-flow.orchestration`) and not a configuration reading.
 * - `active`: running and the coordinator is authoritative for its epoch.
 * - `linked`: a run exists but authority is not authoritative (unverified, revoked, reconcile) or it is queued.
 * - `waiting_quota`: preserved while its provider limit is checked.
 * - `finished`: delivered, failed or cancelled.
 */
export const sessionStateSchema = z.strictObject({
  status: z.enum(["active", "linked", "waiting_quota", "finished"]),
  authority: sessionAuthority,
  reason: z.string().max(80).nullable(),
  runStatus,
  provider: z.string().min(1).max(256).nullable(),
  model: z.string().min(1).max(256).nullable(),
  epoch: z.number().int().nonnegative().nullable(),
});
export type SessionState = z.infer<typeof sessionStateSchema>;

/** Read-only: it never reconciles, ticks, cancels or writes. The run id comes from the session's own metadata. */
export const sessionStateRpc = defineZelqioRpc({
  name: "session.state",
  input: z.strictObject({ runId: reference }),
  data: sessionStateSchema,
});

export function deriveSessionState(input: {
  runStatus: RunStatus;
  authority: { status: Exclude<SessionAuthority, "none">; reason?: string } | null;
  epoch: number | null;
  provider: string | null;
  model: string | null;
}): SessionState {
  const base = {
    runStatus: input.runStatus,
    provider: input.provider,
    model: input.model,
    epoch: input.epoch,
  } as const;
  if (input.runStatus === "delivered" || input.runStatus === "failed" || input.runStatus === "cancelled") {
    return { ...base, status: "finished", authority: "none", reason: null };
  }
  const authority = input.authority?.status ?? "none";
  const reason = input.authority?.reason ?? null;
  if (input.runStatus === "waiting_quota") return { ...base, status: "waiting_quota", authority, reason };
  if (input.runStatus === "running" && authority === "authoritative") {
    return { ...base, status: "active", authority, reason: null };
  }
  return { ...base, status: "linked", authority, reason };
}

/** The run id stamped by the server when it creates or reassigns an agent. Absent on native sessions it did not stamp. */
export function managedRunId(metadata: Readonly<Record<string, unknown>>): string | null {
  if (!Object.hasOwn(metadata, "zelqio.run")) return null;
  const value = metadata["zelqio.run"];
  return typeof value === "string" && reference.safeParse(value).success ? value : null;
}
