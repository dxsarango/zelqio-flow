import { describe, expect, it } from "vitest";
import { coordinationToolsAvailable, daemonToolsView } from "../server/coordination-tools";

describe("daemon tool policy", () => {
  const view = daemonToolsView({
    mcp: { injectIntoAgents: true },
    providers: { opencode: { paseoTools: { enabled: false } }, codex: { paseoTools: { enabled: true, disabledTools: ["kill_agent"] } }, grok: { paseoTools: { disabledTools: ["zelqio_delegate"] } } },
  });

  it("is unavailable where the owner switched Paseo tools off for the provider", () => {
    expect(coordinationToolsAvailable(view, "opencode")).toBe(false);
    expect(coordinationToolsAvailable(view, "grok")).toBe(false);
  });

  it("is available where the policy is silent or only disables other tools", () => {
    expect(coordinationToolsAvailable(view, "claude")).toBe(true);
    expect(coordinationToolsAvailable(view, "codex")).toBe(true);
  });

  it("follows the daemon-wide switch and its legacy form", () => {
    expect(coordinationToolsAvailable(daemonToolsView({ tools: { enabled: false } }), "claude")).toBe(false);
    expect(coordinationToolsAvailable(daemonToolsView({ mcp: { injectIntoAgents: false } }), "claude")).toBe(false);
    expect(coordinationToolsAvailable(daemonToolsView({}), "claude")).toBe(true);
  });
});
