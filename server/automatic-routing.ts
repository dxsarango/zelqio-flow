import { draftOrchestration } from "../shared/orchestration";
import type { ProviderCatalogData } from "../shared/providers";
import type { RolesConfig } from "../shared/roles";
import { settingsForDirectory } from "../shared/scoped-settings";
import type { ZelqioSettings } from "../shared/settings";
import type { UsageSnapshot } from "../shared/usage";
import { coordinationToolsAvailable, type DaemonToolsView } from "./coordination-tools";
import { chooseEffort } from "./effort";
import { deriveModelFacts, providerQuotas } from "./model-facts";
import { carryPermissionMode } from "./permission-continuity";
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
 * so it is routed as a coordinator (`orchestrator`, whatever candidates the owner configured for that role) unless a
 * role is named. This picks the best authorized model for the role whose provider can expose the coordination tools
 * and rewrites the creation request. Without the marker nothing is touched, so an explicit
 * choice made with Automatic off is never overridden. Any failure leaves the request exactly as it came: routing
 * must never block the creation of an agent.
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
        catalog, settings, role, capability: role.capabilities[0],
        models: deriveModelFacts({ catalog, settings, usage, now: clock() }),
        allowUnknownQuota: true,
        continuity: request.config.model ? { provider: request.config.provider, model: request.config.model } : undefined,
      });
      if (!decision.selected) return note({ status: "unrouted", reason: "no_authorized_model" });
      // An agent whose provider the owner switched Paseo tools off for cannot coordinate: skip it. Without a readable
      // policy nothing is skipped, and the note says the availability was not verified.
      const selected = tools ? decision.ranked.find(target => coordinationToolsAvailable(tools, target.provider)) : decision.selected;
      if (!selected) return note({ status: "unrouted", reason: "no_coordination_tools" });

      const sameProvider = selected.provider === request.config.provider;
      const model = catalog.providers.find(provider => provider.id === selected.provider)?.models.find(entry => entry.id === selected.model);
      const thinking = request.config.thinkingOptionId;
      const thinkingValid = Boolean(thinking && model?.thinkingOptions.some(option => option.id === thinking));
      // The draft prompt is not part of the creation request, so the reasoning level follows the strategy and the quota.
      const remaining = providerQuotas(usage, clock()).get(selected.provider)?.remainingPct;
      const effort = thinkingValid ? thinking : chooseEffort(model?.thinkingOptions ?? [], {
        complexity: settings.automaticEffort ?? "medium", strategy: settings.strategy, quotaLow: remaining !== null && remaining !== undefined && remaining <= 30,
      });
      // A provider has its own modes, thinking levels and options. Keep them only where they still mean the same thing.
      const { modeId: _mode, thinkingOptionId: _thinking, providerOptions: _options, ...rest } = request.config;
      void _mode; void _thinking; void _options;
      // The permission the person had chosen follows only where the target documents an equivalent one; otherwise the
      // target keeps its own restrictive default and the note says so. Nothing here widens a permission.
      const carry = carryPermissionMode({ provider: request.config.provider, modeId: request.config.modeId }, selected, catalog);
      const config = {
        ...rest,
        provider: selected.provider,
        model: selected.model,
        ...(carry.carried ? { modeId: carry.modeId } : {}),
        ...(sameProvider && request.config.providerOptions !== undefined ? { providerOptions: request.config.providerOptions } : {}),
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
            ...(request.config.modeId ? { permission: carry.carried ? "carried" : carry.reason } : {}),
            at: clock(),
          },
        },
      };
    } catch {
      return request;
    }
  };
}
