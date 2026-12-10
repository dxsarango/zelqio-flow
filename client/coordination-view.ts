import type { CoordinatorPreview } from "../shared/coordination";
import { ZelqioError } from "../shared/errors";
import type { RunRecord } from "../shared/runs";

/** The decisions of the New coordination panel, kept apart from its rendering. */
export const goalLimit = 20_000;

export type StartBlocker = "project" | "unavailable" | "loading" | "noCoordinator" | "workspace" | "goal" | "goalTooLong";

export function startBlocker(input: { project: string | null; goal: string; preview: CoordinatorPreview | null; failed: boolean }): StartBlocker | null {
  if (!input.project) return "project";
  if (input.failed) return "unavailable";
  if (!input.preview) return "loading";
  if (!input.preview.coordinator) return "noCoordinator";
  if (input.preview.workspace === "blocked") return "workspace";
  const goal = input.goal.trim();
  if (!goal) return "goal";
  return goal.length > goalLimit ? "goalTooLong" : null;
}

/** One request, one key: the server returns the same run for it instead of starting a second coordinator. */
export function requestKey(now: number = Date.now(), random: () => number = Math.random): string {
  return `nc-${now.toString(36)}-${Math.floor(random() * 36 ** 8).toString(36)}`;
}

/**
 * What is known after asking to start.
 * - `started`: Paseo created the coordinator. Authority is confirmed by the session itself, not by this.
 * - `accepted`: the run is stored and no coordinator exists yet.
 * - `failed`: the run is stored as failed; a new attempt is a new request.
 * - `rejected`: the server refused before storing anything.
 * - `unknown`: the answer was lost, so a coordinator may exist. Only the owner repeats it, with the same key.
 */
export type StartOutcome =
  | { kind: "started"; runId: string; agentId: string }
  | { kind: "accepted"; runId: string; state: "queued" | "waiting_quota" | "launching" }
  | { kind: "failed"; runId: string; message: string | null }
  | { kind: "rejected"; message: string }
  | { kind: "unknown"; message: string };

export function outcomeOfRun(run: RunRecord): StartOutcome {
  if (run.status === "failed" || run.status === "cancelled") return { kind: "failed", runId: run.id, message: run.error ?? null };
  if (run.status === "queued" || run.status === "waiting_quota") return { kind: "accepted", runId: run.id, state: run.status };
  return run.current ? { kind: "started", runId: run.id, agentId: run.current.agentId } : { kind: "accepted", runId: run.id, state: "launching" };
}

/** Codes the server returns before it stores a run. Anything else may have happened after the run was accepted. */
const refusals = ["invalid_input", "not_found", "disabled"];

export function outcomeOfError(error: unknown): StartOutcome {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof ZelqioError && refusals.includes(error.code) ? { kind: "rejected", message } : { kind: "unknown", message };
}

/**
 * Whether asking again for the same goal and project reuses the key, so the server answers with the same run. Only a
 * stored failure or a started coordinator makes another request a new one.
 */
export function keepsKey(outcome: StartOutcome): boolean {
  return outcome.kind !== "failed" && outcome.kind !== "started";
}

/** The key of the request for this checkout and goal: the previous one while it may still be answered by its run. */
export function keyFor(previous: { signature: string; key: string } | null, cwd: string, goal: string, make: () => string = requestKey) {
  const signature = JSON.stringify([cwd, goal.trim()]);
  return previous?.signature === signature ? previous : { signature, key: make() };
}
