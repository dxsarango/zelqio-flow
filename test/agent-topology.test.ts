import { describe, expect, it } from "vitest";
import { buildTopology, fitNodeWidth, graphMetrics, layoutFor, layoutGraph, pathSegments, relationsOf, statusTone, treeRows, type Graph } from "../client/agent-topology";
import type { ActivityData } from "../shared/activity";
import type { RunSummary } from "../shared/run-views";

const run = (id: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id, parentRunId: null, title: id, role: "developer", capability: "implement", status: "running", attention: false, stalled: false,
  outcome: null, delivery: null, current: { provider: "a", model: "m", agentId: `agent-${id}` }, local: null, attempts: 1, effective: null,
  projectKey: null, createdAt: 1, updatedAt: 2, resumeAt: null, history: {}, ...over,
});
const act = (runs: Array<Partial<ActivityData["runs"][number]> & { id: string }>): ActivityData => ({
  generatedAt: 1, totalRuns: runs.length, truncated: false, providers: [],
  runs: runs.map(item => ({ parentRunId: null, childRunIds: [], dependsOn: [], role: "developer", status: "running", attention: false, stalled: false,
    deliveryState: null, outcome: null, attempts: 1, provider: null, lastEvent: null, history: {}, createdAt: 1, updatedAt: 2, ...item })),
});

/** No segment of any route may cross the inside of a node that is not its endpoint. */
function expectClear(graph: Graph) {
  for (const edge of graph.edges) {
    for (const segment of pathSegments(edge.path, 2)) {
      for (const node of graph.nodes) {
        const overlap = segment.left < node.x + node.width && segment.left + segment.width > node.x && segment.top < node.y + node.height && segment.top + segment.height > node.y;
        const endpoint = (node.id === edge.from && segment.left >= node.x + node.width - 1) || node.id === edge.to && segment.left + segment.width <= node.x + 1;
        if (overlap && !endpoint) throw new Error(`${edge.from}->${edge.to} crosses ${node.id}`);
      }
    }
  }
}

