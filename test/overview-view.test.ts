import { describe, expect, it } from "vitest";
import { summarizeOverview } from "../client/overview-view";
import type { RunSummary } from "../shared/run-views";

const now = Date.parse("2026-12-09T12:00:00Z");
const day = 86_400_000;
const run = (id: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id, parentRunId: null, title: null, role: "developer", capability: "implement", status: "delivered", attention: false, stalled: false, outcome: null,
  delivery: null, current: null, local: null, attempts: 1, effective: null, projectKey: "p1", createdAt: now - day, updatedAt: now - day / 2, resumeAt: null, history: {}, ...over,
} as RunSummary);

describe("overview", () => {
  it("counts each run once, giving attention precedence and keeping waits apart", () => {
    const data = summarizeOverview([
      run("a", { status: "running", stalled: true }),
      run("b", { status: "running" }),
      run("c", { status: "waiting_quota" }),
      run("d", { status: "queued" }),
      run("e", { status: "failed" }),
      run("f", { status: "failed", updatedAt: now - 9 * day }),
      run("g", { status: "delivered", delivery: { state: "review", reason: null, sha: null, prUrl: null, iteration: null, fix: null, approval: null } }),
      run("h", { status: "delivered" }),
      run("i", { status: "cancelled" }),
    ], now);
    expect(data.counts).toEqual({ attention: 3, running: 1, waiting: 1, queued: 1, delivered: 1 });
    expect(data.attention.map(item => item.id)).toEqual(["e", "a", "g"]);
    expect(data.recent.map(item => item.id).sort()).toEqual(["f", "h", "i"]);
    const total = data.counts.attention + data.counts.running + data.counts.waiting + data.counts.queued + data.recent.length;
    expect(total).toBe(9);
  });

  it("summarizes projects with the busiest first", () => {
    const data = summarizeOverview([
      run("a", { projectKey: "p1" }), run("b", { projectKey: "p2", status: "running" }), run("c", { projectKey: "p2", status: "failed" }), run("d", { projectKey: null }),
    ], now);
    expect(data.projects.map(row => [row.key, row.total, row.open, row.attention])).toEqual([["p2", 2, 1, 1], ["p1", 1, 0, 0], [null, 1, 0, 0]]);
  });
});
