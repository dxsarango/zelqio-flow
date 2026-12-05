import { describe, expect, it } from "vitest";
import { buildTopology, edgeLine, layoutGraph, relationsOf, treeRows } from "../client/agent-topology";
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

describe("agent topology", () => {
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
      { from: "root", to: "a", kind: "delegation" }, { from: "a", to: "c", kind: "delegation" }, { from: "a", to: "b", kind: "dependency" },
    ]));
    expect(graph.edges.some(edge => edge.from === "gone" || edge.to === "gone")).toBe(false);
    expect(graph.edges).toHaveLength(4);
    const byId = new Map(graph.nodes.map(node => [node.id, node]));
    expect(byId.get("a")!.x).toBeGreaterThan(byId.get("root")!.x);
    expect(byId.get("c")!.x).toBeGreaterThan(byId.get("a")!.x);
    expect(graph.width).toBeGreaterThan(0);
    const line = edgeLine(byId.get("root")!, byId.get("a")!);
    expect(line.length).toBeGreaterThan(0);
  });

  it("is empty without runs", () => {
    const graph = layoutGraph(buildTopology([], undefined));
    expect(graph).toEqual({ nodes: [], edges: [], width: 0, height: 0 });
  });
});
