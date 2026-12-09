import { z } from "zod";
import { defineZelqioRpc } from "./rpc";
import { runStatus } from "./runs";

const reference = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);

/**
 * A native conversation that carries Zelqio's Automatic intent and is working now, but has no running run behind it.
 * It is what Paseo shows as "linked · authority unconfirmed": the model was routed, nothing coordinates it.
 * - `no_run`: no run record exists for the agent (it was not adopted).
 * - `after_finished_run`: a run adopted it earlier and finished; the conversation kept going after that record.
 * Authority is always `unconfirmed`: a session with a running run and a confirmed coordinator is a run, listed as one.
 */
export const linkedSession = z.strictObject({
  agentId: reference,
  title: z.string().max(160).nullable(),
  projectKey: z.string().nullable(),
  provider: z.string().nullable(),
  model: z.string().nullable(),
  nativeStatus: z.enum(["running", "initializing", "idle", "error", "closed"]),
  /** The native turn that is running now, when Paseo reports one. */
  turnStartedAt: z.int().nonnegative().nullable(),
  updatedAt: z.int().nonnegative(),
  pendingPermissions: z.int().nonnegative(),
  linkage: z.enum(["no_run", "after_finished_run"]),
  /** The latest run recorded for this agent, if any. Its record is never reopened. */
  lastRun: z.strictObject({ id: reference, status: runStatus, updatedAt: z.int().nonnegative(), deliveryState: z.string().nullable() }).nullable(),
  authority: z.literal("unconfirmed"),
});
export type LinkedSession = z.infer<typeof linkedSession>;

export const linkedSessionsData = z.strictObject({
  generatedAt: z.int().nonnegative(),
  sessions: z.array(linkedSession),
  /** False when Paseo's list could not be read: an empty list then means unknown, not none. */
  complete: z.boolean(),
});
export type LinkedSessionsData = z.infer<typeof linkedSessionsData>;

/** Read-only: it lists native sessions and reads the stored runs. It never adopts, stamps, ticks or writes. */
export const linkedSessionsRpc = defineZelqioRpc({ name: "flow.sessions", input: z.strictObject({}), data: linkedSessionsData });
