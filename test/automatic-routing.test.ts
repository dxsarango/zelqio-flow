import { describe, expect, it } from "vitest";
import { automaticRouting, ROUTING_METADATA_KEY, type CreationRequest } from "../server/automatic-routing";
import { daemonToolsView } from "../server/coordination-tools";
import { orchestrationMetadataPatch } from "../shared/orchestration";
import type { ProviderCatalogData } from "../shared/providers";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";

const catalog: ProviderCatalogData = {
  generatedAt: "2026-11-27T12:00:00.000Z",
  providers: ["alpha", "beta"].map(id => ({
    id, label: id, status: "ready" as const, enabled: true, source: "builtin" as const, modes: [],
    models: [{ id: `${id}-model`, label: id, isDefault: true, selectable: true, thinkingOptions: [{ id: "high", label: "High", isDefault: false }] }],
  })),
};
const settings = (providers: ZelqioSettings["providers"], extra: Partial<ZelqioSettings> = {}): ZelqioSettings => ({ ...defaultSettings(), providers, ...extra });
const automatic = orchestrationMetadataPatch("automatic");
const request = (overrides: Partial<CreationRequest> = {}): CreationRequest => ({
  config: { provider: "beta", model: "beta-model", modeId: "plan", thinkingOptionId: "high", providerOptions: { fast: true } },
  metadata: { ...automatic },
  ...overrides,
});
const make = (saved: ZelqioSettings | null) => automaticRouting({
  readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => saved, clock: () => 42,
});

describe("automatic routing at creation", () => {
  it("never touches a request when Automatic is off, so an explicit choice stays", async () => {
    const original = request({ metadata: {} });
    const result = await make(settings({ alpha: { use: "primary", funding: "subscription" } }))(original);
    expect(result).toBe(original);
  });

  it("chooses an authorized model when Automatic is on and resets provider-specific settings", async () => {
    const result = await make(settings({ alpha: { use: "primary", funding: "subscription" }, beta: { use: "off", funding: "subscription" } }))(request());
    expect(result.config).toMatchObject({ provider: "alpha", model: "alpha-model", thinkingOptionId: "high" });
    expect(result.config.modeId).toBeUndefined();
    expect(result.config.providerOptions).toBeUndefined();
    expect(result.metadata?.[ROUTING_METADATA_KEY]).toEqual({ status: "routed", provider: "alpha", model: "alpha-model", role: "orchestrator", tools: "unverified", permission: "no_equivalent", at: 42 });
  });

  it("keeps mode and options when the provider does not change", async () => {
    const result = await make(settings({ beta: { use: "primary", funding: "subscription" } }))(request());
    expect(result.config).toMatchObject({ provider: "beta", model: "beta-model", modeId: "plan", providerOptions: { fast: true } });
  });

  it("leaves the request and says why when no authorized model exists", async () => {
    const result = await make(settings({ alpha: { use: "off", funding: "subscription" } }))(request());
    expect(result.config).toMatchObject({ provider: "beta", model: "beta-model" });
    expect(result.metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ status: "unrouted", reason: "no_authorized_model" });
  });

  it("never blocks creation when something fails", async () => {
    const original = request();
    const failing = automaticRouting({
      readCatalog: async () => { throw new Error("paseo down"); }, readUsage: async () => null,
      readSettings: async () => settings({}), clock: () => 1,
    });
    expect(await failing(original)).toBe(original);
    expect((await make(null)(request())).metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ reason: "settings_unavailable" });
  });

  it("does not pick pay-per-use models by default", async () => {
    const result = await make(settings({ alpha: { use: "primary", funding: "consumption" } }, { consumptionOptIn: true }))(request());
    expect(result.metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ status: "unrouted" });
    expect(result.config.provider).toBe("beta");
  });

  describe("a coordinator root", () => {
    const roles = (candidates: Array<{ provider: string; model?: string }>) => ({ overrides: { orchestrator: { candidates, preferOrder: true }, developer: { candidates: [{ provider: "beta" }] } } });
    const both = settings({ alpha: { use: "primary", funding: "subscription" }, beta: { use: "auxiliary", funding: "free" } });
    const build = (extra: Partial<Parameters<typeof automaticRouting>[0]> = {}) => automaticRouting({
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => both, clock: () => 42,
      readRoles: async () => roles([{ provider: "alpha" }]), ...extra,
    });

    it("is routed with the owner's orchestrator preference, not the developer one", async () => {
      const result = await build()(request());
      expect(result.config).toMatchObject({ provider: "alpha" });
      expect(result.metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ role: "orchestrator" });
      // The implementation role keeps its own preference.
      expect((await build()(request(), "developer")).config).toMatchObject({ provider: "beta" });
    });

    it("skips a provider whose Paseo tools the owner switched off", async () => {
      const tools = daemonToolsView({ mcp: { injectIntoAgents: true }, providers: { alpha: { paseoTools: { enabled: false } } } });
      const result = await build({ readTools: async () => tools, readRoles: async () => roles([{ provider: "alpha" }, { provider: "beta" }]) })(request({ config: { provider: "alpha", model: "alpha-model" } }));
      expect(result.config).toMatchObject({ provider: "beta" });
      expect(result.metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ status: "routed", tools: "available" });
    });

    it("leaves the request alone and says why when no authorized provider can coordinate", async () => {
      const tools = daemonToolsView({ tools: { enabled: false } });
      const original = request();
      const result = await build({ readTools: async () => tools })(original);
      expect(result.config).toMatchObject({ provider: "beta", model: "beta-model" });
      expect(result.metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ status: "unrouted", reason: "no_coordination_tools" });
    });

    it("does not block routing when the tool policy cannot be read, and says it is unverified", async () => {
      const result = await build({ readTools: async () => { throw new Error("config unavailable"); } })(request());
      expect(result.metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ status: "routed", tools: "unverified" });
    });

    it("carries the permission the person had only where the target has an equivalent", async () => {
      const claudeCatalog: ProviderCatalogData = {
        ...catalog,
        providers: ["claude", "codex"].map(id => ({ ...catalog.providers[0], id, label: id, models: [{ ...catalog.providers[0].models[0], id: `${id}-model` }], modes: id === "codex" ? [{ id: "auto-review", label: "Auto-review" }] : [{ id: "auto", label: "Auto mode" }] })),
      };
      const route = automaticRouting({
        readCatalog: async () => claudeCatalog, readUsage: async () => null, clock: () => 42,
        readSettings: async () => settings({ claude: { use: "primary", funding: "subscription" }, codex: { use: "primary", funding: "subscription" } }),
        readRoles: async () => roles([{ provider: "codex" }, { provider: "claude" }]),
      });
      const moved = await route(request({ config: { provider: "claude", model: "claude-model", modeId: "auto" } }));
      expect(moved.config).toMatchObject({ provider: "codex", modeId: "auto-review" });
      expect(moved.metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ permission: "carried" });
      const bypass = await route(request({ config: { provider: "claude", model: "claude-model", modeId: "bypassPermissions" } }));
      expect(bypass.config.modeId).toBeUndefined();
      expect(bypass.metadata?.[ROUTING_METADATA_KEY]).toMatchObject({ permission: "no_equivalent" });
    });
  });
});
