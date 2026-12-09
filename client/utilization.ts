import type { RunSummary } from "../shared/run-views";
import type { Funding } from "../shared/settings";

/** Retention keeps 30 days of runs, so no period reaches further back. */
export const utilizationPeriods = ["day", "week", "month"] as const;
export type UtilizationPeriod = typeof utilizationPeriods[number];
const periodMs: Record<UtilizationPeriod, number> = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 };
/** At most this many pages of 100 runs are read for one view. */
export const maxUtilizationPages = 20;

export const periodStart = (period: UtilizationPeriod, now: number) => now - periodMs[period];

/**
 * Pages arrive newest-updated first and a run is created before its last update, so once the last loaded run was
 * updated before the period started, no later page holds a run created inside it.
 */
export function needsMoreRuns(loaded: readonly RunSummary[], hasNext: boolean, pages: number, period: UtilizationPeriod, now: number): boolean {
  const last = loaded[loaded.length - 1];
  return hasNext && pages < maxUtilizationPages && (last === undefined || last.updatedAt >= periodStart(period, now));
}

/**
 * Pages use a keyset position, so a run updated while older pages load moves above the first page and no later page
 * returns it. Merging a first page read after paging recovers it; each run counts once, in its latest recorded state.
 */
export function mergeRuns(pages: readonly RunSummary[], head: readonly RunSummary[]): RunSummary[] {
  const runs = new Map<string, RunSummary>();
  for (const run of [...pages, ...head]) {
    const known = runs.get(run.id);
    if (!known || run.updatedAt >= known.updatedAt) runs.set(run.id, run);
  }
  return [...runs.values()];
}

export interface Share { key: string | null; count: number }

/** Counts per key, largest first; ties keep key order. A null key is a run without the recorded value. */
export function distribution<T>(items: readonly T[], keyOf: (item: T) => string | null): Share[] {
  const counts = new Map<string | null, number>();
  for (const item of items) {
    const key = keyOf(item);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return [...counts].map(([key, count]) => ({ key, count }))
    .sort((a, b) => b.count - a.count || (a.key ?? "￿").localeCompare(b.key ?? "￿"));
}

/** Keeps the largest `limit` shares and folds the rest into one share under `other`. */
export function topShares(shares: readonly Share[], limit: number, other = "__other__"): Share[] {
  if (shares.length <= limit) return [...shares];
  const kept = shares.slice(0, limit - 1);
  return [...kept, { key: other, count: shares.slice(limit - 1).reduce((sum, share) => sum + share.count, 0) }];
}

export interface Utilization {
  /** Runs created inside the period among the loaded ones: the denominator of every figure. */
  runs: number;
  coordinations: number;
  delegated: number;
  attempts: number;
  retried: number;
  reassignments: number;
  reassignedRuns: number;
  recoveries: number;
  exhaustions: number;
  /** Runs with a recorded provider and model: the denominator of the provider, model and funding figures. */
  assigned: number;
  status: Share[];
  provider: Share[];
  model: Share[];
  role: Share[];
  /** Declared by the owner in Settings; nothing verifies it. */
  funding: Share[];
}

export function summarizeUtilization(all: readonly RunSummary[], period: UtilizationPeriod, now: number,
  fundingOf: (provider: string, model: string) => Funding | null): Utilization {
  const start = periodStart(period, now);
  const runs = all.filter(run => run.createdAt >= start && run.createdAt <= now);
  const assigned = runs.filter(run => run.current !== null);
  const count = (kind: string) => runs.reduce((sum, run) => sum + (run.history[kind] ?? 0), 0);
  return {
    runs: runs.length,
    coordinations: runs.filter(run => run.parentRunId === null).length,
    delegated: runs.filter(run => run.parentRunId !== null).length,
    attempts: runs.reduce((sum, run) => sum + run.attempts, 0),
    retried: runs.filter(run => run.attempts > 1).length,
    reassignments: count("reassigned"),
    reassignedRuns: runs.filter(run => (run.history.reassigned ?? 0) > 0).length,
    recoveries: count("resumed"),
    exhaustions: count("exhausted"),
    assigned: assigned.length,
    status: distribution(runs, run => run.status),
    provider: distribution(assigned, run => run.current?.provider ?? null),
    model: distribution(assigned, run => run.current ? `${run.current.provider} / ${run.current.model}` : null),
    role: distribution(runs, run => run.role),
    funding: distribution(assigned, run => run.current ? fundingOf(run.current.provider, run.current.model) : null),
  };
}

/** Metrics that need a source Paseo 0.20.2 does not provide to plugins. Each is shown as unavailable with its reason. */
export const unavailableMetrics = ["tokens", "billedCost", "apiEquivalent", "avoidedCost", "displacedTokens", "tokenSavings"] as const;
