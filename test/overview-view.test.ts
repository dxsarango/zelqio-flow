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
    expect(data.counts).toEqual({ attention: 3, running: 1, waiting: 1, queued: 1, delivered: 2, past: 1 });
    expect(data.attention.map(item => item.id)).toEqual(["e", "a", "g"]);
    expect(data.past.map(item => item.id)).toEqual(["f"]);
    expect(data.recent.map(item => item.id).sort()).toEqual(["h", "i"]);
    const total = data.counts.attention + data.counts.running + data.counts.waiting + data.counts.queued + data.past.length + data.recent.length;
    expect(total).toBe(9);
  });

  it("counts a delivery with a follow-up flag as delivered in the header and in its project", () => {
    const review = { state: "manual", reason: "Manual delivery from the main checkout", sha: null, prUrl: null, iteration: null, fix: null, approval: null } as const;
    const data = summarizeOverview([run("a", { status: "delivered", attention: true, delivery: review })], now);
    expect(data.counts.delivered).toBe(1);
    expect(data.projects[0]!.delivered).toBe(1);
  });

  it("keeps an old failure visible as an earlier result instead of hiding or resolving it", () => {
    const data = summarizeOverview([run("old", { status: "failed", attention: true, updatedAt: now - 10 * day }), run("new", { status: "failed", attention: true })], now);
    expect(data.attention.map(item => item.id)).toEqual(["new"]);
    expect(data.past.map(item => item.id)).toEqual(["old"]);
    expect(data.counts.delivered).toBe(0);
    expect(data.projects[0]!.attention).toBe(1);
  });

  it("summarizes projects with the busiest first", () => {
    const data = summarizeOverview([
      run("a", { projectKey: "p1" }), run("b", { projectKey: "p2", status: "running" }), run("c", { projectKey: "p2", status: "failed" }), run("d", { projectKey: null }),
    ], now);
    expect(data.projects.map(row => [row.key, row.total, row.open, row.attention])).toEqual([["p2", 2, 1, 1], ["p1", 1, 0, 0], [null, 1, 0, 0]]);
  });
});
