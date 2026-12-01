import { describe, expect, it } from "vitest";
import { deriveModelFacts } from "../server/model-facts";
import { resolveRoles } from "../server/roles";
import { route } from "../server/router";
import type { ProviderCatalogData } from "../shared/providers";
import { declaresConsumption, defaultSettings, elevatedChoices, modelFundingOf, providerSetting, zelqioSettings, type ZelqioSettings } from "../shared/settings";

const catalog: ProviderCatalogData = {
  generatedAt: "2026-12-02T00:00:00.000Z",
  providers: [{
    id: "hub", label: "hub", status: "ready", enabled: true, source: "builtin", modes: [],
    models: ["cloud/free-model", "local/mimo", "cloud/paid-model"].map((id, index) => ({ id, label: id, isDefault: index === 0, selectable: true, thinkingOptions: [] })),
  }],
};
const developer = resolveRoles({}).find(role => role.id === "developer")!;
const settings = (extra: object = {}): ZelqioSettings => ({
  ...defaultSettings(),
  providers: { hub: { use: "auxiliary", funding: "free", models: ["cloud/free-model", "local/mimo"], modelFunding: { "local/mimo": "local" }, ...extra } },
});

describe("funding of individual models", () => {
  it("inherits the provider funding and overrides it only for the models that declare their own", () => {
    const setting = settings().providers.hub;
    expect(modelFundingOf(setting, "cloud/free-model")).toBe("free");
    expect(modelFundingOf(setting, "local/mimo")).toBe("local");
    expect(modelFundingOf({ funding: "subscription" }, "anything")).toBe("subscription");
  });

  it("parses settings stored before the field existed and keeps them unchanged", () => {
    const old = { use: "auxiliary", funding: "free", models: ["a"] };
    expect(providerSetting.parse(old)).toEqual(old);
    expect(zelqioSettings.parse({ ...defaultSettings(), providers: { hub: old } }).providers.hub).toEqual(old);
  });

  it("rejects an unknown funding value and a model funding that is not a funding", () => {
    expect(providerSetting.safeParse({ use: "auxiliary", funding: "free", modelFunding: { m: "gratis" } }).success).toBe(false);
  });

  it("derives routing facts per model, so a provider can serve free and local models side by side", () => {
    const facts = deriveModelFacts({ catalog, settings: settings(), usage: null, now: 0 });
    expect(facts.get("hub")!.get("cloud/free-model")!.funding).toBe("free");
    expect(facts.get("hub")!.get("local/mimo")!.funding).toBe("local");
  });

  it("does not turn every model of the provider into a local one", () => {
    const input = settings();
    const decision = route({
      catalog, settings: input, role: developer, capability: "implement", allowUnknownQuota: true,
      models: deriveModelFacts({ catalog, settings: input, usage: null, now: 0 }),
    });
    // The local model is a candidate only with the owner's per-task authorization.
    expect(decision.ranked.map(target => target.model)).toEqual(["cloud/free-model"]);
    expect(decision.excluded).toContainEqual({ target: { provider: "hub", model: "local/mimo" }, reason: "local_authorization_required" });
    const fundingOf = (model: string) => modelFundingOf(input.providers.hub, model);
    expect(fundingOf("cloud/free-model")).not.toBe("local");
    expect(decision.excluded.some(item => item.target.model === "cloud/paid-model")).toBe(true);
  });

  it("keeps a request for local funding away from the models funded otherwise", () => {
    const input = settings();
    const decision = route({
      catalog, settings: input, role: developer, capability: "implement", allowUnknownQuota: true, requestedFunding: "local", localAllowed: { provider: "hub", model: "local/mimo" },
      models: deriveModelFacts({ catalog, settings: input, usage: null, now: 0 }),
    });
    expect(decision.ranked.map(target => target.model)).toEqual(["local/mimo"]);
  });

  it("never permits consumption through a model funding without the explicit opt-in", () => {
    const paid = settings({ modelFunding: { "local/mimo": "consumption" } });
    expect(declaresConsumption(paid.providers.hub)).toBe(true);
    expect(zelqioSettings.safeParse(paid).success).toBe(false);
    expect(zelqioSettings.safeParse({ ...paid, consumptionOptIn: true }).success).toBe(true);
    expect(elevatedChoices({ ...paid, consumptionOptIn: true })).toContain("consumption");
    expect(elevatedChoices(settings())).not.toContain("consumption");
  });
});
