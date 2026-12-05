import type { ActivityData } from "../shared/activity";
import type { RunSummary } from "../shared/run-views";

type ActivityRun = ActivityData["runs"][number];

/** One run as the Agents view sees it: recorded data joined with activity. Ids, states and bounded labels only. */
export interface TopologyNode {
  id: string;
  title: string | null;
  role: string;
  status: RunSummary["status"];
  parentId: string | null;
  /** The parent exists but is outside the loaded data: shown as unavailable, never drawn as an edge. */
  parentMissing: boolean;
  children: string[];
  dependsOn: string[];
  /** Dependencies on tasks outside the loaded data. */
  dependsOnMissing: string[];
  attempts: number;
  reassignments: number;
  provider: string | null;
  model: string | null;
  agentId: string | null;
  attention: boolean;
  stalled: boolean;
  lastEvent: ActivityRun["lastEvent"];
  /** Whether activity data was found for this run. Without it the flags above are not known. */
  observed: boolean;
}

export interface Topology {
  nodes: ReadonlyMap<string, TopologyNode>;
  /** Roots in the order of the source, followed by children depth first. */
  order: readonly string[];
  roots: readonly string[];
  depth: ReadonlyMap<string, number>;
}

export function buildTopology(runs: readonly RunSummary[], activity: ActivityData | undefined): Topology {
  const known = new Set(runs.map(run => run.id));
  const seen = new Map((activity?.runs ?? []).map(run => [run.id, run]));
  const nodes = new Map<string, TopologyNode>();
  for (const run of runs) {
    const observed = seen.get(run.id);
    const parentId = run.parentRunId && run.parentRunId !== run.id ? run.parentRunId : null;
    const dependsOn = (observed?.dependsOn ?? []).filter(id => id !== run.id);
    nodes.set(run.id, {
      id: run.id, title: run.title, role: run.role, status: run.status, parentId: parentId && known.has(parentId) ? parentId : null,
      parentMissing: parentId !== null && !known.has(parentId), children: [],
      dependsOn: dependsOn.filter(id => known.has(id)), dependsOnMissing: dependsOn.filter(id => !known.has(id)),
      attempts: run.attempts, reassignments: run.history.reassigned ?? 0,
      provider: run.current?.provider ?? null, model: run.current?.model ?? null, agentId: run.current?.agentId ?? null,
      attention: observed?.attention ?? run.attention, stalled: observed?.stalled ?? run.stalled,
      lastEvent: observed?.lastEvent ?? null, observed: observed !== undefined,
    });
  }
  for (const run of runs) {
    const node = nodes.get(run.id)!;
    if (node.parentId) nodes.get(node.parentId)!.children.push(run.id);
  }
  const roots = runs.filter(run => !nodes.get(run.id)!.parentId).map(run => run.id);
  const depth = new Map<string, number>();
  const order: string[] = [];
  const visit = (id: string, level: number) => {
    if (depth.has(id)) return; // A cycle of parents keeps each run once.
    depth.set(id, level);
    order.push(id);
    for (const child of nodes.get(id)!.children) visit(child, level + 1);
  };
  for (const id of roots) visit(id, 0);
  for (const run of runs) visit(run.id, 0); // Runs that only reference each other stay visible.
  return { nodes, order, roots, depth };
}

export interface TreeRow { node: TopologyNode; depth: number; expandable: boolean; expanded: boolean }

/** Rows of the tree with the collapsed branches left out. A run with children starts expanded unless the user collapsed it. */
export function treeRows(topology: Topology, collapsed: ReadonlySet<string>): TreeRow[] {
  const rows: TreeRow[] = [];
  let hideBelow: number | null = null;
  // `order` is depth first with the depth of each run, so a collapsed run hides the rows that follow it and are deeper.
  for (const id of topology.order) {
    const depth = topology.depth.get(id) ?? 0;
    if (hideBelow !== null && depth > hideBelow) continue;
    hideBelow = null;
    const node = topology.nodes.get(id)!;
    const expandable = node.children.length > 0;
    const expanded = expandable && !collapsed.has(id);
    rows.push({ node, depth, expandable, expanded });
    if (expandable && !expanded) hideBelow = depth;
  }
  return rows;
}

export interface Relations {
  parent: TopologyNode | null;
  parentMissing: boolean;
  children: TopologyNode[];
  dependsOn: TopologyNode[];
  dependents: TopologyNode[];
  dependsOnMissing: string[];
}

export function relationsOf(topology: Topology, id: string): Relations | null {
  const node = topology.nodes.get(id);
  if (!node) return null;
  const pick = (ids: readonly string[]) => ids.map(item => topology.nodes.get(item)).filter((item): item is TopologyNode => item !== undefined);
  return {
    parent: node.parentId ? topology.nodes.get(node.parentId) ?? null : null,
    parentMissing: node.parentMissing,
    children: pick(node.children),
    dependsOn: pick(node.dependsOn),
    dependents: [...topology.nodes.values()].filter(other => other.dependsOn.includes(id)),
    dependsOnMissing: node.dependsOnMissing,
  };
}

export interface GraphNode { id: string; x: number; y: number; width: number; height: number }
export interface GraphEdge { from: string; to: string; kind: "delegation" | "dependency" }
export interface Graph { nodes: GraphNode[]; edges: GraphEdge[]; width: number; height: number }

export const graphMetrics = { width: 150, height: 44, gapX: 56, gapY: 18 } as const;

/**
 * Layered layout: one column per delegation depth, rows in tree order. Only recorded relations become edges: a parent or
 * dependency outside the loaded data is not drawn (the Relations tab lists it as unavailable).
 */
export function layoutGraph(topology: Topology): Graph {
  const { width, height, gapX, gapY } = graphMetrics;
  const rows = new Map<number, number>();
  const nodes: GraphNode[] = topology.order.map(id => {
    const column = topology.depth.get(id) ?? 0;
    const row = rows.get(column) ?? 0;
    rows.set(column, row + 1);
    return { id, x: column * (width + gapX), y: row * (height + gapY), width, height };
  });
  const edges: GraphEdge[] = [];
  for (const node of topology.nodes.values()) {
    if (node.parentId) edges.push({ from: node.parentId, to: node.id, kind: "delegation" });
    for (const dependency of node.dependsOn) edges.push({ from: dependency, to: node.id, kind: "dependency" });
  }
  const columns = Math.max(0, ...nodes.map(node => (topology.depth.get(node.id) ?? 0) + 1));
  const tallest = Math.max(0, ...rows.values());
  return { nodes, edges, width: columns * width + Math.max(0, columns - 1) * gapX, height: tallest * height + Math.max(0, tallest - 1) * gapY };
}

/** Geometry of one straight edge between the right side of the source and the left side of the target. */
export function edgeLine(from: GraphNode, to: GraphNode): { left: number; top: number; length: number; angle: number } {
  const x1 = from.x + from.width, y1 = from.y + from.height / 2, x2 = to.x, y2 = to.y + to.height / 2;
  const dx = x2 - x1, dy = y2 - y1;
  return { left: x1, top: y1, length: Math.hypot(dx, dy), angle: Math.atan2(dy, dx) };
}
