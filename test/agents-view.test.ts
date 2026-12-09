import { describe, expect, it } from "vitest";
import { treeRows } from "../client/agent-topology";
import {
  coordinationOf, displayName, focusTopology, isExpanded, projectViews, recentWindowMs, summaryLimit, summaryTopology, visibleCoordinations,
} from "../client/agents-view";
import type { ActivityData } from "../shared/activity";
import type { RunSummary } from "../shared/run-views";

const now = 1_000_000_000_000;
const day = 24 * 60 * 60 * 1000;
const run = (id: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id, parentRunId: null, title: id, role: "developer", capability: "implement", status: "delivered", attention: false, stalled: false,
  outcome: null, delivery: null, current: { provider: "alpha", model: "alpha-model", agentId: `agent-${id}` }, local: null, attempts: 1, effective: null,
  projectKey: "/repo/a", createdAt: now - 30 * day, updatedAt: now - 30 * day, resumeAt: null, history: {}, ...over,
});
const act = (runs: Array<{ id: string; dependsOn: string[] }>): ActivityData => ({
  generatedAt: 1, totalRuns: runs.length, truncated: false, providers: [],
  runs: runs.map(item => ({ parentRunId: null, childRunIds: [], role: "developer", status: "delivered", attention: false, stalled: false,
    deliveryState: null, outcome: null, attempts: 1, provider: null, lastEvent: null, history: {}, createdAt: 1, updatedAt: 2, ...item })),
});

/** 120 historical coordinations of three tasks in two projects, plus one live coordination. */
function large(): RunSummary[] {
  const runs: RunSummary[] = [];
  for (let index = 0; index < 120; index++) {
    const project = index % 2 ? "/repo/a" : "/repo/b";
    const at = now - (index + 1) * day;
    runs.push(run(`root-${index}`, { role: "orchestrator", projectKey: project, updatedAt: at }));
    for (const child of ["plan", "build", "review"]) runs.push(run(`${child}-${index}`, { parentRunId: `root-${index}`, projectKey: project, updatedAt: at }));
  }
  runs.push(run("live", { role: "orchestrator", status: "running", updatedAt: now }));
  runs.push(run("live-task", { parentRunId: "live", status: "waiting_quota", updatedAt: now }));
  return runs;
}

describe("Agents v1.1 view", () => {
  it("keeps an earlier unresolved failure in the default Active filter", () => {
    const views = projectViews([run("old", { status: "failed", attention: true, updatedAt: now - 8 * day })], undefined, now);
    expect(views[0]!.coordinations[0]!).toMatchObject({ attention: false, past: true });
    expect(visibleCoordinations(views[0]!, "active", "", now)).toHaveLength(1);
  });

  it("groups runs by project and coordination, most recent first, keeping every run once", () => {
    const views = projectViews(large(), undefined);
    expect(views.map(view => view.key)).toEqual(["/repo/a", "/repo/b"]);
    expect(views[0].coordinations[0].root.id).toBe("live");
    expect(views.reduce((sum, view) => sum + view.coordinations.reduce((n, item) => n + item.ids.length, 0), 0)).toBe(482);
    expect(views[0].coordinations.find(item => item.root.id === "root-1")?.ids).toEqual(["root-1", "plan-1", "build-1", "review-1"]);
  });

  it("filters by Active, Recent and All, and searches any run of a coordination", () => {
    const [a] = projectViews(large(), undefined);
    expect(visibleCoordinations(a, "active", "", now).map(item => item.root.id)).toEqual(["live"]);
    const recent = visibleCoordinations(a, "recent", "", now);
    expect(recent.every(item => item.updatedAt >= now - recentWindowMs)).toBe(true);
    expect(recent.length).toBeLessThan(a.coordinations.length);
    expect(visibleCoordinations(a, "all", "", now)).toHaveLength(a.coordinations.length);
    expect(visibleCoordinations(a, "all", "BUILD-77", now).map(item => item.root.id)).toEqual(["root-77"]);
    expect(visibleCoordinations(a, "active", "build-77", now)).toEqual([]);
  });

  it("keeps history collapsed by default and opens live work; a toggle wins", () => {
    const [a] = projectViews(large(), undefined);
    const none = new Map<string, boolean>();
    expect(isExpanded(a.topology, "root-1", none)).toBe(false);
    expect(isExpanded(a.topology, "live", none)).toBe(true);
    expect(isExpanded(a.topology, "root-1", new Map([["root-1", true]]))).toBe(true);
    // A collapsed live branch stays collapsed after its work ends and the default turns to collapsed.
    expect(isExpanded(a.topology, "live", new Map([["live", false]]))).toBe(false);
    expect(isExpanded(a.topology, "root-1", new Map([["root-1", false]]))).toBe(false);
    const rows = treeRows(a.topology, id => isExpanded(a.topology, id, none));
    expect(rows.filter(row => row.root === "root-1").map(row => row.node.id)).toEqual(["root-1"]);
    expect(rows.filter(row => row.root === "live").map(row => row.node.id)).toEqual(["live", "live-task"]);
  });

  it("names a run by its recorded title, else by role and a short id, never by invented text", () => {
    expect(displayName({ title: "Ship it", id: "run-1", role: "developer" })).toBe("Ship it");
    expect(displayName({ title: null, id: "run-0123456789", role: "reviewer" })).toBe("reviewer · 01234567");
    expect(displayName({ title: "  ", id: "abc", role: "qa" })).toBe("qa · abc");
  });

  it("centres the graph on one coordination and summarises the project without hundreds of nodes", () => {
    const runs = large();
    const views = projectViews(runs, undefined);
    const found = coordinationOf(views, "build-7");
    expect(found?.coordination.root.id).toBe("root-7");
    expect([...focusTopology(runs, found!.coordination, undefined).nodes.keys()].sort()).toEqual(["build-7", "plan-7", "review-7", "root-7"]);
    const summary = summaryTopology(runs, views[0].coordinations, undefined);
    expect(summary.nodes.size).toBe(summaryLimit);
    expect([...summary.nodes.values()].every(node => node.parentId === null)).toBe(true);
  });

  it("draws only recorded dependencies between coordinations in the summary", () => {
    const runs = [run("r1", { updatedAt: now }), run("r2", { updatedAt: now - 1 }), run("t2", { parentRunId: "r2" })];
    const views = projectViews(runs, act([{ id: "r2", dependsOn: ["r1"] }, { id: "t2", dependsOn: ["r1"] }]));
    const summary = summaryTopology(runs, views[0].coordinations, act([{ id: "r2", dependsOn: ["r1"] }]));
    expect(summary.nodes.get("r2")?.dependsOn).toEqual(["r1"]);
    expect(summary.nodes.has("t2")).toBe(false);
  });
});
