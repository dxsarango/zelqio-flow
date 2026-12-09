import type { RunSummary } from "../shared/run-views";
import { attentionClass, deliveredRecently, isOpen, recentWindowMs } from "./run-attention";

export { recentWindowMs };
const newest = (a: RunSummary, b: RunSummary) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1);

export interface ProjectRow { key: string | null; open: number; attention: number; delivered: number; total: number; updatedAt: number }

export interface OverviewData {
  /**
   * attention, running, waiting and queued never overlap (a run is counted once, in the first group that applies). `past` counts
   * older finished runs not confirmed resolved. `delivered` is independent: every run delivered in the last seven days, also
   * one that still has a follow-up, and it is the same figure the project rows use.
   */
  counts: { attention: number; running: number; waiting: number; queued: number; delivered: number; past: number };
  /** Runs a person has to look at, plus failures of the last seven days; failures first, then newest. */
  attention: RunSummary[];
  /** Older finished runs that failed or kept a follow-up; there is no record that they were resolved. */
  past: RunSummary[];
  running: RunSummary[];
  /** Waits that need no action: the limit resets or a slot frees up. */
  waiting: RunSummary[];
  /** Finished runs without a pending follow-up, newest first. */
  recent: RunSummary[];
  projects: ProjectRow[];
}

export function summarizeOverview(runs: readonly RunSummary[], now: number): OverviewData {
  const attention: RunSummary[] = [], past: RunSummary[] = [], running: RunSummary[] = [], waiting: RunSummary[] = [], recent: RunSummary[] = [];
  for (const run of runs) {
    const kind = attentionClass(run, now);
    if (kind === "pending") attention.push(run);
    else if (kind === "past") past.push(run);
    else if (run.status === "running") running.push(run);
    else if (run.status === "waiting_quota" || run.status === "queued") waiting.push(run);
    else recent.push(run);
  }
  const byProject = new Map<string | null, ProjectRow>();
  for (const run of runs) {
    const row = byProject.get(run.projectKey) ?? { key: run.projectKey, open: 0, attention: 0, delivered: 0, total: 0, updatedAt: 0 };
    row.total += 1;
    if (isOpen(run)) row.open += 1;
    if (attentionClass(run, now) === "pending") row.attention += 1;
    if (deliveredRecently(run, now)) row.delivered += 1;
    row.updatedAt = Math.max(row.updatedAt, run.updatedAt);
    byProject.set(run.projectKey, row);
  }
  return {
    counts: {
      attention: attention.length, running: running.length,
      waiting: waiting.filter(run => run.status === "waiting_quota").length, queued: waiting.filter(run => run.status === "queued").length,
      delivered: runs.filter(run => deliveredRecently(run, now)).length, past: past.length,
    },
    attention: attention.sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed") || newest(a, b)),
    past: past.sort(newest),
    running: running.sort(newest),
    waiting: waiting.sort(newest),
    recent: recent.sort(newest),
    projects: [...byProject.values()].sort((a, b) => b.attention - a.attention || b.open - a.open || b.updatedAt - a.updatedAt),
  };
}
