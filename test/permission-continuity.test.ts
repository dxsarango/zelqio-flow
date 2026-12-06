import { describe, expect, it } from "vitest";
import type { ProviderCatalogData } from "../shared/providers";
import { coordinationToolsAvailable, daemonToolsView } from "../server/coordination-tools";
import { carryPermissionMode } from "../server/permission-continuity";

const provider = (id: string, modes: string[]): ProviderCatalogData["providers"][number] => ({
  id, label: id, status: "ready", enabled: true, source: "builtin", models: [], modes: modes.map(mode => ({ id: mode, label: mode })),
});
const catalog: ProviderCatalogData = {
  generatedAt: "2026-12-06T00:00:00.000Z",
  providers: [
    provider("claude", ["plan", "default", "acceptEdits", "auto", "bypassPermissions"]),
    provider("codex", ["auto", "auto-review", "full-access"]),
    provider("opencode", ["build", "plan"]),
    provider("antigravity", ["default", "accept-edits", "auto", "plan", "full-access"]),
  ],
};
const carry = (from: string, mode: string | null, to: string) => carryPermissionMode({ provider: from, modeId: mode }, { provider: to }, catalog);

describe("permission continuity between providers", () => {
  it("carries the automatic reviewer of Claude Auto mode only to an automatic reviewer", () => {
    expect(carry("claude", "auto", "codex")).toEqual({ carried: true, modeId: "auto-review" });
    expect(carry("codex", "auto-review", "claude")).toEqual({ carried: true, modeId: "auto" });
  });

  it("does not turn Auto mode into a mode that asks nothing or has no reviewer", () => {
    expect(carry("claude", "auto", "opencode")).toEqual({ carried: false, reason: "no_equivalent" });
    expect(carry("claude", "auto", "antigravity")).toEqual({ carried: false, reason: "no_equivalent" });
  });

  it("never carries an unattended mode, in either direction", () => {
    expect(carry("claude", "bypassPermissions", "codex")).toEqual({ carried: false, reason: "no_equivalent" });
    expect(carry("codex", "full-access", "claude")).toEqual({ carried: false, reason: "no_equivalent" });
    expect(carry("antigravity", "full-access", "claude")).toEqual({ carried: false, reason: "no_equivalent" });
  });

  it("carries planning, asking and accepting edits where the target documents the same behaviour", () => {
    expect(carry("claude", "plan", "opencode")).toEqual({ carried: true, modeId: "plan" });
    expect(carry("claude", "default", "antigravity")).toEqual({ carried: true, modeId: "default" });
    expect(carry("claude", "acceptEdits", "antigravity")).toEqual({ carried: true, modeId: "accept-edits" });
  });

  it("falls back to the target's own default when the equivalent mode is not offered now or the source is unknown", () => {
    const narrow = { ...catalog, providers: catalog.providers.map(entry => (entry.id === "codex" ? provider("codex", ["auto"]) : entry)) };
    expect(carryPermissionMode({ provider: "claude", modeId: "auto" }, { provider: "codex" }, narrow)).toEqual({ carried: false, reason: "unavailable_on_target" });
    expect(carry("claude", null, "codex")).toEqual({ carried: false, reason: "no_source_mode" });
  });

  it("keeps the mode as is on the same provider", () => {
    expect(carry("claude", "acceptEdits", "claude")).toEqual({ carried: true, modeId: "acceptEdits" });
  });
});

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
