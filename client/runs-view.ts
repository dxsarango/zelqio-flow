import type { RunSummary } from "../shared/run-views";
import { attentionClass, isOpen } from "./run-attention";

export const runViews = ["active", "history"] as const;
export type RunView = typeof runViews[number];
export const periods = ["day", "week", "month", "all"] as const;
export type RunPeriod = typeof periods[number];
const periodMs: Record<Exclude<RunPeriod, "all">, number> = { day: 86_400_000, week: 7 * 86_400_000, month: 30 * 86_400_000 };

/** What the list keeps while the person moves between sections, so coming back finds the same view. */
export interface RunFilters { view: RunView; status: "" | RunSummary["status"]; period: RunPeriod; search: string }
export const defaultRunFilters: RunFilters = { view: "active", status: "", period: "all", search: "" };

export interface RunGroup {
  root: RunSummary;
  /** The root first, then its delegated runs depth first, each with its depth. */
  members: Array<{ run: RunSummary; depth: number }>;
  updatedAt: number;
  /** Something in the coordination is still running or needs a person. */
  active: boolean;
  attention: boolean;
}

/**
 * A root run is the root coordinator when its capability is to coordinate or it has delegated runs (an adopted Automatic
 * agent delegates while recorded as a writer), whatever its state. Delegated runs never are.
 */
export function isRootCoordinator(run: Pick<RunSummary, "parentRunId" | "capability"> & { childRunIds?: readonly string[] }): boolean {
  return run.parentRunId === null && (run.capability === "coordinate" || !!run.childRunIds?.length);
}

const newest = (a: RunSummary, b: RunSummary) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : 1);

/** Groups delegated runs under their coordinator. A run whose parent is not loaded stands as its own root: nothing is invented. */
export function groupRuns(runs: readonly RunSummary[], now: number): RunGroup[] {
  const ids = new Set(runs.map(run => run.id));
  const children = new Map<string, RunSummary[]>();
  const roots: RunSummary[] = [];
  for (const run of runs) {
    if (run.parentRunId !== null && ids.has(run.parentRunId) && run.parentRunId !== run.id) children.set(run.parentRunId, [...(children.get(run.parentRunId) ?? []), run]);
    else roots.push(run);
  }
  const groups: RunGroup[] = [];
  const seen = new Set<string>();
  const walk = (run: RunSummary, depth: number, out: RunGroup["members"]) => {
    if (seen.has(run.id)) return;
    seen.add(run.id);
    out.push({ run, depth });
    for (const child of (children.get(run.id) ?? []).sort(newest)) walk(child, depth + 1, out);
  };
  // A reference cycle has no root: its runs still appear, the newest as the head.
  const queue = [...roots, ...[...runs].sort(newest)];
  for (const root of queue) {
    if (seen.has(root.id)) continue;
    const members: RunGroup["members"] = [];
    walk(root, 0, members);
    groups.push({
      root, members,
      updatedAt: Math.max(...members.map(item => item.run.updatedAt)),
      active: members.some(item => isOpen(item.run) || (item.run.status !== "delivered" && attentionClass(item.run, now) === "pending")),
      attention: members.some(item => attentionClass(item.run, now) === "pending"),
    });
  }
  return groups.sort((a, b) => b.updatedAt - a.updatedAt || (a.root.id < b.root.id ? -1 : 1));
}

function matches(run: RunSummary, needle: string): boolean {
  return [run.title, run.id, run.role, run.current?.provider, run.current?.model].some(value => value?.toLowerCase().includes(needle));
}

/**
 * The coordinations a view keeps. Status and search match any run of a coordination and keep the whole coordination, so a
 * delegated run is never shown without its context. The period only narrows the history.
 */
export function visibleGroups(groups: readonly RunGroup[], filters: RunFilters, now: number): RunGroup[] {
  const needle = filters.search.trim().toLowerCase();
  return groups.filter(group => {
    if ((filters.view === "active") !== group.active) return false;
    if (filters.view === "history" && filters.period !== "all" && group.updatedAt < now - periodMs[filters.period]) return false;
    if (filters.status && !group.members.some(item => item.run.status === filters.status)) return false;
    return !needle || group.members.some(item => matches(item.run, needle));
  });
}
