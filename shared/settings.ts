import { defineSettings } from "@getpaseo/plugin";
import { z } from "zod";
import type { ProviderCatalogData } from "./providers";
import { capability } from "./roles";
import { normalizeProjectKey } from "./project-key";

/**
 * Foundation settings record user preferences. Read-only advice can use them without treating them
 * as authority for routing effects, delegation or Git operations. Provider ids are opaque catalog IDs.
 */
export const PROVIDER_USES = ["primary", "auxiliary", "off"] as const;
export const FUNDINGS = ["subscription", "free", "local", "consumption"] as const;
export const STRATEGIES = ["balanced", "economy", "quality_first", "custom"] as const;
export const MODES = ["review_first", "auto_merge", "smart_review", "autopilot"] as const;
export const WORKFLOWS = ["local_only", "pull_request", "fork", "direct"] as const;
export const REMOTE_AUTHORIZATIONS = ["denied", "per_project"] as const;
/** Modes that act without a human gate; they need an explicit confirmation in the UI. */
export const ELEVATED_MODES = ["auto_merge", "autopilot"] as const;

export const providerUse = z.enum(PROVIDER_USES);
export const funding = z.enum(FUNDINGS);
export const strategy = z.enum(STRATEGIES);
export const workMode = z.enum(MODES);
export const gitWorkflow = z.enum(WORKFLOWS);
export const remoteAuthorization = z.enum(REMOTE_AUTHORIZATIONS);
export const projectKey = z.string().min(1).max(400).refine((value) => [...value].every((character) => character.charCodeAt(0) >= 32), "invalid project key");

const localExecutionTarget = z.strictObject({ provider: z.string().min(1), model: z.string().min(1) });
const normalizedProjectKey = projectKey.refine(value => normalizeProjectKey(value) === value, "project key must be normalized");
export const localExecutionScope = z.strictObject({
  projects: z.array(normalizedProjectKey).min(1).max(20),
  targets: z.array(localExecutionTarget).min(1).max(10),
  roles: z.array(z.string().min(1).max(128)).min(1).max(10)
    .refine(roles => !roles.some(role => ["orchestrator", "senior_developer", "ui_developer"].includes(role)), "role is excluded from local execution policies"),
  capabilities: z.array(capability).min(1).max(8)
    .refine(capabilities => !capabilities.some(item => item === "coordinate" || item === "plan"), "capability is excluded from local execution policies"),
  operations: z.array(z.enum(["read_only", "write_worktree"])).min(1).max(2),
  /** Exact owner-configured paths from which supervised policy proposals may select write targets. */
  writeFiles: z.array(z.string().min(1).max(200)).min(1).max(100).optional(),
  maxBudgetMs: z.number().int().min(60_000).max(900_000),
  maxRuns: z.number().int().min(1).max(100).default(20),
  maxConcurrent: z.literal(1).default(1),
});
export type LocalExecutionScope = z.infer<typeof localExecutionScope>;

export const localExecutionPolicy = z.strictObject({
  mode: z.enum(["ask_per_task", "allow_temporarily", "allow_always", "deny"]).default("ask_per_task"),
  id: z.string().min(1).max(64).optional(),
  scope: localExecutionScope.optional(),
  grantedAt: z.number().int().nonnegative().optional(),
  expiresAt: z.number().int().nonnegative().optional(),
  confirmedAlways: z.literal(true).optional(),
}).superRefine((policy, ctx) => {
  if (policy.mode === "allow_temporarily") {
    if (!policy.id) ctx.addIssue({ code: "custom", path: ["id"], message: "temporary policy needs an id" });
    if (!policy.scope) ctx.addIssue({ code: "custom", path: ["scope"], message: "temporary policy needs a scope" });
    if (policy.grantedAt === undefined) ctx.addIssue({ code: "custom", path: ["grantedAt"], message: "temporary policy needs a grant time" });
    if (policy.expiresAt === undefined) ctx.addIssue({ code: "custom", path: ["expiresAt"], message: "temporary policy needs an expiry" });
    if (policy.grantedAt !== undefined && policy.expiresAt !== undefined &&
        (policy.expiresAt <= policy.grantedAt || policy.expiresAt - policy.grantedAt > 24 * 60 * 60_000)) {
      ctx.addIssue({ code: "custom", path: ["expiresAt"], message: "temporary policy window must be at most 24 hours" });
    }
  }
  if (policy.mode === "allow_always") {
    if (!policy.id) ctx.addIssue({ code: "custom", path: ["id"], message: "always-on policy needs an id" });
    if (!policy.scope) ctx.addIssue({ code: "custom", path: ["scope"], message: "always-on policy needs a scope" });
    if (policy.grantedAt === undefined) ctx.addIssue({ code: "custom", path: ["grantedAt"], message: "always-on policy needs a grant time" });
    if (policy.expiresAt !== undefined) ctx.addIssue({ code: "custom", path: ["expiresAt"], message: "always-on policy cannot expire" });
    if (policy.confirmedAlways !== true) ctx.addIssue({ code: "custom", path: ["confirmedAlways"], message: "always-on policy needs explicit confirmation" });
  }
});
export type LocalExecutionPolicy = z.infer<typeof localExecutionPolicy>;

