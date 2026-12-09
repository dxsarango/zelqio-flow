import { describe, expect, it } from "vitest";
import type { RunSummary } from "../shared/run-views";
import { distribution, mergeRuns, needsMoreRuns, periodStart, summarizeUtilization, topShares } from "../client/utilization";

const now = Date.parse("2026-12-08T12:00:00Z");
const day = 86_400_000;

function run(id: string, overrides: Partial<RunSummary> = {}): RunSummary {
  return {
    id, parentRunId: null, title: null, role: "developer", capability: "implement", status: "delivered", attention: false, stalled: false,
    outcome: null, delivery: null, current: { provider: "alpha", model: "a-1", agentId: `agent-${id}` }, local: null, attempts: 1,
    effective: null, projectKey: null, createdAt: now - day / 2, updatedAt: now - day / 4, resumeAt: null, history: {},
    ...overrides,
  } as RunSummary;
}

describe("utilization", () => {
  it("counts only runs created in the period and keeps explicit denominators", () => {
    const runs = [
      run("r1", { attempts: 3, history: { reassigned: 2, resumed: 1, exhausted: 1 } }),
      run("r2", { parentRunId: "r1", current: { provider: "beta", model: "b-1", agentId: "x" }, role: "reviewer" }),
      run("r3", { parentRunId: "r1", current: null, status: "queued" }),
      run("old", { createdAt: now - 3 * day, updatedAt: now - 2 * day }),
    ];
    const funding = (provider: string) => provider === "alpha" ? "subscription" as const : null;
    const day1 = summarizeUtilization(runs, "day", now, funding);
    expect(day1).toMatchObject({ runs: 3, coordinations: 1, delegated: 2, attempts: 5, retried: 1, reassignments: 2, reassignedRuns: 1, recoveries: 1, exhaustions: 1, assigned: 2 });
    expect(day1.provider).toEqual([{ key: "alpha", count: 1 }, { key: "beta", count: 1 }]);
    expect(day1.funding).toEqual([{ key: "subscription", count: 1 }, { key: null, count: 1 }]);
    expect(day1.role).toEqual([{ key: "developer", count: 2 }, { key: "reviewer", count: 1 }]);
    expect(summarizeUtilization(runs, "week", now, funding).runs).toBe(4);
  });

  it("stops paging once the loaded runs end before the period", () => {
    const recent = [run("a", { updatedAt: now - day / 2 })];
    expect(needsMoreRuns(recent, true, 1, "day", now)).toBe(true);
    expect(needsMoreRuns([run("b", { updatedAt: periodStart("day", now) - 1 })], true, 1, "day", now)).toBe(false);
    expect(needsMoreRuns(recent, false, 1, "day", now)).toBe(false);
    expect(needsMoreRuns(recent, true, 20, "day", now)).toBe(false);
  });

  it("counts a run that moved above the cursor once, in its latest state", () => {
    const moved = run("m", { updatedAt: now - day, status: "running" });
    const merged = mergeRuns([run("a"), moved], [{ ...moved, updatedAt: now, status: "delivered" }, run("new")]);
    expect(merged.map(item => item.id).sort()).toEqual(["a", "m", "new"]);
    expect(merged.find(item => item.id === "m")?.status).toBe("delivered");
  });

  it("orders shares and folds the tail into other", () => {
    const shares = distribution(["a", "b", "b", "c", "d", null], key => key);
    expect(shares[0]).toEqual({ key: "b", count: 2 });
    expect(shares.at(-1)).toEqual({ key: null, count: 1 });
    expect(topShares(shares, 3)).toEqual([{ key: "b", count: 2 }, { key: "a", count: 1 }, { key: "__other__", count: 3 }]);
  });
});
