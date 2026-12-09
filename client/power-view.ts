import type { PowerState } from "../shared/power";

/**
 * What the sleep hold amounts to right now. Only `active` means the computer is held awake; every other value, including
 * `unknown`, must never be presented as protection against sleep.
 */
export type PowerVerdict = "unknown" | "active" | "releasing" | "unverified" | "idle" | "off";

/** `state` is undefined while it could not be read. A hold that was requested but is not active could not be verified. */
export function powerVerdict(state: PowerState | undefined): PowerVerdict {
  if (!state) return "unknown";
  if (state.holdActive) return state.preventSleep ? "active" : "releasing";
  if (state.holdRequested) return "unverified";
  return state.preventSleep ? "idle" : "off";
}

export type SuspendRequestKey = "none" | "pending" | "cancelled" | "expired" | "done";

export function suspendRequestKey(state: PowerState): SuspendRequestKey {
  return state.request ? state.request.state : "none";
}