/**
 * Per provider: how it is used, how it is funded and which models the user authorizes. The order of `models` is the
 * order of preference. Without a list only the provider's default model in Paseo is authorized, never every model it offers.
 */
export const providerSetting = z.strictObject({
  use: providerUse,
  funding,
  models: z.array(z.string().min(1)).max(50).optional(),
  /**
   * Funding of individual models, for providers that serve models funded differently (a provider can offer free, subscription
   * and local models side by side). A model without an entry inherits `funding`. It is a declaration of the user, like
   * `funding`: nothing verifies it.
   */
  modelFunding: z.record(z.string().min(1), funding).refine((all) => Object.keys(all).length <= 50, "too many models").optional(),
  /** Per model id: a loopback URL that answers while the model's own server is running. */
  availability: z.record(z.string().min(1).max(200), z.strictObject({ probeUrl: z.string().max(200).refine(isProbeUrl, "invalid probe URL") })).optional(),
});
export type ProviderSetting = z.infer<typeof providerSetting>;

/** The funding the user declared for one model: its own entry, or the provider's. */
export function modelFundingOf(setting: Pick<ProviderSetting, "funding" | "modelFunding">, modelId: string): Funding {
  return setting.modelFunding && Object.hasOwn(setting.modelFunding, modelId) ? setting.modelFunding[modelId] : setting.funding;
}

/** Whether any declared funding of the provider, its own or of one of its models, is consumption. */
export function declaresConsumption(setting: Pick<ProviderSetting, "funding" | "modelFunding">): boolean {
  return setting.funding === "consumption" || Object.values(setting.modelFunding ?? {}).includes("consumption");
}

/**
 * A probe URL is http or https, on exactly localhost, 127.0.0.1 or [::1], with an explicit port (1-65535), no credentials and
 * no fragment. It is checked on the text, because URL parsing drops default ports and normalizes hosts.
 */
