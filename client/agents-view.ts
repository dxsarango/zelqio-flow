import type { ActivityData } from "../shared/activity";
import type { RunSummary } from "../shared/run-views";
import { buildTopology, type Topology, type TopologyNode } from "./agent-topology";

/** Which coordinations the Agents view lists. Presentation only: nothing here changes what is stored or retained. */
export type AgentFilter = "active" | "recent" | "all";
export const agentFilters: readonly AgentFilter[] = ["active", "recent", "all"];

/** "Recent" covers the last seven days of recorded updates. */
export const recentWindowMs = 7 * 24 * 60 * 60 * 1000;
/** Coordinations shown per project before "show more", so hundreds of historical runs are never drawn at once. */
export const pageOfCoordinations = 20;
/** The graph's project summary draws at most this many coordinations. */
export const summaryLimit = 30;

const liveStatuses: ReadonlySet<RunSummary["status"]> = new Set(["running", "waiting_quota", "queued"]);
export const isLive = (status: RunSummary["status"]) => liveStatuses.has(status);

/** One root run with every run delegated from it: what the user thinks of as one piece of work. */
export interface Coordination {
  root: TopologyNode;
  /** The root and its descendants, depth first. */
  ids: readonly string[];
  /** Some run of the coordination is running, waiting for quota or queued. */
  live: boolean;
  /** Some run needs a person (attention or stalled). */
  attention: boolean;
  /** Some finished run was flagged long ago and has no recorded resolution. Kept in the default view. */
  past: boolean;
  /** Latest recorded update of any of its runs. */
  updatedAt: number;
}

export interface ProjectView {
  key: string | null;
  topology: Topology;
  coordinations: Coordination[];
}

/** Groups the loaded runs by project and, within each project, by coordination, most recently updated first. */
export function projectViews(runs: readonly RunSummary[], activity: ActivityData | undefined, now?: number): ProjectView[] {
  const byProject = new Map<string | null, RunSummary[]>();
  for (const run of runs) {
    const group = byProject.get(run.projectKey) ?? [];
    group.push(run);
    byProject.set(run.projectKey, group);
  }
  const updated = new Map(runs.map(run => [run.id, run.updatedAt]));
  const views = [...byProject].map(([key, group]) => {
    const topology = buildTopology(group, activity, now);
    return { key, topology, coordinations: coordinationsOf(topology, updated) };
  });
  return views.sort((a, b) => (b.coordinations[0]?.updatedAt ?? 0) - (a.coordinations[0]?.updatedAt ?? 0));
}

export function coordinationsOf(topology: Topology, updated: ReadonlyMap<string, number>): Coordination[] {
  const out: Coordination[] = [];
  let current: { root: TopologyNode; ids: string[] } | null = null;
  const close = () => {
    if (!current) return;
    const nodes = current.ids.map(id => topology.nodes.get(id)!);
    out.push({
      root: current.root, ids: current.ids,
      live: nodes.some(node => isLive(node.status)),
      attention: nodes.some(node => node.attention || node.stalled),
      past: nodes.some(node => node.past),
      updatedAt: Math.max(...current.ids.map(id => updated.get(id) ?? 0)),
    });
  };
  // `order` is depth first: a depth-0 entry starts a new coordination.
  for (const id of topology.order) {
    if ((topology.depth.get(id) ?? 0) === 0) {
      close();
      current = { root: topology.nodes.get(id)!, ids: [] };
    }
    current!.ids.push(id);
  }
  close();
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

function matches(node: TopologyNode, needle: string): boolean {
  return [node.title, node.id, node.role, node.provider, node.model].some(value => value?.toLowerCase().includes(needle));
}

/** The coordinations a filter and a search keep. A search matches any run of the coordination. */
export function visibleCoordinations(view: ProjectView, filter: AgentFilter, search: string, now: number): Coordination[] {
  const needle = search.trim().toLowerCase();
  return view.coordinations.filter(item => {
    if (filter === "active" && !item.live && !item.attention && !item.past) return false;
    if (filter === "recent" && item.updatedAt < now - recentWindowMs) return false;
    return !needle || item.ids.some(id => matches(view.topology.nodes.get(id)!, needle));
  });
}

/**
 * Whether a run's branch is open. History stays collapsed by default: only live or attention-needing branches open on their own.
 * The user's choice is the state they chose, not an inversion of the default, so it holds when the default changes.
 */
export function isExpanded(topology: Topology, id: string, chosen: ReadonlyMap<string, boolean>): boolean {
  return chosen.get(id) ?? branchNeedsLook(topology, id);
}

function branchNeedsLook(topology: Topology, id: string, seen = new Set<string>()): boolean {
  if (seen.has(id)) return false;
  seen.add(id);
  const node = topology.nodes.get(id);
  if (!node) return false;
  return node.children.some(child => {
    const item = topology.nodes.get(child);
    return !!item && (isLive(item.status) || item.attention || item.stalled || branchNeedsLook(topology, child, seen));
  }) || (node.parentId === null && isLive(node.status));
}

/** A readable name without inventing history: the recorded title, else the role and a short id. */
export function displayName(node: Pick<TopologyNode, "title" | "id" | "role">): string {
  if (node.title?.trim()) return node.title.trim();
  const short = node.id.replace(/^run-/, "").slice(0, 8);
  return `${node.role} · ${short}`;
}

/** The graph centred on one coordination: only its runs, so a long history is never drawn at once. */
export function focusTopology(runs: readonly RunSummary[], coordination: Coordination, activity: ActivityData | undefined, now?: number): Topology {
  const ids = new Set(coordination.ids);
  return buildTopology(runs.filter(run => ids.has(run.id)), activity, now);
}

/** The project summary: one node per coordination root, with the dependencies recorded between roots. */
export function summaryTopology(runs: readonly RunSummary[], coordinations: readonly Coordination[], activity: ActivityData | undefined, now?: number): Topology {
  const roots = new Set(coordinations.slice(0, summaryLimit).map(item => item.root.id));
  return buildTopology(runs.filter(run => roots.has(run.id)).map(run => ({ ...run, parentRunId: null })), activity, now);
}

/** The coordination that holds a run. */
export function coordinationOf(views: readonly ProjectView[], id: string | null): { view: ProjectView; coordination: Coordination } | null {
  if (!id) return null;
  for (const view of views) {
    const coordination = view.coordinations.find(item => item.ids.includes(id));
    if (coordination) return { view, coordination };
  }
  return null;
}
