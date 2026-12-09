import type { ActivityData } from "../shared/activity";
import type { RunSummary } from "../shared/run-views";
import { attentionClass } from "./run-attention";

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
  /** A finished run flagged long ago with no recorded resolution: kept visible, but not a pending intervention. */
  past: boolean;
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

export function buildTopology(runs: readonly RunSummary[], activity: ActivityData | undefined, now?: number): Topology {
  const known = new Set(runs.map(run => run.id));
  const seen = new Map((activity?.runs ?? []).map(run => [run.id, run]));
  const nodes = new Map<string, TopologyNode>();
  for (const run of runs) {
    const observed = seen.get(run.id);
    const parentId = run.parentRunId && run.parentRunId !== run.id ? run.parentRunId : null;
    const past = now !== undefined && attentionClass(run, now) === "past";
    const dependsOn = (observed?.dependsOn ?? []).filter(id => id !== run.id);
    nodes.set(run.id, {
      id: run.id, title: run.title, role: run.role, status: run.status, parentId: parentId && known.has(parentId) ? parentId : null,
      parentMissing: parentId !== null && !known.has(parentId), children: [],
      dependsOn: dependsOn.filter(id => known.has(id)), dependsOnMissing: dependsOn.filter(id => !known.has(id)),
      attempts: run.attempts, reassignments: run.history.reassigned ?? 0,
      provider: run.current?.provider ?? null, model: run.current?.model ?? null, agentId: run.current?.agentId ?? null,
      attention: !past && (observed?.attention ?? run.attention), past, stalled: observed?.stalled ?? run.stalled,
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

export interface TreeRow { node: TopologyNode; depth: number; expandable: boolean; expanded: boolean; /** Root of the row's coordination. */ root: string }

/**
 * Rows of the tree with the collapsed branches left out. With a set, a run with children starts expanded unless the user collapsed
 * it; a predicate decides each branch instead.
 */
export function treeRows(topology: Topology, collapsed: ReadonlySet<string> | ((id: string) => boolean)): TreeRow[] {
  const open = typeof collapsed === "function" ? collapsed : (id: string) => !collapsed.has(id);
  let root = "";
  const rows: TreeRow[] = [];
  let hideBelow: number | null = null;
  // `order` is depth first with the depth of each run, so a collapsed run hides the rows that follow it and are deeper.
  for (const id of topology.order) {
    const depth = topology.depth.get(id) ?? 0;
    if (hideBelow !== null && depth > hideBelow) continue;
    hideBelow = null;
    const node = topology.nodes.get(id)!;
    if (depth === 0) root = id;
    const expandable = node.children.length > 0;
    const expanded = expandable && open(id);
    rows.push({ node, depth, expandable, expanded, root });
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

export interface GraphNode { id: string; x: number; y: number; width: number; height: number; rank: number; row: number }
export interface Point { x: number; y: number }
export interface GraphEdge { from: string; to: string; kind: "delegation" | "dependency"; /** Orthogonal route; empty when the relation cannot be drawn left to right. */ path: Point[] }
export interface Graph { nodes: GraphNode[]; edges: GraphEdge[]; width: number; height: number }

export interface GraphMetrics { width: number; height: number; gapX: number; gapY: number }
export const graphMetrics: GraphMetrics = { width: 190, height: 56, gapX: 56, gapY: 30 };
const nodeWidth = { min: 148, max: 260 } as const;

/** Width of a node so that the columns fill the available width, within readable bounds. */
export function fitNodeWidth(columns: number, available: number, metrics: GraphMetrics = graphMetrics): number {
  if (columns <= 0 || !(available > 0)) return metrics.width;
  return Math.max(nodeWidth.min, Math.min(nodeWidth.max, Math.floor((available - (columns - 1) * metrics.gapX) / columns)));
}

/** Number of columns the layout needs (the longest chain of recorded relations). */
export function graphColumns(topology: Topology): number {
  const rank = ranks(topology);
  return Math.max(0, ...rank.values()) + (topology.order.length ? 1 : 0);
}

function edgesOf(topology: Topology): Array<Pick<GraphEdge, "from" | "to" | "kind">> {
  const edges: Array<Pick<GraphEdge, "from" | "to" | "kind">> = [];
  for (const id of topology.order) {
    const node = topology.nodes.get(id)!;
    if (node.parentId) edges.push({ from: node.parentId, to: node.id, kind: "delegation" });
    for (const dependency of node.dependsOn) edges.push({ from: dependency, to: node.id, kind: "dependency" });
  }
  return edges;
}

/** Longest path from the sources over delegation and dependency edges, so every recorded relation points to the right. Bounded for cycles. */
function ranks(topology: Topology): Map<string, number> {
  const rank = new Map(topology.order.map(id => [id, 0]));
  const edges = edgesOf(topology);
  const limit = topology.order.length;
  for (let pass = 0; pass < limit; pass++) {
    let changed = false;
    for (const edge of edges) {
      const next = (rank.get(edge.from) ?? 0) + 1;
      if (next < limit && next > (rank.get(edge.to) ?? 0)) { rank.set(edge.to, next); changed = true; }
    }
    if (!changed) break;
  }
  return rank;
}

/**
 * Layered layout. A run sits one column after everything it depends on or is delegated from, and rows are ordered by the mean row
 * of their predecessors to limit crossings. Every column shares one row grid, so an edge that skips columns runs in the empty gap
 * between two rows and never over a node. Only recorded relations become edges; a parent or dependency outside the loaded data is
 * not drawn (the Relations tab lists it as unavailable).
 */
export function layoutGraph(topology: Topology, options: { nodeWidth?: number; available?: number } = {}): Graph {
  const metrics = { ...graphMetrics, width: options.nodeWidth ?? graphMetrics.width };
  const { width, height, gapX, gapY } = metrics;
  const rank = ranks(topology);
  const edges = edgesOf(topology);
  // Without any recorded relation there is nothing to read left to right: the nodes fill the width as a grid.
  if (!edges.length && options.available && topology.order.length > 1) {
    const perRow = Math.max(1, Math.floor((options.available + gapX) / (width + gapX)));
    const nodes = topology.order.map((id, index) => ({
      id, rank: index % perRow, row: Math.floor(index / perRow), width, height,
      x: (index % perRow) * (width + gapX), y: gapY + Math.floor(index / perRow) * (height + gapY),
    }));
    const columns = Math.min(perRow, nodes.length), rows = Math.ceil(nodes.length / perRow);
    return { nodes, edges: [], width: columns * width + (columns - 1) * gapX, height: gapY * 2 + rows * height + (rows - 1) * gapY };
  }
  const columns = new Map<number, string[]>();
  for (const id of topology.order) {
    const column = columns.get(rank.get(id) ?? 0) ?? [];
    column.push(id);
    columns.set(rank.get(id) ?? 0, column);
  }
  const position = new Map(topology.order.map((id, index) => [id, index]));
  const row = new Map<string, number>();
  const count = Math.max(0, ...columns.keys()) + 1;
  for (let column = 0; column < count; column++) {
    const ids = columns.get(column) ?? [];
    const key = (id: string) => {
      const before = edges.filter(edge => edge.to === id && row.has(edge.from)).map(edge => row.get(edge.from)!);
      return before.length ? before.reduce((sum, value) => sum + value, 0) / before.length : Number.NaN;
    };
    const keyed = ids.map(id => ({ id, key: key(id) }));
    keyed.sort((a, b) => (Number.isNaN(a.key) || Number.isNaN(b.key) ? (position.get(a.id)! - position.get(b.id)!) : (a.key - b.key) || (position.get(a.id)! - position.get(b.id)!)));
    keyed.forEach((item, index) => row.set(item.id, index));
  }
  const pitch = height + gapY;
  const padding = gapY;
  const nodes: GraphNode[] = topology.order.map(id => ({
    id, rank: rank.get(id) ?? 0, row: row.get(id) ?? 0, width, height,
    x: (rank.get(id) ?? 0) * (width + gapX), y: padding + (row.get(id) ?? 0) * pitch,
  }));
  const byId = new Map(nodes.map(node => [node.id, node]));
  const lanes = new Map<string, number>();
  const lane = (key: string, spread: number, limit: number) => {
    const index = lanes.get(key) ?? 0;
    lanes.set(key, index + 1);
    return Math.max(-limit, Math.min(limit, (index % 2 ? 1 : -1) * Math.ceil(index / 2) * spread));
  };
  const routed: GraphEdge[] = edges.map(edge => {
    const from = byId.get(edge.from), to = byId.get(edge.to);
    if (!from || !to || to.rank <= from.rank) return { ...edge, path: [] };
    const start = { x: from.x + from.width, y: from.y + height / 2 }, end = { x: to.x, y: to.y + height / 2 };
    const channel = gapX / 2 - 8;
    if (to.rank === from.rank + 1) {
      if (start.y === end.y) return { ...edge, path: [start, end] };
      const x = start.x + gapX / 2 + lane(`channel:${from.rank}`, 6, channel);
      return { ...edge, path: [start, { x, y: start.y }, { x, y: end.y }, end] };
    }
    // The route leaves in the channel after the source column, travels along a gap between rows and enters from the channel before the target.
    const below = to.row >= from.row;
    const gapRow = below ? from.row : from.row - 1;
    const gapLine = padding + gapRow * pitch + height + gapY / 2 + lane(`gap:${gapRow}`, 5, gapY / 2 - 4);
    const out = start.x + gapX / 2 + lane(`out:${from.rank}`, 6, channel);
    const into = end.x - gapX / 2 + lane(`in:${to.rank}`, 6, channel);
    return { ...edge, path: [start, { x: out, y: start.y }, { x: out, y: gapLine }, { x: into, y: gapLine }, { x: into, y: end.y }, end] };
  });
  const tallest = Math.max(0, ...nodes.map(node => node.row + 1));
  return {
    nodes, edges: routed,
    width: nodes.length ? count * width + (count - 1) * gapX : 0,
    height: nodes.length ? padding * 2 + tallest * height + (tallest - 1) * gapY - 0 : 0,
  };
}

/** Axis-aligned rectangles for a route, so it can be drawn with plain views. */
export function pathSegments(path: readonly Point[], thickness: number): Array<{ left: number; top: number; width: number; height: number; horizontal: boolean }> {
  const out: Array<{ left: number; top: number; width: number; height: number; horizontal: boolean }> = [];
  for (let index = 1; index < path.length; index++) {
    const a = path[index - 1]!, b = path[index]!;
    if (a.y === b.y) out.push({ left: Math.min(a.x, b.x), top: a.y - thickness / 2, width: Math.abs(b.x - a.x), height: thickness, horizontal: true });
    else out.push({ left: a.x - thickness / 2, top: Math.min(a.y, b.y), width: thickness, height: Math.abs(b.y - a.y), horizontal: false });
  }
  return out.filter(segment => segment.width > 0 && segment.height > 0);
}

export type Tone = "active" | "waiting" | "success" | "danger" | "neutral";

/** Semantic tone of a run state. The state is always also written as text; the tone only reinforces it. */
export function statusTone(status: RunSummary["status"]): Tone {
  switch (status) {
    case "running": return "active";
    case "waiting_quota": return "waiting";
    case "delivered": return "success";
    case "failed": return "danger";
    default: return "neutral";
  }
}

export type Layout = "wide" | "intermediate" | "narrow";

/** Where the inspector goes: beside the list, beside it on demand, or as a detail that replaces the list. */
export function layoutFor(width: number): Layout {
  if (width >= 960) return "wide";
  if (width >= 640) return "intermediate";
  return "narrow";
}
