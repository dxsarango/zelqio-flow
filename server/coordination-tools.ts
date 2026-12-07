/** The one tool without which an agent cannot coordinate. The rest of the set is useless without it. */
export const COORDINATION_TOOL = "zelqio_delegate";

/** What the daemon's own configuration says about exposing tools to agents. Read-only; Zelqio Flow never changes it. */
export interface DaemonToolsView {
  /** The daemon-wide switch for tools injected into agents. */
  enabled: boolean;
  providers: Record<string, { enabled?: boolean; disabledTools?: readonly string[] } | undefined>;
}

/** The part of Paseo's mutable daemon config this plugin reads. Everything is optional because older daemons omit it. */
interface RawDaemonConfig {
  mcp?: { enabled?: boolean; injectIntoAgents?: boolean };
  tools?: { enabled?: boolean };
  providers?: Record<string, { paseoTools?: { enabled?: boolean; disabledTools?: string[] } } | undefined>;
}

/** Mirrors how the daemon resolves its tool switch: `tools.enabled`, else the legacy MCP flags. */
export function daemonToolsView(config: RawDaemonConfig): DaemonToolsView {
  const enabled = config.tools?.enabled ?? (config.mcp?.enabled !== false && config.mcp?.injectIntoAgents !== false);
  const providers: DaemonToolsView["providers"] = {};
  for (const [id, entry] of Object.entries(config.providers ?? {})) {
    if (entry?.paseoTools) providers[id] = { enabled: entry.paseoTools.enabled, disabledTools: entry.paseoTools.disabledTools };
  }
  return { enabled, providers };
}

/**
 * Whether the owner's daemon would hand the coordination tools to an agent of this provider. A provider the owner
 * switched Paseo tools off for has agents that cannot coordinate, whatever Zelqio Flow adds to their session.
 */
export function coordinationToolsAvailable(view: DaemonToolsView, provider: string): boolean {
  if (!view.enabled) return false;
  const policy = Object.hasOwn(view.providers, provider) ? view.providers[provider] : undefined;
  if (policy?.enabled === false) return false;
  return !(policy?.disabledTools ?? []).includes(COORDINATION_TOOL);
}
