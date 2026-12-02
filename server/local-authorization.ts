import { createHash } from "node:crypto";
import type { RunLocalAuthorization, RunRecord } from "../shared/runs";
import type { ZelqioSettings } from "../shared/settings";
import type { RoutingTarget } from "./router";
import { localPolicyRevision, localPolicyStillApplies } from "./local-policy";

/** How long a proposal waits for the owner, and how long an approval stays valid until the run launches. */
export const LOCAL_AUTHORIZATION_TTL_MS = 30 * 60_000;
/** Proposals that may wait for a decision at once. */
export const MAX_OPEN_LOCAL_PROPOSALS = 3;

/** Digest of exactly what the owner is asked to authorize. A run whose scope no longer matches it is never launched. */
export function localScopeDigest(run: Pick<RunRecord, "prompt" | "cwd" | "role" | "capability" | "title" | "complexity">, local: Pick<RunLocalAuthorization, "target" | "operations" | "budgetMs" | "acceptance" | "objective" | "files" | "localOnly">): string {
  const { prompt, cwd, role, capability, title, complexity } = run;
  const { target, operations, budgetMs, acceptance, objective, files, localOnly } = local;
  return createHash("sha256").update(JSON.stringify({
    prompt, cwd, role, capability, title, complexity, target: { provider: target.provider, model: target.model },
    operations, budgetMs, acceptance, objective, files: files ?? [], localOnly,
  })).digest("hex");
}

/** A run waiting for the owner's decision does not start. */
export const heldForOwner = (run: RunRecord): boolean => run.local?.state === "proposed" || run.local?.state === "postponed";

/**
 * The target authorized for this run's next launch, or undefined. Only an approved, unconsumed, unexpired
 * authorization whose scope still matches the run grants anything; a run that already started keeps the approval it was
 * launched with until its creation is confirmed.
 */
export function localGrant(run: RunRecord, now: number, settings?: Pick<ZelqioSettings, "localExecution">): RoutingTarget | undefined {
  const local = run.local;
  if (!local || local.state !== "approved" || settings?.localExecution.mode === "deny") return undefined;
  if (run.status === "queued" && now >= local.expiresAt) return undefined;
  if (local.policyId && now >= local.expiresAt) return undefined;
  if (local.policyId && (!settings || local.policyRevision !== localPolicyRevision(settings.localExecution) || !localPolicyStillApplies(settings.localExecution, local.policyId, {
    cwd: run.cwd, target: local.target, role: run.role, capability: run.capability,
    operations: local.operations, budgetMs: local.budgetMs, files: local.files,
  }, now))) return undefined;
  return localScopeDigest(run, local) === local.scopeDigest ? local.target : undefined;
}
