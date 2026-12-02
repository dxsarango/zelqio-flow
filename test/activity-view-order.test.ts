import { describe, expect, it } from "vitest";
import type { RunRecord } from "../shared/runs";
import { runRecord } from "../shared/runs";
import { buildActivityView } from "../server/activity-view";

const at = Date.now();

function run(id: string, provider: string, updatedAt: number = at): RunRecord {
  return runRecord.parse({
    id, prompt: "task", role: "developer", capability: "implement", complexity: null, cwd: "/work/repo",
    status: "running", current: { agentId: "agent-" + id, provider, model: "model", startedAt: at }, attempts: 1,
    suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: null, title: null, parentRunId: null,
    dependsOn: [], reported: false, attention: false, result: null, error: null, history: [],
    createdAt: updatedAt, updatedAt,
  });
}

describe("activity view ordering", () => {
  it("orders runs by code unit when updatedAt is equal", () => {
    const view = buildActivityView([run("run-b", "b"), run("run-B", "B"), run("run-a", "a")], undefined, () => at);
    expect(view.runs.map(run => run.id)).toEqual(["run-B", "run-a", "run-b"]);
  });

  it("orders providers by code unit", () => {
    const view = buildActivityView([run("run-b", "b"), run("run-B", "B"), run("run-a", "a")], undefined, () => at);
    expect(view.providers.map(provider => provider.providerId)).toEqual(["B", "a", "b"]);
  });
});
