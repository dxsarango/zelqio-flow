import { describe, expect, it } from "vitest";
import { indexActivity, notableProviders, runActivityFlags } from "../client/activity-view";
import type { ActivityData } from "../shared/activity";

const freshness = { status: "fresh", ageMs: 0, maxAgeMs: 1 } as const;
const run = (over: Partial<ActivityData["runs"][number]> = {}): ActivityData["runs"][number] => ({
  id: "run-1", parentRunId: null, childRunIds: [], dependsOn: [], role: "developer", status: "running", attention: false, stalled: false,
  deliveryState: null, outcome: null, attempts: 1, provider: "a", lastEvent: null, history: {}, createdAt: 1, updatedAt: 2, ...over,
});
const data = (runs: ActivityData["runs"], providers: ActivityData["providers"] = []): ActivityData =>
  ({ generatedAt: 1, totalRuns: runs.length, truncated: false, providers, runs });
const provider = (over: Partial<ActivityData["providers"][number]> = {}): ActivityData["providers"][number] => ({
  providerId: "p", activity: { state: "inactive", freshness }, quota: { state: "unknown", freshness }, blockers: [], reentry: "", ...over,
});

describe("activity view", () => {
  it("flags only what the record shows, in a fixed order", () => {
    expect(runActivityFlags(undefined)).toEqual({ flags: [], lastEvent: null });
    expect(runActivityFlags(run()).flags).toEqual([]);
    expect(runActivityFlags(run({ attempts: 3, attention: true, stalled: true })).flags).toEqual(["stalled", "attention", "retried"]);
  });
  it("indexes runs by id and tolerates missing data", () => {
    expect(indexActivity(undefined).size).toBe(0);
    expect(indexActivity(data([run()])).get("run-1")?.role).toBe("developer");
  });
  it("hides providers with nothing to report and keeps those with a state, a quota or a blocker", () => {
    const list = notableProviders(data([], [provider(), provider({ providerId: "q", quota: { state: "exhausted", freshness } }),
      provider({ providerId: "r", activity: { state: "active", freshness } }), provider({ providerId: "s", blockers: ["limit"] })]));
    expect(list.map(entry => entry.providerId)).toEqual(["q", "r", "s"]);
  });
});
