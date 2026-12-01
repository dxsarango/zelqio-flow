import { z } from "zod";
import { defineZelqioRpc } from "./rpc";

export const suspendRequestState = z.enum(["pending", "cancelled", "expired", "done"]);
export type SuspendRequestState = z.infer<typeof suspendRequestState>;
/** Why a request ended without suspending (`done` has no reason; `expired` is a request that was looked at too late to act on). */
export const suspendReason = z.enum(["user", "option_off", "activity", "hold_active", "unverifiable", "unsupported", "failed"]);
export type SuspendReason = z.infer<typeof suspendReason>;

/** The latest suspend-when-finished request of this session. In memory only: a restart drops it. */
export const suspendRequest = z.strictObject({
  state: suspendRequestState,
  requestedAt: z.number(),
  /** End of the cancel window, epoch ms. The computer is only suspended at or after it, and only if everything is re-verified. */
  deadline: z.number(),
  reason: suspendReason.optional(),
});
export type SuspendRequestView = z.infer<typeof suspendRequest>;

export const powerState = z.strictObject({
  preventSleep: z.boolean(),
  suspendOnFinish: z.boolean(),
  /** The hold the policy asks for right now (option on and work in progress) versus the hold that is actually active. */
  holdRequested: z.boolean(),
  holdActive: z.boolean(),
  /** False while no real suspension exists: nothing is ever suspended and no request is created. */
  suspendSupported: z.boolean(),
  request: suspendRequest.nullable(),
});
export type PowerState = z.infer<typeof powerState>;

/** Read-only. */
export const powerStateRpc = defineZelqioRpc({ name: "power.state", input: z.strictObject({}), data: powerState });
/** Cancels the pending request, if any. Nothing pending is not an error: `cancelled` is false. */
export const powerCancelSuspendRpc = defineZelqioRpc({
  name: "power.cancel-suspend",
  input: z.strictObject({}),
  data: z.strictObject({ cancelled: z.boolean(), state: powerState }),
});
