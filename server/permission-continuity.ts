import type { ProviderCatalogData } from "../shared/providers";

/**
 * Permission modes that mean the same thing on different providers, by what the provider documents for each one. A
 * mode is carried to another provider only through one of these classes, and only when the target offers the mode now.
 * A mode in no class (for example any unattended or "dangerous" one, or a provider's own configured permissions) is
 * never carried: the target keeps its restrictive default. A class never widens what the owner had approved.
 */
const EQUIVALENT_MODES: ReadonlyArray<readonly { provider: string; mode: string }[]> = [
  // Read-only planning: no edit tools.
  [{ provider: "claude", mode: "plan" }, { provider: "opencode", mode: "plan" }, { provider: "antigravity", mode: "plan" }],
  // Every permission prompt reaches the person.
  [{ provider: "claude", mode: "default" }, { provider: "antigravity", mode: "default" }],
  // File edits are approved; everything else still asks.
  [{ provider: "claude", mode: "acceptEdits" }, { provider: "antigravity", mode: "accept-edits" }],
  // Prompts are answered by an automatic reviewer, not by the person and not by a blanket approval.
  [{ provider: "claude", mode: "auto" }, { provider: "codex", mode: "auto-review" }],
];

export type PermissionCarry =
  | { carried: true; modeId: string }
  | { carried: false; reason: "no_source_mode" | "no_equivalent" | "unavailable_on_target" };

/**
 * Chooses the permission mode a replacement or re-routed agent starts with, from the mode the previous one ran in.
 * Same provider: the same mode. Another provider: an equivalent mode or nothing.
 */
export function carryPermissionMode(
  source: { provider: string; modeId: string | null | undefined },
  target: { provider: string },
  catalog: ProviderCatalogData,
): PermissionCarry {
  if (!source.modeId) return { carried: false, reason: "no_source_mode" };
  const offered = (provider: string, mode: string) => catalog.providers.find(entry => entry.id === provider)?.modes?.some(entry => entry.id === mode) === true;
  // The same provider: the mode is the one the person is already using there.
  if (source.provider === target.provider) return { carried: true, modeId: source.modeId };
  const group = EQUIVALENT_MODES.find(entries => entries.some(entry => entry.provider === source.provider && entry.mode === source.modeId));
  const match = group?.find(entry => entry.provider === target.provider);
  if (!match) return { carried: false, reason: "no_equivalent" };
  return offered(target.provider, match.mode) ? { carried: true, modeId: match.mode } : { carried: false, reason: "unavailable_on_target" };
}
