import type { RunSummary } from "../shared/run-views";
import { isOpen, needsAttention } from "./run-attention";

export const recentWindowMs = 7 * 86_400_000;
const newest = (a: RunSummary, b: RunSummary) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1);

export interface ProjectRow { key: string | null; open: number; attention: number; delivered: number; total: number; updatedAt: number }

export interface OverviewData {
  /** Mutually exclusive: a run is counted once, in the first group that applies. */
  counts: { attention: number; running: number; waiting: number; queued: number; delivered: number };
  /** Runs a person has to look at, plus failures of the last seven days; failures first, then newest. */
  attention: RunSummary[];
  running: RunSummary[];
  /** Waits that need no action: the limit resets or a slot frees up. */
  waiting: RunSummary[];
  /** Finished runs without a pending follow-up, newest first. */
  recent: RunSummary[];
  projects: ProjectRow[];
}

/** Whether a run is listed as needing a person: a follow-up, or a failure recent enough to still matter. */
export function listedForAttention(run: RunSummary, now: number): boolean {
  return needsAttention(run) || (run.status === "failed" && run.updatedAt >= now - recentWindowMs);
}

export function summarizeOverview(runs: readonly RunSummary[], now: number): OverviewData {
  const attention: RunSummary[] = [], running: RunSummary[] = [], waiting: RunSummary[] = [], recent: RunSummary[] = [];
  for (const run of runs) {
    if (listedForAttention(run, now) && run.status !== "cancelled") attention.push(run);
    else if (run.status === "running") running.push(run);
    else if (run.status === "waiting_quota" || run.status === "queued") waiting.push(run);
    else recent.push(run);
  }
  const byProject = new Map<string | null, ProjectRow>();
  for (const run of runs) {
    const row = byProject.get(run.projectKey) ?? { key: run.projectKey, open: 0, attention: 0, delivered: 0, total: 0, updatedAt: 0 };
    row.total += 1;
    if (isOpen(run)) row.open += 1;
    if (listedForAttention(run, now) && run.status !== "cancelled") row.attention += 1;
    if (run.status === "delivered" && run.updatedAt >= now - recentWindowMs) row.delivered += 1;
    row.updatedAt = Math.max(row.updatedAt, run.updatedAt);
    byProject.set(run.projectKey, row);
  }
  return {
    counts: {
      attention: attention.length, running: running.length,
      waiting: waiting.filter(run => run.status === "waiting_quota").length, queued: waiting.filter(run => run.status === "queued").length,
      delivered: recent.filter(run => run.status === "delivered" && run.updatedAt >= now - recentWindowMs).length,
    },
    attention: attention.sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed") || newest(a, b)),
    running: running.sort(newest),
    waiting: waiting.sort(newest),
    recent: recent.sort(newest),
    projects: [...byProject.values()].sort((a, b) => b.attention - a.attention || b.open - a.open || b.updatedAt - a.updatedAt),
  };
}
