import {
  BUILTIN_ROLE_IDS,
  isBuiltinRole as isBuiltin,
  rolesConfig,
  type BuiltinRoleId,
  type Candidate,
  type RoleDefinition,
  type RolesConfig,
} from "../shared/roles";
import type { ProviderCatalogData } from "../shared/providers";

export { addCustomRole, removeCustomRole, setCandidates } from "../shared/roles";

/**
 * Built-in roles. An empty candidate list means "no restriction": any provider and model the catalog reports as
 * usable may be considered. No provider or model name is baked in.
 */
const BUILTIN: Record<BuiltinRoleId, Omit<RoleDefinition, "candidates" | "kind">> = {
  orchestrator: { id: "orchestrator", label: "Orchestrator", capabilities: ["plan", "coordinate"] },
  senior_developer: { id: "senior_developer", label: "Senior Developer", capabilities: ["architecture", "implement", "review"] },
  developer: { id: "developer", label: "Developer", capabilities: ["implement"] },
  ui_developer: { id: "ui_developer", label: "UI Developer", capabilities: ["ui", "implement"] },
  reviewer: { id: "reviewer", label: "Reviewer", capabilities: ["review"] },
  qa: { id: "qa", label: "QA", capabilities: ["test"] },
  assistant: { id: "assistant", label: "Assistant", capabilities: ["docs"] },
};

export interface RoleIssue {
  severity: "error" | "warning";
  roleId?: string;
  message: string;
}

/** Built-ins first (editable only in candidates and instructions), then custom roles. Unknown override keys are ignored. */
export function resolveRoles(configInput: RolesConfig): RoleDefinition[] {
  const config = rolesConfig.parse(configInput);
  const builtin = BUILTIN_ROLE_IDS.map((id): RoleDefinition => {
    const override = Object.prototype.hasOwnProperty.call(config.overrides, id) ? config.overrides[id] : undefined;
    const candidates = override?.candidates ?? [];
    return {
      ...BUILTIN[id],
      kind: "builtin",
      candidates,
      ...(override?.instructions ? { instructions: override.instructions } : {}),
      ...(override?.preferOrder && candidates.length > 0 ? { preferOrder: true } : {}),
    };
  });
  // preferOrder only means something for a role that lists candidates.
  const custom = config.custom.map(({ preferOrder, ...role }): RoleDefinition =>
    preferOrder && role.candidates.length > 0 ? { ...role, preferOrder: true } : role
  );
  return [...builtin, ...custom];
}

function candidateIssues(roleId: string, candidates: Candidate[], catalog: ProviderCatalogData | undefined): RoleIssue[] {
  const issues: RoleIssue[] = [];
  const seen = new Set<string>();
  for (const c of candidates) {
    const key = `${c.provider}\u0000${c.model ?? ""}`;
    if (seen.has(key)) issues.push({ severity: "error", roleId, message: `Duplicate candidate ${c.provider}${c.model ? `/${c.model}` : ""}.` });
    seen.add(key);
    if (!catalog) continue;
    const provider = catalog.providers.find((p) => p.id === c.provider);
    if (!provider) {
      issues.push({ severity: "error", roleId, message: `Provider ${c.provider} is not in the catalog.` });
      continue;
    }
    if (!provider.enabled) issues.push({ severity: "error", roleId, message: `Provider ${c.provider} is disabled.` });
    else if (provider.status !== "ready") issues.push({ severity: "warning", roleId, message: `Provider ${c.provider} is ${provider.status}.` });
    if (c.model) {
      const model = provider.models.find((m) => m.id === c.model);
      if (!model) issues.push({ severity: "error", roleId, message: `Model ${c.model} is not offered by ${c.provider}.` });
      else if (!model.selectable) issues.push({ severity: "error", roleId, message: `Model ${c.model} of ${c.provider} is not selectable.` });
    }
  }
  return issues;
}

/**
 * Validates a stored config: shape, id rules (custom roles cannot reuse a built-in id or each other), overrides that
 * target unknown roles, and candidates against the provider catalog. With no catalog only structure is checked.
 */
export function validateRolesConfig(input: unknown, catalog?: ProviderCatalogData): { ok: boolean; issues: RoleIssue[]; roles: RoleDefinition[] } {
  const parsed = rolesConfig.safeParse(input);
  if (!parsed.success) return { ok: false, issues: [{ severity: "error", message: "The roles configuration does not match the schema." }], roles: resolveRoles({}) };
  const config = parsed.data;
  const issues: RoleIssue[] = [];

  const ids = new Set<string>();
  for (const role of config.custom) {
    if (isBuiltin(role.id)) issues.push({ severity: "error", roleId: role.id, message: `${role.id} is a built-in role id.` });
    if (ids.has(role.id)) issues.push({ severity: "error", roleId: role.id, message: `Duplicate custom role ${role.id}.` });
    ids.add(role.id);
    issues.push(...candidateIssues(role.id, role.candidates, catalog));
  }
  for (const [id, override] of Object.entries(config.overrides)) {
    if (!isBuiltin(id) && !ids.has(id)) issues.push({ severity: "error", roleId: id, message: `Override for unknown role ${id}.` });
    issues.push(...candidateIssues(id, override.candidates ?? [], catalog));
  }
  const usable: RolesConfig = {
    custom: config.custom.filter((r, i) => !isBuiltin(r.id) && config.custom.findIndex((x) => x.id === r.id) === i),
    overrides: Object.fromEntries(Object.entries(config.overrides).filter(([id]) => isBuiltin(id) || ids.has(id))),
  };
  return { ok: !issues.some((i) => i.severity === "error"), issues, roles: resolveRoles(usable) };
}
