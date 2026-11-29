/**
 * Formats a date for a locale. Some mobile JavaScript engines lack the dateStyle and timeStyle options or reject an
 * unknown locale, so this falls back to explicit fields and finally to ISO text instead of breaking the screen.
 */
export function dateFormatter(locale: string, style: "short" | "medium"): { format(value: Date): string } {
  const attempts: Array<() => Intl.DateTimeFormat> = [
    () => new Intl.DateTimeFormat(locale, { dateStyle: style, timeStyle: "short" }),
    () => new Intl.DateTimeFormat(locale, { year: "numeric", month: style === "short" ? "numeric" : "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
    () => new Intl.DateTimeFormat(undefined, { year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" }),
  ];
  for (const attempt of attempts) {
    try {
      const formatter = attempt();
      formatter.format(new Date(0));
      return formatter;
    } catch {
      // Try the next, simpler form.
    }
  }
  return { format: (value: Date) => value.toISOString().replace("T", " ").slice(0, 16) };
}

/**
 * Orders runs so each delegated run follows its coordinator, keeping the incoming order among siblings and roots.
 * A run whose parent is not in the list is shown as a root instead of being dropped. `depth` is 0 for roots.
 */
export function groupRunsUnderParents<T extends { id: string; parentRunId?: string | null }>(runs: readonly T[]): Array<{ run: T; depth: number }> {
  const ids = new Set(runs.map((run) => run.id));
  const children = new Map<string, T[]>();
  const roots: T[] = [];
  for (const run of runs) {
    const parent = run.parentRunId;
    if (parent && parent !== run.id && ids.has(parent)) children.set(parent, [...(children.get(parent) ?? []), run]);
    else roots.push(run);
  }
  const result: Array<{ run: T; depth: number }> = [];
  const seen = new Set<string>();
  const visit = (run: T, depth: number) => {
    if (seen.has(run.id)) return;
    seen.add(run.id);
    result.push({ run, depth });
    for (const child of children.get(run.id) ?? []) visit(child, depth + 1);
  };
  for (const run of roots) visit(run, 0);
  // Runs that only reference each other in a cycle have no root; keep them visible.
  for (const run of runs) visit(run, 0);
  return result;
}

type DecidableRun = {
  id: string;
  delivery?: { state: string; reason?: string; sha?: string; approval?: { id: string; policyRevision: string } };
};

/** Builds the decision input for a run waiting for the owner, or null when the run is not waiting with a complete approval. */
export function ownerDecisionInput(run: DecidableRun, outcome: "approved" | "rejected") {
  const { delivery } = run;
  if (delivery?.state !== "review" || delivery.reason !== "human_approval_required" || !delivery.sha || !delivery.approval) return null;
  return { runId: run.id, outcome, candidateSha: delivery.sha, policyRevision: delivery.approval.policyRevision, approvalId: delivery.approval.id };
}
