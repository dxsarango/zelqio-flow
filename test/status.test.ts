import { describe, expect, it } from "vitest";
import contribute from "../index.server";
import { getStatus } from "../server/status";
import { statusRpc } from "../shared/status";
import { createMockServer } from "./mock-sdk";

describe("status", () => {
  it("reports the advanced level with the run loop enabled", () => {
    const status = getStatus();
    expect(status.level).toBe("advanced");
    expect(status.effectsEnabled).toBe(true);
  });

  it("is served through the plugin entry as a successful envelope", async () => {
    const mock = createMockServer();
    contribute(mock.server);
    expect(mock.methods()).toEqual(["zelqio.activity.get", "zelqio.coordination.options", "zelqio.deliveries.decide", "zelqio.evidence.preview", "zelqio.flow.availability", "zelqio.flow.connect", "zelqio.flow.connection", "zelqio.flow.evidence", "zelqio.flow.projects", "zelqio.flow.runs.acknowledge", "zelqio.flow.runs.get", "zelqio.flow.runs.page", "zelqio.flow.sessions", "zelqio.local-runs.decide", "zelqio.local-runs.propose", "zelqio.local.availability", "zelqio.local.policy", "zelqio.power.cancel-suspend", "zelqio.power.state", "zelqio.projects.list", "zelqio.providers.list", "zelqio.roles.list", "zelqio.routing.preview", "zelqio.runs.cancel", "zelqio.runs.get", "zelqio.runs.list", "zelqio.runs.page", "zelqio.runs.submit", "zelqio.session.state", "zelqio.state.delete", "zelqio.state.export", "zelqio.state.purge", "zelqio.status", "zelqio.usage.list"]);
    const result = await mock.call(statusRpc, {});
    expect(result).toEqual({ ok: true, data: getStatus() });
  });
});
