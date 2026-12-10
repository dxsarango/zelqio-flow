import type { ActivityData } from "../shared/activity";
import type { RunSummary } from "../shared/run-views";
import { buildTopology, type Topology, type TopologyNode } from "./agent-topology";

import type { RunView } from "./run-attention";

/** Coordinations shown per project before "show more", so hundreds of historical runs are never drawn at once. */
export const pageOfCoordinations = 20;
/** The graph's project summary draws at most this many coordinations. */
export const summaryLimit = 30;

/** One root run with every run delegated from it: what the user thinks of as one piece of work. */
export interface Coordination {
  root: TopologyNode;
  /** The root and its descendants, depth first. */
  ids: readonly string[];
  views: Record<RunView, boolean>;
  /** Latest recorded update of any of its runs. */
  updatedAt: number;
}

export interface ProjectView {
  key: string | null;
  topology: Topology;
  coordinations: Coordination[];
}

/** Groups the loaded runs by project and, within each project, by coordination, most recently updated first. */
export function projectViews(runs: readonly RunSummary[], activity: ActivityData | undefined): ProjectView[] {
  const byProject = new Map<string | null, RunSummary[]>();
  for (const run of runs) {
    const group = byProject.get(run.projectKey) ?? [];
    group.push(run);
    byProject.set(run.projectKey, group);
  }
  const updated = new Map(runs.map(run => [run.id, run.updatedAt]));
  const views = [...byProject].map(([key, group]) => {
    const topology = buildTopology(group, activity);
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
      views: {
        active: nodes.some(node => node.classification.active),
        attention: nodes.some(node => node.classification.attention),
        history: nodes.some(node => node.classification.history),
      },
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
export function visibleCoordinations(view: ProjectView, filter: RunView, search: string): Coordination[] {
  const needle = search.trim().toLowerCase();
  return view.coordinations.filter(item => {
    if (!item.views[filter]) return false;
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
    return !!item && (item.classification.active || item.classification.attention || branchNeedsLook(topology, child, seen));
  }) || (node.parentId === null && node.classification.active);
}

/** A readable name without inventing history: the recorded title, else the role and a short id. */
export function displayName(node: Pick<TopologyNode, "title" | "id" | "role">): string {
  if (node.title?.trim()) return node.title.trim();
  const short = node.id.replace(/^run-/, "").slice(0, 8);
  return `${node.role} · ${short}`;
}

/** The graph centred on one coordination: only its runs, so a long history is never drawn at once. */
export function focusTopology(runs: readonly RunSummary[], coordination: Coordination, activity: ActivityData | undefined): Topology {
  const ids = new Set(coordination.ids);
  return buildTopology(runs.filter(run => ids.has(run.id)), activity);
}

/** The project summary: one node per coordination root, with the dependencies recorded between roots. */
export function summaryTopology(runs: readonly RunSummary[], coordinations: readonly Coordination[], activity: ActivityData | undefined): Topology {
  const roots = new Set(coordinations.slice(0, summaryLimit).map(item => item.root.id));
  return buildTopology(runs.filter(run => roots.has(run.id)).map(run => ({ ...run, parentRunId: null })), activity);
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
