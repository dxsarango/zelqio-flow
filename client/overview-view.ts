import type { RunSummary } from "../shared/run-views";
import { classifyRun, type RunCounts } from "./run-attention";

const newest = (a: RunSummary, b: RunSummary) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1);

interface ProjectRow extends RunCounts { key: string | null; updatedAt: number }

export function summarizeOverview(runs: readonly RunSummary[]) {
  const active: RunSummary[] = [], attention: RunSummary[] = [], history: RunSummary[] = [];
  const byProject = new Map<string | null, ProjectRow>();
  for (const run of runs) {
    const row = byProject.get(run.projectKey) ?? { key: run.projectKey, active: 0, attention: 0, history: 0, updatedAt: 0 };
    const classification = classifyRun(run);
    if (classification.active) { active.push(run); row.active++; }
    if (classification.attention) { attention.push(run); row.attention++; }
    if (classification.history) { history.push(run); row.history++; }
    row.updatedAt = Math.max(row.updatedAt, run.updatedAt);
    byProject.set(run.projectKey, row);
  }
  return {
    active: active.sort(newest),
    attention: attention.sort((a, b) => Number(b.status === "failed") - Number(a.status === "failed") || newest(a, b)),
    history: history.sort(newest),
    projects: [...byProject.values()].sort((a, b) => b.attention - a.attention || b.active - a.active || b.updatedAt - a.updatedAt),
  };
}