export function isProbeUrl(value: string): boolean {
  if (value.length > 200 || !/^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\]):[1-9][0-9]{0,4}(?:[/?][^\s#\\@]*)?$/.test(value)) return false;
  try {
    const url = new URL(value);
    return Number(url.port) <= 65535 && url.username === "" && url.password === "" && url.hash === "";
  } catch {
    return false;
  }
}

/**
 * Overrides of one project. Only these fields may differ from the global values. Consumption opt-in is not here on
 * purpose: it can never be granted below the global scope. Remote authorization may only tighten (see
 * `resolveSettings`). An elevated mode only counts once the project confirmed it explicitly.
 */
export const projectOverride = z.strictObject({
  strategy: strategy.optional(),
  mode: workMode.optional(),
  git: z.strictObject({ workflow: gitWorkflow.optional() }).optional(),
  remoteAuthorization: remoteAuthorization.optional(),
  elevatedConfirmed: z.boolean().default(false),
});
export type ProjectOverride = z.infer<typeof projectOverride>;

/** Overrides one run (session) is submitted with. A session may change the strategy and the mode, nothing else. */
export const sessionOverride = z.strictObject({ strategy: strategy.optional(), mode: workMode.optional() });
export type SessionOverride = z.infer<typeof sessionOverride>;

/**
 * How long finished runs stay in the plugin's own state directory. Prompts and results never leave the machine;
 * this only bounds how long they stay on it. `resultDays: 0` clears the result text as soon as the run is delivered.
 */
export const retentionPolicy = z.strictObject({
  finishedDays: z.int().min(1).max(3650).default(30),
  resultDays: z.int().min(0).max(3650).default(30),
  maxFinishedRuns: z.int().min(1).max(10_000).default(200),
});
export type RetentionPolicy = z.infer<typeof retentionPolicy>;
export const DEFAULT_RETENTION: RetentionPolicy = { finishedDays: 30, resultDays: 30, maxFinishedRuns: 200 };

export const zelqioSettings = z
  .strictObject({
    onboardingCompleted: z.boolean().default(false),
    providers: z.record(z.string(), providerSetting).default({}),
    /** Explicit, UI-confirmed opt-in. `consumption` funding is only valid while this is true. */
    consumptionOptIn: z.boolean().default(false),
    strategy: strategy.default("balanced"),
    mode: workMode.default("review_first"),
    git: z.strictObject({ workflow: gitWorkflow.default("local_only") }).default({ workflow: "local_only" }),
    /** Publication stays denied until the user configures it; per-project grants live in the policy layers. */
    remoteAuthorization: remoteAuthorization.default("denied"),
    /** Power Management: keep the computer awake only while work is in progress; `suspendOnFinish` is a separate opt-in, off until the user turns it on. */
    power: z.strictObject({ preventSleep: z.boolean().default(false), suspendOnFinish: z.boolean().optional() }).default({ preventSleep: false, suspendOnFinish: false }),
    /** Reasoning level Automatic uses when it cannot see the request (the creation hook gets no prompt). */
    automaticEffort: z.enum(["low", "medium", "high"]).default("medium"),
    /**
     * Let the provider's own automatic permission review (Paseo native mode) handle routine prompts of agents that write
     * in an isolated worktree. It never changes global permissions and never applies to the user's own checkout.
     */
    nativePermissionReview: z.boolean().default(true),
    /** Per-project overrides of strategy, mode, workflow and remote authorization, keyed by `normalizeProjectKey`. */
    projects: z.record(projectKey, projectOverride).refine((all) => Object.keys(all).length <= 200, "too many projects").default({}),
    /** How long finished runs and their results stay on this machine. */
    retention: retentionPolicy.default({ ...DEFAULT_RETENTION }),
    /** Owner-defined local execution policy. The default retains the per-task approval flow. */
    localExecution: localExecutionPolicy.default({ mode: "ask_per_task" }),
  })
  .refine((s) => s.consumptionOptIn || !Object.values(s.providers).some((p) => p.use !== "off" && declaresConsumption(p)), {
    message: "consumption funding requires the explicit consumption opt-in",
    path: ["consumptionOptIn"],
  });

export type ZelqioSettings = z.infer<typeof zelqioSettings>;
export type ProviderUse = z.infer<typeof providerUse>;
export type Funding = z.infer<typeof funding>;

export function defaultSettings(): ZelqioSettings {
  return {
    onboardingCompleted: false,
    providers: {},
    consumptionOptIn: false,
    strategy: "balanced",
    mode: "review_first",
    git: { workflow: "local_only" },
    remoteAuthorization: "denied",
    power: { preventSleep: false, suspendOnFinish: false },
    automaticEffort: "medium",
    nativePermissionReview: true,
    projects: {},
    retention: { ...DEFAULT_RETENTION },
    localExecution: { mode: "ask_per_task" },
  };
}

/** Version 1 is the first stored shape, so there is nothing to convert yet; unknown shapes fall back to defaults. */
export function migrateSettings(values: unknown, fromVersion: number): unknown {
  if (fromVersion === 1 && typeof values === "object" && values !== null && !Array.isArray(values)) return values;
  return defaultSettings();
}

export const SETTINGS_ID = "general";

export const zelqioSettingsDefinition = defineSettings({
  id: SETTINGS_ID,
  scope: "host",
  version: 1,
  schema: zelqioSettings,
  migrate: migrateSettings,
});

export type IssueCode =
  | "no_provider"
  | "no_primary"
  | "provider_missing"
  | "provider_not_ready"
  | "provider_disabled"
  | "consumption_requires_opt_in"
  | "remote_denied"
  | "mode_effect_inactive";

export interface SettingsIssue {
  code: IssueCode;
  severity: "error" | "warning";
  /** Provider id for provider-scoped issues. */
  provider?: string;
}

export function isElevatedMode(mode: ZelqioSettings["mode"]): boolean {
  return (ELEVATED_MODES as readonly string[]).includes(mode);
}

/**
 * Validates settings against the live catalog. A provider that vanished or is not ready is flagged and left in
 * place: it is never replaced by another provider, and never by a paid (consumption) one.
 * Provider coverage is only required once onboarding is being completed.
 */
export function validateSettings(settings: ZelqioSettings, catalog: ProviderCatalogData): SettingsIssue[] {
  const issues: SettingsIssue[] = [];
  const selected = Object.entries(settings.providers).filter(([, p]) => p.use !== "off");
  const byId = new Map(catalog.providers.map((p) => [p.id, p]));

  for (const [id, p] of selected) {
    const entry = byId.get(id);
    if (!entry) issues.push({ code: "provider_missing", severity: "error", provider: id });
    else if (!entry.enabled) issues.push({ code: "provider_disabled", severity: "error", provider: id });
    else if (entry.status !== "ready") issues.push({ code: "provider_not_ready", severity: "error", provider: id });
    if (declaresConsumption(p) && !settings.consumptionOptIn) {
      issues.push({ code: "consumption_requires_opt_in", severity: "error", provider: id });
    }
  }
  if (settings.onboardingCompleted) {
    if (selected.length === 0) issues.push({ code: "no_provider", severity: "error" });
    else if (!selected.some(([, p]) => p.use === "primary")) issues.push({ code: "no_primary", severity: "error" });
  }

  const remoteWorkflow = settings.git.workflow !== "local_only";
  if (remoteWorkflow && settings.remoteAuthorization === "denied") issues.push({ code: "remote_denied", severity: "warning" });
  if (isElevatedMode(settings.mode) && (!remoteWorkflow || settings.remoteAuthorization === "denied")) {
    issues.push({ code: "mode_effect_inactive", severity: "warning" });
  }
  return issues;
}

/** Choices that need an explicit confirmation before they can be saved: elevated modes and consumption. */
export function elevatedChoices(settings: ZelqioSettings): Array<"auto_merge" | "autopilot" | "consumption"> {
  const out: Array<"auto_merge" | "autopilot" | "consumption"> = [];
  if (settings.mode === "auto_merge" || settings.mode === "autopilot") out.push(settings.mode);
  if (Object.values(settings.providers).some((p) => p.use !== "off" && declaresConsumption(p))) out.push("consumption");
  return out;
}

export interface SettingsSummary {
  providers: Array<{ id: string; label: string; use: Exclude<ProviderUse, "off">; funding: Funding; usable: boolean }>;
  strategy: ZelqioSettings["strategy"];
  mode: ZelqioSettings["mode"];
  workflow: ZelqioSettings["git"]["workflow"];
  remoteAuthorization: ZelqioSettings["remoteAuthorization"];
  elevated: ReturnType<typeof elevatedChoices>;
  /** Always false in Foundation: the summary describes intent, not active behaviour. */
  effectsActive: false;
  issues: SettingsIssue[];
}

export function buildSummary(settings: ZelqioSettings, catalog: ProviderCatalogData): SettingsSummary {
  const byId = new Map(catalog.providers.map((p) => [p.id, p]));
  return {
    providers: Object.entries(settings.providers)
      .filter(([, p]) => p.use !== "off")
      .map(([id, p]) => {
        const entry = byId.get(id);
        return {
          id,
          label: entry?.label ?? id,
          use: p.use as Exclude<ProviderUse, "off">,
          funding: p.funding,
          usable: entry !== undefined && entry.enabled && entry.status === "ready",
        };
      }),
    strategy: settings.strategy,
    mode: settings.mode,
    workflow: settings.git.workflow,
    remoteAuthorization: settings.remoteAuthorization,
    elevated: elevatedChoices(settings),
    effectsActive: false,
    issues: validateSettings(settings, catalog),
  };
}

export function hasErrors(issues: SettingsIssue[]): boolean {
  return issues.some((i) => i.severity === "error");
}
