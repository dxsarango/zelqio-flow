import { describe, expect, it } from "vitest";
import { projectViews, visibleCoordinations } from "../client/agents-view";
import { classifyRun, countRuns, runViews } from "../client/run-attention";
import { defaultRunFilters, groupRuns, visibleGroups } from "../client/runs-view";
import { summarizeOverview } from "../client/overview-view";
import type { RunSummary } from "../shared/run-views";

const now = Date.parse("2026-12-09T12:00:00Z");
const day = 86_400_000;
const run = (id: string, over: Partial<RunSummary> = {}): RunSummary => ({
  id, parentRunId: null, title: null, role: "developer", capability: "implement", status: "delivered", attention: false, stalled: false, outcome: null,
  delivery: null, current: null, local: null, attempts: 1, effective: null, projectKey: "p1", createdAt: now - day, updatedAt: now - day / 2, resumeAt: null, history: {}, ...over,
} as RunSummary);

const delivery = (state: string): NonNullable<RunSummary["delivery"]> => ({
  state, reason: null, sha: null, prUrl: null, iteration: null, fix: null, approval: null,
});

describe("run activity", () => {
  it.each(["running", "queued", "waiting_quota"] as const)("keeps %s active when attention is also needed", status => {
    expect(classifyRun(run("waiting", { status, attention: true }))).toEqual({ active: true, attention: true, history: false });
  });

  it.each(["blocked", "review", "manual", "remote_denied"])("keeps %s delivery in Attention after the run ends", state => {
    expect(classifyRun(run("retained", { status: "cancelled", delivery: delivery(state) }))).toEqual({ active: false, attention: true, history: false });
  });

  it("treats a published pull request awaiting the owner's merge as finished, not as an incident", () => {
    const published = { ...delivery("review"), reason: "merge_not_authorized", prUrl: "https://github.com/o/r/pull/1" };
    expect(classifyRun(run("pr", { delivery: published }))).toEqual({ active: false, attention: false, history: true });
    for (const other of [
      { delivery: { ...published, reason: "human_approval_required" } },
      { delivery: { ...published, prUrl: null } },
      { delivery: published, status: "failed" },
      { delivery: published, outcome: { state: "needs_review", notes: [] } },
    ] satisfies Partial<RunSummary>[]) expect(classifyRun(run("pr", other)).attention).toBe(true);
  });

  it.each(["pending", "checks"])("counts %s delivery as pending coordination work", state => {
    expect(classifyRun(run("delivery", { delivery: { ...delivery(state), approval: state === "checks" ? { expiresAt: now } : null } }))).toEqual({ active: true, attention: false, history: false });
    expect(classifyRun(run("failed", { status: "failed", delivery: delivery(state) }))).toEqual({ active: false, attention: true, history: false });
  });

  it("keeps result reviews, model authorizations and permission flags visible", () => {
    const local: NonNullable<RunSummary["local"]> = {
      id: "authorization", state: "proposed", target: { provider: "local", model: "model" }, operations: "read_only", budgetMs: 60000,
      localOnly: true, expiresAt: now, decidedBy: null, policyId: null,
    };
    for (const changes of [
      { outcome: { state: "needs_review", notes: [] } },
      { local },
      { local: { ...local, state: "postponed" } },
      { status: "cancelled", attention: true },
    ] satisfies Partial<RunSummary>[]) {
      expect(classifyRun(run("review", changes))).toEqual({ active: false, attention: true, history: false });
    }
  });

  it("keeps counts and membership consistent across Overview, Runs and Agents", () => {
    const runs = [
      run("root", { status: "running", stalled: true }),
      run("done-child", { parentRunId: "root" }),
      run("old-child", { parentRunId: "root", status: "failed", updatedAt: now - 90 * day }),
      run("old-failure", { status: "failed", updatedAt: now - 120 * day, projectKey: "p2" }),
      run("queued", { status: "queued" }),
      run("cancelled", { status: "cancelled" }),
      run("manual", { delivery: delivery("manual"), updatedAt: now - 30 * day }),
    ];
    const counts = countRuns(runs);
    const overview = summarizeOverview(runs);
    const groups = groupRuns(runs);
    const projects = projectViews(runs, undefined);
    expect(counts).toEqual({ active: 2, attention: 4, history: 2 });
    for (const view of runViews) {
      const inRuns = visibleGroups(groups, { ...defaultRunFilters, view }, now)
        .flatMap(group => group.members.filter(({ run }) => classifyRun(run)[view]).map(({ run }) => run.id));
      const inAgents = projects.flatMap(project => visibleCoordinations(project, view, "")
        .flatMap(coordination => coordination.ids.filter(id => project.topology.nodes.get(id)!.classification[view])));
      expect(inRuns.sort()).toEqual(overview[view].map(item => item.id).sort());
      expect(inAgents.sort()).toEqual(inRuns);
      expect(inRuns).toHaveLength(counts[view]);
      expect(overview.projects.reduce((total, project) => total + project[view], 0)).toBe(counts[view]);
    }
    expect(overview.attention.find(item => item.id === "old-failure")?.status).toBe("failed");
  });
});
