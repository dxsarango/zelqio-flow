import type { EvidencePreviewInput } from "../shared/evidence-preview";

type PlannedCheck = EvidencePreviewInput["policy"]["checks"][number];

/** What a check examines. A check with no scope applies to every candidate. */
export type CheckScope = "code" | "docs" | "ui" | "any";
export interface CheckSpec { kind: "local" | "ci"; command: string; scope: CheckScope; required: boolean }

const docsPath = /\.(?:md|mdx|txt|rst)$|^docs\//i;
const uiPath = /^(?:client|ui|frontend)\/|\.(?:css|scss|less|svg|html|vue|svelte|tsx|jsx)$/i;

/** The kinds of change a candidate contains, from its file list. Unknown paths count as code: never as less than they are. */
export function changeScopes(files: readonly string[]): Set<Exclude<CheckScope, "any">> {
  const scopes = new Set<Exclude<CheckScope, "any">>();
  for (const path of files) {
    if (docsPath.test(path)) scopes.add("docs");
    else if (uiPath.test(path)) { scopes.add("ui"); scopes.add("code"); }
    else scopes.add("code");
  }
  return scopes;
}

/**
 * A proportional plan: a check whose scope the candidate does not touch is not applicable; every other check keeps its
 * required flag. An empty change plans nothing as not applicable, because an unknown change is not a small one.
 */
export function planChecks(files: readonly string[], specs: readonly CheckSpec[]): PlannedCheck[] {
  const scopes = changeScopes(files);
  return specs.map(spec => {
    const applicable = files.length === 0 || spec.scope === "any" || scopes.has(spec.scope);
    return { kind: spec.kind, command: spec.command, required: applicable && spec.required, applicable };
  });
}
