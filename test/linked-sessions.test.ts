import { describe, expect, it } from "vitest";
import { buildLinkedSessions, type NativeAgentView } from "../server/linked-sessions";
import type { RunRecord } from "../shared/runs";

const automatic = { "zelqio-flow.orchestration": { version: 1, mode: "automatic" }, "zelqio-flow.routing": { status: "routed", provider: "opencode", model: "opencode/deepseek-v4.1-flash-free" } };
const agent = (over: Partial<NativeAgentView> = {}): NativeAgentView => ({
  id: "agent-1", status: "running", cwd: "C:\\dev\\pigxel", title: "Continue development", provider: "opencode", model: "opencode/other",
  updatedAt: 2000, turnStartedAt: 1900, pendingPermissions: 0, archived: false, parentAgentId: null, metadata: automatic, ...over,
});
const run = (over: Record<string, unknown> = {}) => ({
  id: "run-1", status: "delivered", updatedAt: 1000, current: { agentId: "agent-1", provider: "opencode", model: "m", startedAt: 1 }, delivery: { state: "manual" }, ...over,
}) as unknown as RunRecord;

describe("buildLinkedSessions", () => {
  it("lists a working linked conversation whose adopted run already finished, without reopening the run", () => {
    const [session] = buildLinkedSessions([agent()], [run()], 3000).sessions;
    expect(session).toMatchObject({ agentId: "agent-1", linkage: "after_finished_run", authority: "unconfirmed", projectKey: "c:/dev/pigxel", model: "opencode/deepseek-v4.1-flash-free" });
    expect(session!.lastRun).toEqual({ id: "run-1", status: "delivered", updatedAt: 1000, deliveryState: "manual" });
  });
  it("reports an incomplete list when more than the cap match", () => {
    const many = Array.from({ length: 51 }, (_, index) => agent({ id: `m${index}` }));
    const data = buildLinkedSessions(many, [], 3000);
    expect([data.sessions.length, data.complete]).toEqual([50, false]);
  });
  it("lists a linked conversation that was never adopted", () => {
    expect(buildLinkedSessions([agent()], [], 3000).sessions[0]).toMatchObject({ linkage: "no_run", lastRun: null });
  });
  it("leaves a conversation to its run while a run is live", () => {
    expect(buildLinkedSessions([agent()], [run({ status: "running" })], 3000).sessions).toEqual([]);
  });
  it("ignores idle, closed, archived, delegated and intent-less conversations", () => {
    const list = [agent({ status: "idle" }), agent({ id: "a2", status: "closed" }), agent({ id: "a3", archived: true }), agent({ id: "a4", parentAgentId: "p" }),
      agent({ id: "a5", metadata: { "zelqio.parent": "run-9", ...automatic } }), agent({ id: "a6", metadata: {} })];
    expect(buildLinkedSessions(list, [], 3000).sessions).toEqual([]);
  });
  it("shows an idle conversation that waits on a permission", () => {
    expect(buildLinkedSessions([agent({ status: "idle", pendingPermissions: 1 })], [], 3000).sessions[0]).toMatchObject({ pendingPermissions: 1 });
  });
  it("carries the completeness flag so an unreadable list is not read as none", () => {
    expect(buildLinkedSessions([], [], 3000, false)).toMatchObject({ sessions: [], complete: false });
  });
});