describe("agent topology", () => {
  it("keeps an old finished failure as an earlier result without presenting it as pending", () => {
    const now = 20 * 86_400_000;
    const old = run("old", { status: "failed", attention: true, updatedAt: now - 10 * 86_400_000 });
    const recent = run("recent", { status: "failed", attention: true, updatedAt: now - 1000 });
    const topology = buildTopology([old, recent], undefined, now);
    expect([topology.nodes.get("old")!.attention, topology.nodes.get("old")!.past]).toEqual([false, true]);
    expect([topology.nodes.get("recent")!.attention, topology.nodes.get("recent")!.past]).toEqual([true, false]);
    expect(buildTopology([old], undefined).nodes.get("old")!.attention).toBe(true);
  });

  const runs = [run("root"), run("a", { parentRunId: "root" }), run("b", { parentRunId: "root", history: { reassigned: 2 }, attempts: 3 }), run("c", { parentRunId: "a" })];
  const activity = act([{ id: "root" }, { id: "a" }, { id: "b", dependsOn: ["a"], stalled: true }, { id: "c", dependsOn: ["gone"] }]);

  it("builds the logical tree and keeps reassignments out of the agent count", () => {
    const topology = buildTopology(runs, activity);
    expect(topology.roots).toEqual(["root"]);
    expect(topology.order).toEqual(["root", "a", "c", "b"]);
    expect(topology.nodes.get("b")).toMatchObject({ reassignments: 2, attempts: 3, stalled: true, observed: true, dependsOn: ["a"] });
    expect(topology.nodes.get("c")).toMatchObject({ dependsOn: [], dependsOnMissing: ["gone"] });
  });

  it("marks a parent outside the data as unavailable and treats the run as a root", () => {
    const topology = buildTopology([run("orphan", { parentRunId: "far" })], undefined);
    expect(topology.nodes.get("orphan")).toMatchObject({ parentId: null, parentMissing: true, observed: false });
    expect(topology.roots).toEqual(["orphan"]);
  });

  it("hides collapsed branches and survives a cycle of parents", () => {
    const topology = buildTopology(runs, activity);
    expect(treeRows(topology, new Set()).map(row => [row.node.id, row.depth])).toEqual([["root", 0], ["a", 1], ["c", 2], ["b", 1]]);
    expect(treeRows(topology, new Set(["a"])).map(row => row.node.id)).toEqual(["root", "a", "b"]);
    expect(treeRows(topology, new Set(["root"])).map(row => [row.node.id, row.expanded])).toEqual([["root", false]]);
    const loop = buildTopology([run("x", { parentRunId: "y" }), run("y", { parentRunId: "x" })], undefined);
    expect(treeRows(loop, new Set()).map(row => row.node.id).sort()).toEqual(["x", "y"]);
  });

  it("lists parent, children, dependencies and dependents without inventing any", () => {
    const topology = buildTopology(runs, activity);
    const relations = relationsOf(topology, "a")!;
    expect(relations.parent?.id).toBe("root");
    expect(relations.children.map(node => node.id)).toEqual(["c"]);
    expect(relations.dependents.map(node => node.id)).toEqual(["b"]);
    expect(relationsOf(topology, "c")!.dependsOnMissing).toEqual(["gone"]);
    expect(relationsOf(topology, "nope")).toBeNull();
  });

  it("draws only recorded relations and separates delegation from dependency edges", () => {
    const graph = layoutGraph(buildTopology(runs, activity));
    expect(graph.edges).toEqual(expect.arrayContaining([
      expect.objectContaining({ from: "root", to: "a", kind: "delegation" }), expect.objectContaining({ from: "a", to: "c", kind: "delegation" }), expect.objectContaining({ from: "a", to: "b", kind: "dependency" }),
    ]));
    expect(graph.edges.some(edge => edge.from === "gone" || edge.to === "gone")).toBe(false);
    expect(graph.edges).toHaveLength(4);
    const byId = new Map(graph.nodes.map(node => [node.id, node]));
    expect(byId.get("a")!.x).toBeGreaterThan(byId.get("root")!.x);
    expect(byId.get("c")!.x).toBeGreaterThan(byId.get("a")!.x);
    expect(graph.width).toBeGreaterThan(0);
  });

  it("places a run after everything it depends on and routes edges around nodes", () => {
    const graph = layoutGraph(buildTopology(runs, activity));
    const byId = new Map(graph.nodes.map(node => [node.id, node]));
    // b is delegated by root and waits for a: it moves right of a.
    expect(byId.get("b")!.rank).toBeGreaterThan(byId.get("a")!.rank);
    expectClear(graph);
  });

  it("keeps long and crossing relations clear of every node", () => {
    const many = [run("r"), run("a", { parentRunId: "r" }), run("b", { parentRunId: "r" }), run("c", { parentRunId: "r" }), run("d", { parentRunId: "a" }), run("e", { parentRunId: "d" }), run("f", { parentRunId: "e" })];
    const links = act([{ id: "r" }, { id: "a" }, { id: "b" }, { id: "c", dependsOn: ["b"] }, { id: "d", dependsOn: ["b"] }, { id: "e", dependsOn: ["c"] }, { id: "f", dependsOn: ["a", "b", "c"] }]);
    const graph = layoutGraph(buildTopology(many, links));
    expect(graph.edges.every(edge => edge.path.length >= 2)).toBe(true);
    expectClear(graph);
  });

  it("survives a dependency cycle without drawing the edge that cannot go left to right", () => {
    const graph = layoutGraph(buildTopology([run("x"), run("y")], act([{ id: "x", dependsOn: ["y"] }, { id: "y", dependsOn: ["x"] }])));
    expect(graph.nodes).toHaveLength(2);
    expect(graph.edges.some(edge => edge.path.length === 0)).toBe(true);
  });

  it("fits node width to the available space within readable bounds", () => {
    expect(fitNodeWidth(3, 1200)).toBe(260);
    expect(fitNodeWidth(3, 500)).toBe(148);
    expect(fitNodeWidth(0, 500)).toBe(graphMetrics.width);
    expect(layoutGraph(buildTopology(runs, activity), { nodeWidth: 220 }).nodes.every(node => node.width === 220)).toBe(true);
  });

  it("maps states to tones and the container width to a layout", () => {
    expect(["running", "waiting_quota", "delivered", "failed", "queued", "cancelled"].map(status => statusTone(status as never))).toEqual(["active", "waiting", "success", "danger", "neutral", "neutral"]);
    expect([1200, 800, 400].map(layoutFor)).toEqual(["wide", "intermediate", "narrow"]);
  });

  it("turns a route into axis-aligned segments", () => {
    expect(pathSegments([{ x: 0, y: 10 }, { x: 20, y: 10 }, { x: 20, y: 40 }], 2)).toEqual([
      { left: 0, top: 9, width: 20, height: 2, horizontal: true }, { left: 19, top: 10, width: 2, height: 30, horizontal: false },
    ]);
  });

  it("is empty without runs", () => {
    const graph = layoutGraph(buildTopology([], undefined));
    expect(graph).toEqual({ nodes: [], edges: [], width: 0, height: 0 });
  });

  it("lays out runs without any recorded relation as a grid that fits the width", () => {
    const topology = buildTopology(["a", "b", "c", "d", "e"].map(id => run(id)), undefined);
    const graph = layoutGraph(topology, { nodeWidth: 200, available: 700 });
    expect(graph.edges).toEqual([]);
    expect(new Set(graph.nodes.map(node => node.row)).size).toBe(3); // two 200 px nodes per 700 px row
    expect(graph.width).toBeLessThanOrEqual(700);
    expect(layoutGraph(topology).nodes.every(node => node.x === 0)).toBe(true);
  });
});
