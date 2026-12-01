import type { SuspendReason, SuspendRequestView } from "../shared/power";
import { evaluatePowerPolicy } from "./power-policy";

/** How long the user can cancel after the work finished. */
export const SUSPEND_CANCEL_WINDOW_MS = 120_000;
/** A request that is only looked at this long after its deadline is expired, never acted on. */
export const SUSPEND_GRACE_MS = 30_000;

type Activity = "active" | "idle" | "unknown";

/** The one thing that could put the computer to sleep. The production adapter is a stub: nothing suspends yet. */
export interface SuspendAdapter {
  readonly supported: boolean;
  suspend(): Promise<void>;
}

/** No real suspension exists: unsupported, so the policy never plans one, and calling it fails. */
export function stubSuspendAdapter(): SuspendAdapter {
  return { supported: false, suspend: () => Promise.reject(new Error("not implemented")) };
}

/** Whether any run, in any project, still needs the computer. */
export function runsActivity(statuses: readonly string[]): Activity {
  return statuses.some(status => status === "queued" || status === "running" || status === "waiting_quota") ? "active" : "idle";
}

export interface SuspendObservation {
  optionEnabled: boolean;
  /** Runs of all projects of the plugin's state. */
  runs: Activity;
  holdActive: boolean;
  agents: Activity;
  userProcesses: Activity;
}

/**
 * Turns "everything finished" into a pending request with a cancel window, then re-verifies everything at its end before
 * calling the adapter, once. Requests live in memory only, so a restart drops them. Driven by `sync()`; no timers inside.
 */
export class SuspendPlanner {
  /** True once work was seen and its end has not been handled yet. A restart starts disarmed. */
  private armed = false;
  private request: (SuspendRequestView & { id: number }) | null = null;
  private sequence = 0;
  private queue: Promise<void> = Promise.resolve();

  constructor(private readonly deps: {
    adapter: SuspendAdapter;
    observe: () => Promise<SuspendObservation>;
    clock?: () => number;
    windowMs?: number;
  }) {}

  get current(): SuspendRequestView | null {
    if (!this.request) return null;
    const { state, requestedAt, deadline, reason } = this.request;
    return { state, requestedAt, deadline, ...(reason ? { reason } : {}) };
  }

  /** One planning step, serialized with the others. Never throws. */
  sync(): Promise<void> {
    this.queue = this.queue.then(() => this.step()).catch(() => undefined);
    return this.queue;
  }

  /** The user's cancel. Returns whether a pending request was cancelled. */
  cancel(): boolean {
    if (this.request?.state !== "pending") return false;
    this.end("cancelled", "user");
    return true;
  }

  private end(state: "cancelled" | "expired" | "done", reason?: SuspendReason): void {
    if (!this.request || this.request.state !== "pending") return;
    this.request = { ...this.request, state, ...(reason ? { reason } : {}) };
    // New activity or an unreadable signal leaves the finish unhandled, so the next quiet moment may plan again.
    this.armed = state === "cancelled" && (reason === "activity" || reason === "hold_active" || reason === "unverifiable");
  }

  /** Why the computer must not be suspended now, or null when the policy accepts the request. */
  private blocker(obs: SuspendObservation | null, now: number, request: { id: number; deadline: number }): SuspendReason | null {
    if (!obs) return "unverifiable";
    if (!obs.optionEnabled) return "option_off";
    if (obs.runs === "active" || obs.agents === "active" || obs.userProcesses === "active") return "activity";
    if (obs.runs === "unknown" || obs.agents === "unknown" || obs.userProcesses === "unknown") return "unverifiable";
    if (obs.holdActive) return "hold_active";
    if (!this.deps.adapter.supported) return "unsupported";
    const execution = `suspend-${request.id}`;
    const step = evaluatePowerPolicy({
      project: "zelqio-flow", execution, now, executionState: "finished", holdActive: false, holdEnabled: false,
      temporaryHoldSupported: false, suspendSupported: true,
      protectedActivity: { projects: obs.runs, agents: obs.agents, userProcesses: obs.userProcesses },
    }, { project: "zelqio-flow", execution, cancelled: false, expiresAt: request.deadline + SUSPEND_GRACE_MS });
    return step.action === "suspend_candidate" ? null : "unverifiable";
  }

  private async step(): Promise<void> {
    const now = (this.deps.clock ?? Date.now)();
    const obs = await this.deps.observe().catch(() => null);
    const pending = this.request?.state === "pending" ? this.request : null;

    if (pending) {
      const late = now >= pending.deadline + SUSPEND_GRACE_MS;
      const blocked = this.blocker(obs, Math.min(now, pending.deadline), pending);
      if (blocked) return this.end("cancelled", blocked);
      if (now < pending.deadline) return;
      if (late) return this.end("expired");
      // Marked done before the call, so no other step can ask the adapter again for this request.
      this.end("done");
      await this.deps.adapter.suspend().catch(() => {
        this.request = { ...pending, state: "cancelled", reason: "failed" };
      });
      return;
    }

    if (obs?.runs === "active") this.armed = true;
    if (!obs || obs.runs !== "idle" || !this.armed) return;
    if (!obs.optionEnabled) {
      this.armed = false;
      return;
    }
    const candidate = { id: this.sequence + 1, deadline: now + (this.deps.windowMs ?? SUSPEND_CANCEL_WINDOW_MS) };
    if (this.blocker(obs, now, candidate) !== null) return;
    this.sequence = candidate.id;
    this.armed = false;
    this.request = { ...candidate, state: "pending", requestedAt: now };
  }
}
