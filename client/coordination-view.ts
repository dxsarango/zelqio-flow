import { usableCoordinationLocation, type CoordinationBase, type CoordinatorPreview } from "../shared/coordination";
import { ZelqioError } from "../shared/errors";
import type { RunRecord } from "../shared/runs";

/** The decisions of the New coordination panel, kept apart from its rendering. */
export const goalLimit = 20_000;

export type StartBlocker = "project" | "unavailable" | "loading" | "noCoordinator" | "workspace" | "goal" | "goalTooLong";

/**
 * The project of the draft. Until the draft pins one it follows the Runs filter; a pinned project is never replaced, so
 * a goal written (or sent) for one project cannot start in another.
 */
export function draftProject(keys: readonly string[], pinned: string | null, filter: string | null): string | null {
  if (pinned !== null) return keys.includes(pinned) ? pinned : null;
  if (filter !== null && keys.includes(filter)) return filter;
  return keys.length === 1 ? keys[0]! : null;
}

/** Writing or sending pins the shown project. One already pinned stays, also while it is not listed. */
export const pinProject = (pinned: string | null, selected: string | null): string | null => pinned ?? selected;

export function startBlocker(input: { project: string | null; goal: string; preview: CoordinatorPreview | null; failed: boolean }): StartBlocker | null {
  if (!input.project) return "project";
  if (input.failed) return "unavailable";
  if (!input.preview) return "loading";
  if (!usableCoordinationLocation(input.preview.workspace)) return "workspace";
  if (!input.preview.coordinator) return "noCoordinator";
  const goal = input.goal.trim();
  if (!goal) return "goal";
  return goal.length > goalLimit ? "goalTooLong" : null;
}

export const branchOfRef = (ref: string): string => ref.replace(/^refs\/heads\//, "");

/** How the base stands against the integration branch. A differing base can keep a pull request from being delivered. */
export function baseStanding(base: CoordinationBase): "unknown" | "current" | "differs" {
  if (!base.integration) return "unknown";
  return base.integration.behind || base.integration.ahead ? "differs" : "current";
}

export type BaseChoice = "current" | "integration";

/** A choice exists when the integration branch is known, unless the open branch is that branch at that very commit. */
export const offersChoice = (base: CoordinationBase): boolean => !!base.integration &&
  (base.integration.sha !== base.sha || branchOfRef(base.ref) !== base.integration.ref.slice(base.integration.ref.indexOf("/") + 1));

/**
 * What a start would use: the person's pick, or else the integration branch when the open branch is missing some of its
 * commits. Being only ahead is continuing a branch.
 */
export function baseChoice(base: CoordinationBase, picked: BaseChoice | null): BaseChoice {
  if (!offersChoice(base)) return "current";
  return picked ?? (base.integration!.behind ? "integration" : "current");
}

/** The base sent with the request: exactly the branch and commit on screen. */
export function chosenBase(base: CoordinationBase, picked: BaseChoice | null): { ref: string; sha: string; remote?: string } {
  return baseChoice(base, picked) === "integration"
    ? { ref: "refs/remotes/" + base.integration!.ref, sha: base.integration!.sha, remote: base.integration!.remote }
    : { ref: base.ref, sha: base.sha };
}

/** Tells whether what is about to be used is still what the person saw. */
export const baseToken = (base: CoordinationBase, picked: BaseChoice | null): string =>
  JSON.stringify([base.directory, chosenBase(base, picked)]);

/** One request, one key: the server returns the same run for it instead of starting a second coordinator. */
export function requestKey(now: number = Date.now(), random: () => number = Math.random): string {
  return `nc-${now.toString(36)}-${Math.floor(random() * 36 ** 8).toString(36)}`;
}

/**
 * What is known after asking to start.
 * - `started`: Paseo created the coordinator. Authority is confirmed by the session itself, not by this.
 * - `accepted`: the run is stored and no coordinator exists yet.
 * - `failed` and `cancelled`: the run ended. An agent may still exist, so the panel says so before another request.
 * - `rejected`: the server refused before storing anything.
 * - `unknown`: the answer was lost, so a coordinator may exist. Only the owner repeats it, with the same key.
 */
export type StartOutcome =
  | { kind: "started"; runId: string; agentId: string }
  | { kind: "accepted"; runId: string; state: "queued" | "waiting_quota" | "launching" }
  | { kind: "failed"; runId: string; message: string | null }
  | { kind: "cancelled"; runId: string }
  | { kind: "rejected"; message: string }
  | { kind: "unknown"; message: string };

export function outcomeOfRun(run: RunRecord): StartOutcome {
  if (run.status === "failed") return { kind: "failed", runId: run.id, message: run.error ?? null };
  if (run.status === "cancelled") return { kind: "cancelled", runId: run.id };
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
 * run that ended or a started coordinator makes another request a new one.
 */
export function keepsKey(outcome: StartOutcome): boolean {
  return outcome.kind !== "failed" && outcome.kind !== "cancelled" && outcome.kind !== "started";
}

const signatureOf = (cwd: string, goal: string): string => JSON.stringify([cwd, goal.trim()]);

/**
 * The key of the request for this checkout and goal. Every unsettled request keeps its own, so sending something else in
 * between does not turn a repeat of an unanswered one into a second coordinator.
 */
export function keyFor(keys: Map<string, string>, cwd: string, goal: string, make: () => string = requestKey): string {
  const signature = signatureOf(cwd, goal);
  const key = keys.get(signature) ?? make();
  keys.set(signature, key);
  return key;
}

export function settleKey(keys: Map<string, string>, cwd: string, goal: string, outcome: StartOutcome): void {
  if (!keepsKey(outcome)) keys.delete(signatureOf(cwd, goal));
}
