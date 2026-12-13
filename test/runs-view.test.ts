import { describe, expect, it } from "vitest";
import { resources } from "../client/resources";
import { defaultRunFilters, groupRuns, isRootCoordinator, visibleGroups } from "../client/runs-view";
import type { RunSummary } from "../shared/run-views";

const now = Date.parse("2026-12-09T12:00:00Z");
const day = 86_400_000;
const run = (id: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id, parentRunId: null, title: null, role: "developer", capability: "implement", status: "delivered", attention: false, stalled: false, outcome: null,
  delivery: null, current: null, local: null, attempts: 1, effective: null, projectKey: "p", createdAt: now - 2 * day, updatedAt: now - day, resumeAt: null, history: {}, ...over,
} as RunSummary);

describe("runs view", () => {
  const runs = [
    run("root", { status: "running", updatedAt: now - 1000 }),
    run("w1", { parentRunId: "root", status: "delivered" }),
    run("w2", { parentRunId: "root", status: "failed", updatedAt: now - 500 }),
    run("old", { updatedAt: now - 20 * day, title: "Fix login" }),
    run("orphan", { parentRunId: "missing", updatedAt: now - 3 * day }),
  ];

  it("groups delegated runs under their coordinator and keeps orphans as roots", () => {
    const groups = groupRuns(runs);
    expect(groups.map(group => group.root.id)).toEqual(["root", "orphan", "old"]);
    expect(groups[0]!.members.map(item => [item.run.id, item.depth])).toEqual([["root", 0], ["w2", 1], ["w1", 1]]);
    expect(groups[0]!.views.active).toBe(true);
    expect(groups[1]!.views.active).toBe(false);
  });

  it("separates active work from history and narrows history by period, status and search", () => {
    const groups = groupRuns(runs);
    expect(visibleGroups(groups, defaultRunFilters, now).map(g => g.root.id)).toEqual(["root"]);
    const history = { ...defaultRunFilters, view: "history" as const };
    expect(visibleGroups(groups, history, now).map(g => g.root.id)).toEqual(["root", "orphan", "old"]);
    expect(visibleGroups(groups, { ...history, period: "week" }, now).map(g => g.root.id)).toEqual(["root", "orphan"]);
    expect(visibleGroups(groups, { ...history, search: "LOGIN" }, now).map(g => g.root.id)).toEqual(["old"]);
    expect(visibleGroups(groups, { ...defaultRunFilters, status: "failed" }, now)[0]!.members).toHaveLength(3);
  });

  it("does not loop on a cyclic parent reference", () => {
    const groups = groupRuns([run("a", { parentRunId: "b" }), run("b", { parentRunId: "a" })]);
    expect(groups).toHaveLength(1);
    expect(groups[0]!.members).toHaveLength(2);
  });

  it("identifies only a root that coordinates as the root coordinator, whatever its state", () => {
    expect(isRootCoordinator(run("active", { capability: "coordinate", status: "running" }))).toBe(true);
    expect(isRootCoordinator(run("finished", { capability: "coordinate", status: "delivered" }))).toBe(true);
    expect(isRootCoordinator(run("plain", { capability: "implement" }))).toBe(false);
    expect(isRootCoordinator({ ...run("alone", { capability: "implement" }), childRunIds: [] })).toBe(false);
    expect(isRootCoordinator({ ...run("adopted", { capability: "implement" }), childRunIds: ["child"] })).toBe(true);
    expect(isRootCoordinator({ ...run("child", { parentRunId: "root", capability: "coordinate" }), childRunIds: ["x"] })).toBe(false);
    expect(resources.en.runList.rootCoordinator).toBe("This run is the root coordinator.");
    expect(resources.es.runList.rootCoordinator).toBe("Esta ejecución es la coordinadora raíz.");
    expect(resources.en.runList.noParent).toBe("This run has no coordinator.");
    expect(resources.es.runList.noParent).toBe("Esta ejecución no tiene coordinadora.");
  });
});
