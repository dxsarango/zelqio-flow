import { draftOrchestration } from "../shared/orchestration";
import type { ProviderCatalogData } from "../shared/providers";
import type { RolesConfig } from "../shared/roles";
import { settingsForDirectory } from "../shared/scoped-settings";
import type { ZelqioSettings } from "../shared/settings";
import type { UsageSnapshot } from "../shared/usage";
import { coordinationToolsAvailable, type DaemonToolsView } from "./coordination-tools";
import { chooseEffort } from "./effort";
import { deriveModelFacts, providerQuotas } from "./model-facts";
import { resolveRoles } from "./roles";
import { route } from "./router";

export const ROUTING_METADATA_KEY = "zelqio-flow.routing";

/** The part of the creation request this module reads and may change. */
export interface CreationRequest {
  config: {
    provider: string;
    model?: string;
    modeId?: string;
    thinkingOptionId?: string;
    providerOptions?: unknown;
    [key: string]: unknown;
  };
  metadata?: Record<string, unknown>;
}

export interface RoutingDeps {
  readCatalog(): Promise<ProviderCatalogData>;
  readUsage(): Promise<UsageSnapshot | null>;
  readSettings(): Promise<ZelqioSettings | null>;
  readRoles?(): Promise<RolesConfig>;
  /** The owner's daemon tool policy. Absent or null means it cannot be read, so tool availability is unverified. */
  readTools?(): Promise<DaemonToolsView | null>;
  clock?: () => number;
}

/**
 * With Automatic switched on for a draft, the user has asked Zelqio Flow to choose. A native creation is a root session,
 * so it is routed as a coordinator (`orchestrator` and its `coordinate` capability, with the candidates the owner
 * configured for that role) unless a role is named. This picks the best authorized model for the role on a provider
 * whose coordination tools are confirmed available, and rewrites the creation request.
 *
 * The model changes only inside the provider the person selected. The native contract exposes a session's permissions
 * as an opaque mode id and provider options, never as effective sandbox or approval behaviour, so no other provider
 * can be shown to hold the same or less authorization (nor can its defaults be assumed restrictive). Moving across
 * providers stays the person's own choice in the Composer; the original selection is kept and the note says why.
 *
 * Without the marker nothing is touched, so an explicit choice made with Automatic off is never overridden. Any
 * failure leaves the request exactly as it came: routing must never block the creation of an agent.
 */
export function automaticRouting(deps: RoutingDeps) {
  const clock = deps.clock ?? Date.now;
  return async function rewrite<Request extends CreationRequest>(request: Request, roleId = "orchestrator"): Promise<Request> {
    const metadata = request.metadata ?? {};
    if (draftOrchestration(metadata) !== "automatic") return request;
    const note = (value: Record<string, unknown>): Request => ({
      ...request,
      metadata: { ...metadata, [ROUTING_METADATA_KEY]: { ...value, at: clock() } },
    });
    try {
      const [global, catalog, usage, rolesConfig, tools] = await Promise.all([
        deps.readSettings(), deps.readCatalog(), deps.readUsage(),
        deps.readRoles?.().catch(() => ({})) ?? Promise.resolve({}),
        deps.readTools?.().catch(() => null) ?? Promise.resolve(null),
      ]);
      if (!global) return note({ status: "unrouted", reason: "settings_unavailable" });
      // The project the agent is created in may have its own strategy; a native creation has no session override.
      const settings = typeof request.config.cwd === "string" ? settingsForDirectory(global, request.config.cwd) : global;
      const role = resolveRoles(rolesConfig).find(entry => entry.id === roleId);
      if (!role) return note({ status: "unrouted", reason: "unknown_role" });
      const decision = route({
        catalog, settings, role, capability: role.capabilities.includes("coordinate") ? "coordinate" : role.capabilities[0],
        models: deriveModelFacts({ catalog, settings, usage, now: clock() }),
        allowUnknownQuota: true,
        continuity: request.config.model ? { provider: request.config.provider, model: request.config.model } : undefined,
      });
      if (!decision.selected) return note({ status: "unrouted", reason: "no_authorized_model" });
      const inProvider = decision.ranked.filter(target => target.provider === request.config.provider);
      if (inProvider.length === 0) return note({ status: "unrouted", reason: "permission_not_transferable" });
      // A provider the owner switched Paseo tools off for cannot coordinate. A policy that cannot be read confirms
      // nothing: the choice is made anyway (creation is never blocked) and the note says the tools are unverified.
      const selected = tools ? inProvider.find(target => coordinationToolsAvailable(tools, target.provider)) : inProvider[0];
      if (!selected) return note({ status: "unrouted", reason: "no_coordination_tools" });

      const model = catalog.providers.find(provider => provider.id === selected.provider)?.models.find(entry => entry.id === selected.model);
      const thinking = request.config.thinkingOptionId;
      const thinkingValid = Boolean(thinking && model?.thinkingOptions.some(option => option.id === thinking));
      // The draft prompt is not part of the creation request, so the reasoning level follows the strategy and the quota.
      const remaining = providerQuotas(usage, clock()).get(selected.provider)?.remainingPct;
      const effort = thinkingValid ? thinking : chooseEffort(model?.thinkingOptions ?? [], {
        complexity: settings.automaticEffort ?? "medium", strategy: settings.strategy, quotaLow: remaining !== null && remaining !== undefined && remaining <= 30,
      });
      // The provider is the one the person selected, so its mode and options keep their meaning and stay as chosen.
      const { thinkingOptionId: _thinking, ...rest } = request.config;
      void _thinking;
      const config = {
        ...rest,
        provider: selected.provider,
        model: selected.model,
        ...(effort ? { thinkingOptionId: effort } : {}),
      };
      return {
        ...request,
        config,
        metadata: {
          ...metadata,
          [ROUTING_METADATA_KEY]: {
            status: "routed", provider: selected.provider, model: selected.model, role: role.id,
            tools: tools ? "available" : "unverified",
            at: clock(),
          },
        },
      };
    } catch {
      return request;
    }
  };
}
