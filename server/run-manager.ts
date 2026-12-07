import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ZelqioError } from "../shared/errors";
import type { ProviderCatalogData } from "../shared/providers";
import type { RolesConfig } from "../shared/roles";
import { runsState, type RunReview, type RunGitPlan, type RunLocalAuthorization, type RunRecord, type RunsState } from "../shared/runs";
import { deriveSessionState, type SessionState } from "../shared/session-state";
import { normalizeProjectKey, recordedValues, resolveSettings, settingsForRun } from "../shared/scoped-settings";
import { modelFundingOf, type SessionOverride, type ZelqioSettings } from "../shared/settings";
import type { UsageSnapshot } from "../shared/usage";
import type { AttemptJournal } from "./attempt-journal";
import { chooseEffort, estimateComplexity } from "./effort";
import type { ProviderExhaustion } from "./provider-exhaustion";
import type { GitDelivery } from "./git-delivery";
import { deriveModelFacts, providerQuotas } from "./model-facts";
import type { ModelAvailability } from "./local-availability";
import { classifyFailure, limitFromReply, redactSecrets } from "./quota-signal";
import { coordinationToolsAvailable, type DaemonToolsView } from "./coordination-tools";
import type { ToolCall } from "./delegation-tools";
import { resolveRoles } from "./roles";
import { heldForOwner, localGrant, localScopeDigest, LOCAL_AUTHORIZATION_TTL_MS, MAX_OPEN_LOCAL_PROPOSALS } from "./local-authorization";
import { checkLocalPolicyPaths, localPolicyRevision, resolveLocalPolicy, type LocalPolicyUsage } from "./local-policy";
import { route, type RoutingTarget } from "./router";
import type { VersionedStore } from "./store";
import { evaluateCoordinatorAuthority, runLease, type AuthorityVerdict } from "./coordinator-authority";
import { validateWorkEnvironment, type EnvironmentVerdict } from "./work-environment";
import { classifyCoordinator, planAgentLoss, planProbeFailure, type SessionObservation } from "./watchdog";
import { compileTaskGraph } from "./task-graph";
import { preferIndependent, reviewIsIndependent } from "./independent-review";

/** What a coordinator (or the owner) can read about the authority of a root run. */
export interface AuthorityReport {
  verdict: AuthorityVerdict;
  run: { id: string; status: RunRecord["status"]; epoch: number; provider: string | null; model: string | null } | null;
  environment: EnvironmentVerdict | null;
}

/** Consecutive unverified checks after which a person is asked to look at a run that keeps waiting. */
const MAX_UNVERIFIED_CHECKS = 6;

export interface AgentSnapshot {
  id: string;
  /** Provider, model and provider session as Paseo reports them now. Absent when the source cannot say. */
  provider?: string;
  model?: string;
  sessionId?: string;
  status: "initializing" | "idle" | "running" | "error" | "closed";
  lastError: string | null;
  pendingPermissions: number;
  archived: boolean;
  /** Paseo has a persisted session that can be reopened for this agent. */
  restorable: boolean;
  /** The native turn in progress, when Paseo reports one. */
  activeTurnId?: string | null;
  /** When the user last wrote to the agent, in epoch milliseconds. Used to notice that a person took over. */
  lastUserMessageAt: number | null;
  /** When Paseo last updated the agent, in epoch milliseconds. Absent when the source cannot say. */
  updatedAt?: number | null;
  /** When the turn in progress started, in epoch milliseconds. */
  turnStartedAt?: number | null;
}

/** Consecutive ambiguous create failures under one attempt key after which the run is failed. */
export const MAX_AMBIGUOUS_CREATES = 3;

/**
 * Whether a failed agent creation may still have produced an agent.
 * - "definite": the request was refused or never reached Paseo (the worktree could not be prepared, the daemon answered
 *   with a refusal, the request was invalid, not found, disabled or not authenticated). No agent exists; the run fails.
 * - "ambiguous": anything else, for example a timeout or a lost connection after the request was sent. Paseo may have
 *   created the agent under the idempotency key, so the run stays recoverable and the same key is requested again.
 */
export function classifyCreateFailure(error: unknown, phase: "worktree" | "agent"): "definite" | "ambiguous" {
  if (phase === "worktree") return "definite";
  if (error instanceof ZelqioError) return error.code === "invalid_input" || error.code === "not_found" || error.code === "disabled" ? "definite" : "ambiguous";
  const name = error instanceof Error ? error.name : "";
  return name === "DaemonRpcError" || name === "DaemonAuthenticationError" ? "definite" : "ambiguous";
}

/** The provider's own automatic permission review, when it offers one. Never a mode that skips permission prompts. */
export function nativeReviewMode(modes: Array<{ id: string }>): string | undefined {
  return ["auto", "auto-review"].find(id => modes.some(mode => mode.id === id));
}

export interface CreateAgentInput {
  /** Native Paseo idempotency key: repeating the call with the same key returns the same agent. */
  key: string;
  provider: string;
  model: string;
  cwd: string;
  prompt: string;
  title: string;
  metadata: Record<string, string>;
  /** Paseo agent that delegated this one, so the native parent relation is recorded. */
  parentAgentId?: string;
  /** Reasoning level chosen for the model, when it has recognizable levels. */
  thinkingOptionId?: string;
  /** Native permission mode of the provider (for example its automatic review), when one is chosen. */
  modeId?: string;
  workspaceId?: string;
}

/** The part of Paseo the manager uses. The real implementation wraps the SDK; tests use a fake. */
export interface AgentPort {
  create(input: CreateAgentInput): Promise<{ id: string }>;
  /** Only implement for a verified runtime enforcing file/tool isolation, no external effects or subagents,
   * and the time budget. It must call authorize at the dispatch boundary and launch only if it returns bounds. */
  createPolicyAgent?(input: CreateAgentInput, authorize: () => Promise<{
    operations: RunLocalAuthorization["operations"]; files: string[]; launchBefore: number; budgetMs: number;
  } | null>): Promise<{ id: string } | null>;
  snapshot(agentId: string): Promise<AgentSnapshot | null>;
  send(agentId: string, text: string, messageId: string): Promise<void>;
  stop(agentId: string): Promise<void>;
  /** The final answer of the latest turn, if any. */
  /** The last assistant message; with a turn id, only that turn's (null when that turn said nothing). */
  lastReply(agentId: string, turnId?: string): Promise<string | null>;
  /**
   * What Paseo's timeline holds for one turn. `known` is false when no entry carries that turn id (the turn cannot be
   * attributed); `request` and `reply` are null when absent or ambiguous. Never guessed from another turn.
   */
  readTurn?(agentId: string, turnId: string): Promise<{ known: boolean; request: string | null; reply: string | null }>;
  /**
   * Whether `later` began after `earlier` in the agent's own timeline, read once so both are ordered by the same page.
   * Null when either turn is not in it: the order is then unknown.
   */
  turnFollows?(agentId: string, earlier: string, later: string): Promise<boolean | null>;
  /** A short transcript tail used to brief a replacement agent. */
  recentActivity(agentId: string): Promise<string>;
  /** Zelqio tools whose last call in the agent's final turn failed. Optional: absent means it cannot be told. */
  failedTools?(agentId: string): Promise<string[]>;
  /** The first message the user sent to the agent, used when an agent created natively is adopted. */
  firstUserMessage(agentId: string): Promise<string | null>;
  /** Create an empty native workspace so Git can verify placement before the provider starts. */
  createWorktree?(input: RunGitPlan & { key: string }): Promise<{ cwd: string; workspaceId: string }>;
  worktreeInactive?(workspaceId: string, cwd: string, owners: readonly string[]): Promise<boolean>;
  /**
   * Messages waiting in the agent's own queue. Null when the host or runtime cannot read queues or the read failed:
   * unknown is never treated as an empty queue. Optional: absent means queues are not consulted.
   */
  queue?(agentId: string): Promise<{ depth: number; held: boolean } | null>;
  /** Reopens the provider session of a closed agent. Optional: absent means a closed agent can only be replaced. */
  reopen?(agentId: string): Promise<void>;
}

/** Stands in for the request of an adopted agent until its first message can be read. */
export const ADOPTED_PROMPT = "Continue the task described in the previous agent's conversation.";

export interface RunManagerDeps {
  port: AgentPort;
  store: VersionedStore<RunsState>;
  attempts: AttemptJournal;
  localPolicyUsage?: LocalPolicyUsage;
  /** Providers found exhausted by earlier runs, so a new run does not start on one. Optional. */
  exhaustion?: ProviderExhaustion;
  /** Probes the servers of local models that configure a probe URL. Absent: every model's availability is unknown. */
  availability?: ModelAvailability;
  git?: GitDelivery;
  readCatalog(): Promise<ProviderCatalogData>;
  readUsage(): Promise<UsageSnapshot | null>;
  readSettings(): Promise<ZelqioSettings | null>;
  /** The user's role edits and custom roles. Built-in roles apply when absent. */
  readRoles?(): Promise<RolesConfig>;
  /**
   * The owner's daemon policy for the tools agents receive (read-only). When provided, a root coordinator is selected,
   * replaced or confirmed only on a provider whose coordination tools are confirmed available now; null means the
   * policy could not be read, which never counts as available. Absent: the check is not wired (tests).
   */
  readTools?(): Promise<DaemonToolsView | null>;
  clock?: () => number;
  /** Runs that may be active at once. The rest wait in the queue. */
  maxConcurrent?: number;
  /** Agents one run may use before it stops reassigning. */
  maxAttempts?: number;
  /** How long to wait when a provider reports a limit without saying when it ends. */
  defaultWaitMs?: number;
  /** How soon to look again when Paseo has not yet reported recovered quota. */
  recheckMs?: number;
  /** How long a running agent may go without any update before the run is flagged as stalled. Zero turns it off. */
  stallMs?: number;
  /** How long a coordinator lease stays valid without a heartbeat. Defaults to 15 minutes. */
  leaseMs?: number;
}

const MAX_REPLY = 6000;
/** Capabilities whose agents edit files. Two of them never share a working directory at the same time. */
const WRITERS = new Set<RunRecord["capability"]>(["implement", "architecture", "ui", "docs", "test", "coordinate"]);
/** A run that edits files. A read-only local run never does, whatever its capability. */
const writes = (run: RunRecord): boolean => WRITERS.has(run.capability) && run.local?.operations !== "read_only";
const sameTarget = (a: RoutingTarget, b: RoutingTarget): boolean => a.provider === b.provider && a.model === b.model;
/**
 * A native session runs under the permissions its owner chose in Paseo, which the native contract exposes only as an
 * opaque mode id, never as the effective options, sandbox or approval flow. A replacement agent cannot be shown to hold
 * the same or less authorization, so a native coordination is never handed to another agent automatically.
 */
const NATIVE_PERMISSIONS_NOTE = "handoff withheld: the permissions of a native session cannot be reproduced on a replacement";
/**
 * Whether a run follows a session created natively in Paseo, whatever version of the record it is: the flag set at
 * adoption, the coordination id, or (records written before both existed) the adoption entry of its history.
 * Every path that could start another agent for such a run (launch, recovery, resume, a persisted target) asks this.
 */
export const isNativeRun = (run: RunRecord): boolean => run.native === true || run.coordinationId !== undefined
  || run.history.some(event => event.kind === "started" && event.note === "adopted");
/**
 * Where a run came from, as far as its record proves it. A run Zelqio Flow created is queued first; a native one starts
 * adopted. History is bounded, so an older record may prove neither: its provenance is uncertain and it is treated like a
 * native run wherever another agent could be started for it (nothing is created, recorded targets are dropped).
 */
export const originOf = (run: RunRecord): "native" | "zelqio" | "uncertain" => isNativeRun(run) ? "native"
  : run.origin === "zelqio" || run.history.some(event => event.kind === "queued") ? "zelqio" : "uncertain";
/** Only a run Zelqio Flow provably created may be given another agent (a handoff, a replacement, a persisted target). */
const replaceable = (run: RunRecord): boolean => originOf(run) === "zelqio";
const UNCERTAIN_NOTE = "handoff withheld: the origin of this run cannot be proven from its record";
const bindingOf = (current: NonNullable<RunRecord["current"]>) => ({ provider: current.provider, model: current.model, sessionId: current.sessionId ?? null });
/** A root whose plan is the integration target prepared for its writers (not the delivery of its own checkout). */
const isIntegrationTarget = (run: RunRecord): boolean => run.gitPlan?.workspaceId?.startsWith("integration-") === true;
const withheldNote = (run: RunRecord): string => (originOf(run) === "uncertain" ? UNCERTAIN_NOTE : NATIVE_PERMISSIONS_NOTE);
const UNVERIFIED_RESULT = "The agent finished, but its reply for this turn could not be attributed to it, so no result is recorded.";
const LOCAL_RESTRICTED = "The task is restricted to local inference and no authorization remains.";
const TERMINAL = new Set<RunRecord["status"]>(["delivered", "failed", "cancelled"]);

/**
 * The root run of an agent: the live one, else the most recent. An agent that coordinates several turns of one
 * conversation has one run per admitted turn chain link, and only the last can be live.
 */
export function rootRunOf<T extends RunRecord>(runs: readonly T[], agentId: string): T | undefined {
  const own = runs.filter(run => run.parentRunId === null && run.current?.agentId === agentId);
  return own.find(run => !TERMINAL.has(run.status)) ?? own.reduce<T | undefined>((latest, run) => (!latest || run.createdAt >= latest.createdAt ? run : latest), undefined);
}

/** The runs of one logical coordination, oldest first. A run without a coordination id is a chain of its own. */
/** The delegated tasks of a whole coordination, whichever of its runs delegated them: they outlive the turn that created them. */
export function coordinationChildren<T extends RunRecord>(runs: readonly T[], run: RunRecord): T[] {
  const ids = new Set(coordinationChain(runs, run).map(entry => entry.id));
  return runs.filter(entry => entry.parentRunId !== null && ids.has(entry.parentRunId));
}

export function coordinationChain<T extends RunRecord>(runs: readonly T[], run: RunRecord): T[] {
  const id = run.coordinationId ?? run.id;
  return runs.filter(entry => entry.parentRunId === null && (entry.coordinationId ?? entry.id) === id).sort((a, b) => a.createdAt - b.createdAt);
}
/** Every provider and model an agent of this run ever ran on, from its recorded history and its current agent. */
function targetsOf(run: RunRecord): Array<{ provider: string; model: string }> {
  const found = new Map<string, { provider: string; model: string }>();
  const add = (provider?: string, model?: string) => { if (provider && model) found.set(`${provider}/${model}`, { provider, model }); };
  for (const event of run.history) if (event.kind !== "queued" && event.kind !== "cancelled") add(event.provider, event.model);
  add(run.current?.provider, run.current?.model);
  return [...found.values()];
}

/** The authors of a candidate, and whether the evidence about them is complete: a run without any recorded target, or a history at its bound, may hide one. */
function provenanceOf(runs: readonly RunRecord[]): { authors: Array<{ provider: string; model: string }>; complete: boolean } {
  const authors = new Map<string, { provider: string; model: string }>();
  let complete = runs.length > 0;
  for (const run of runs) {
    const targets = targetsOf(run);
    if (targets.length === 0 || run.history.length >= MAX_HISTORY) complete = false;
    for (const target of targets) authors.set(`${target.provider}/${target.model}`, target);
  }
  return { authors: [...authors.values()], complete };
}
const MAX_CHILDREN = 8;
const MAX_HISTORY = 200;
const DEFAULT_STALL_MS = 45 * 60_000;
const DEFAULT_LEASE_MS = 15 * 60_000;
/** A closed session is reopened once per attempt; a reopen has this long to show before the agent is replaced. */
const LOSS_LIMITS = { maxReopens: 1, reopenSettleMs: 60_000 };
/** Reads of Paseo that fail after the lease expired: counted with a backoff, never a reason to replace anyone. */
const PROBE_LIMITS = { maxFailures: 5, initialDelayMs: 30_000, maxDelayMs: 5 * 60_000 };

function clip(text: string | null | undefined, size: number): string | null {
  if (!text) return null;
  return text.length > size ? `${text.slice(0, size)}…` : text;
}

function handoffPrompt(run: RunRecord, activity: string, reason = "its provider reached a usage limit"): string {
  return [
    `You are continuing a task that another agent could not finish because ${reason}.`,
    "Inspect the current state of the workspace first and do not redo work that is already done.",
    "",
    "Original task:",
    redactSecrets(run.prompt),
    "",
    "Recent activity of the previous agent (may be incomplete):",
    redactSecrets(activity) || "(not available)",
  ].join("\n");
}

function childReport(children: RunRecord[]): string {
  const lines = children.map(child => {
    const label = child.title ?? clip(child.prompt, 60) ?? child.id;
    const body = child.status === "delivered" ? clip(child.result, 1500) ?? "(no message)"
      : child.status === "failed" ? `failed: ${child.error ?? "unknown error"}` : child.status;
    return `- ${label} [${child.status}]: ${body}`;
  });
  return ["The delegated tasks finished. Review their results and finish the work.", ...lines].join("\n");
}

/** A bounded record of what the router actually decided: strategy, candidates kept and exclusion reasons by count. Nothing is inferred when the target was not routed. */
export function routeNote(decision: { selected?: unknown; ranked?: unknown[]; excluded?: Array<{ reason: string }>; strategy?: string }, grant?: unknown): string | undefined {
  if (grant) return "route: owner-approved target";
  if (!decision.ranked || !decision.excluded) return "route: not recorded";
  const counts = new Map<string, number>();
  for (const entry of decision.excluded) counts.set(entry.reason, (counts.get(entry.reason) ?? 0) + 1);
  const excluded = [...counts].sort(([a], [b]) => (a < b ? -1 : 1)).map(([reason, count]) => `${reason}:${count}`).join(",");
  return `route: strategy=${decision.strategy ?? "unknown"}; ranked=${decision.ranked.length}; excluded=${excluded || "none"}`.slice(0, 300);
}

/**
 * Coordinates one request across native Paseo agents: it picks an authorized model, lets Paseo run the agent, and
 * reacts to the outcome. When a provider reaches its limit it keeps the work, then either hands it to another
 * authorized provider or waits for the quota Paseo reports to recover and resumes the same agent.
 * It uses the user's own provider settings and Paseo's quota reports; it never changes accounts, enables credits or
 * verifies billing.
 */
export class RunManager {
  private readonly clock: () => number;
  private readonly maxConcurrent: number;
  private readonly maxAttempts: number;
  private readonly defaultWaitMs: number;
  private readonly recheckMs: number;
  private readonly stallMs: number;
  private readonly leaseMs: number;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: RunManagerDeps) {
    this.clock = deps.clock ?? Date.now;
    this.maxConcurrent = deps.maxConcurrent ?? 3;
    this.maxAttempts = deps.maxAttempts ?? 5;
    this.defaultWaitMs = deps.defaultWaitMs ?? 30 * 60_000;
    this.recheckMs = deps.recheckMs ?? 5 * 60_000;
    this.stallMs = deps.stallMs ?? DEFAULT_STALL_MS;
    this.leaseMs = Math.max(1, deps.leaseMs ?? DEFAULT_LEASE_MS);
  }

  /** Runs every mutation one at a time so a run is never processed twice at once. */
  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const next = this.chain.then(work, work);
    this.chain = next.catch(() => undefined);
    return next;
  }

  /** True while any run is running or waiting for a quota that is expected to come back. */
  async hasWork(): Promise<boolean> {
    return (await this.list()).some(run => run.status === "running" || run.status === "waiting_quota");
  }

  list(): Promise<RunRecord[]> {
    return this.deps.store.update(state => ({ result: state.runs }));
  }

  /** Reads the runs without the write-checking path, for a query that must change nothing. */
  private async storedRuns(): Promise<RunRecord[]> {
    return (await this.deps.store.snapshot()).runs;
  }

  /** Runs a maintenance step (retention, deleting local state) between the mutations of this manager, never during one. */
  maintain<T>(work: () => Promise<T>): Promise<T> {
    return this.exclusive(work);
  }

  submit(input: { prompt: string; cwd: string; title?: string; role?: string; capability?: RunRecord["capability"]; complexity?: RunRecord["complexity"] } & SessionOverride): Promise<RunRecord> {
    return this.exclusive(async () => {
      const run = this.queuedRun(input);
      if (!resolveRoles(await this.roles()).some(role => role.id === run.role)) throw new ZelqioError("invalid_input", `Unknown role: ${run.role}`);
      await this.save(run, true);
      await this.startQueued();
      return (await this.find(run.id)) ?? run;
    });
  }

  private queuedRun(input: { prompt: string; cwd: string; title?: string; role?: string; capability?: RunRecord["capability"]; complexity?: RunRecord["complexity"] } & SessionOverride): RunRecord {
      const now = this.clock();
      const overrides = input.strategy || input.mode ? { ...(input.strategy ? { strategy: input.strategy } : {}), ...(input.mode ? { mode: input.mode } : {}) } : undefined;
      return {
        id: `run-${randomUUID()}`,
        prompt: input.prompt,
        role: input.role ?? "developer",
        capability: input.capability ?? "implement",
        complexity: input.complexity ?? null,
        cwd: input.cwd,
        status: "queued",
        current: null,
        attempts: 0,
        suspended: {},
        resumeAt: null,
        pending: null,
        handledError: null,
        userBaseline: null,
        title: input.title ?? clip(input.prompt.split(/\r?\n/, 1)[0], 100),
        parentRunId: null,
        projectKey: normalizeProjectKey(input.cwd),
        ...(overrides ? { overrides } : {}),
        dependsOn: [],
        reported: false, outcome: null,
        attention: false,
        result: null,
        error: null,
        origin: "zelqio",
        history: [{ at: now, kind: "queued" }],
        createdAt: now,
        updatedAt: now,
      };
  }

  /**
   * Proposes ONE task for a local-inference model (generic: nothing here names a model or an engine). The task always
   * gets an individual grant; without a matching standing policy it stays held for the owner's decision.
   */
  proposeLocal(input: {
    title: string; prompt: string; cwd: string; role: string; capability: RunRecord["capability"]; complexity?: RunRecord["complexity"];
    target: RoutingTarget; operations: RunLocalAuthorization["operations"]; budgetMs: number; objective: string; acceptance: string;
    files?: string[]; localOnly?: boolean;
  }): Promise<RunRecord> {
    return this.exclusive(async () => {
      const refuse = (message: string) => new ZelqioError("invalid_input", message);
      if (input.capability === "coordinate" || input.capability === "plan") throw refuse("A local run is never a coordinator or a planner.");
      if (input.operations === "write_worktree" && !WRITERS.has(input.capability)) throw refuse("Writing in a worktree needs a capability that edits files.");
      const ctx = await this.context();
      const role = resolveRoles(ctx.roles).find(entry => entry.id === input.role);
      if (!role) throw refuse(`Unknown role: ${input.role}`);
      if (role.kind === "builtin" && ["orchestrator", "senior_developer", "ui_developer"].includes(role.id)) throw refuse("This role never runs on a local model.");
      if (!role.capabilities.includes(input.capability)) throw refuse(`Role ${input.role} cannot take a ${input.capability} task.`);
      const provider = ctx.catalog.providers.find(entry => entry.id === input.target.provider);
      const setting = Object.hasOwn(ctx.settings.providers, input.target.provider) ? ctx.settings.providers[input.target.provider] : undefined;
      const model = provider?.models.find(entry => entry.id === input.target.model);
      if (!provider || !model || !setting || setting.use === "off" || !provider.enabled || provider.status !== "ready" || !model.selectable) {
        throw refuse("The target is not an authorized model of the catalog.");
      }
      if (!(setting.models ? setting.models.includes(model.id) : model.isDefault)) throw refuse("The model is not authorized in the settings.");
      if (modelFundingOf(setting, model.id) !== "local") throw refuse("The model is not declared as local inference.");
      if (role.candidates.length > 0 && !role.candidates.some(entry => entry.provider === provider.id && (entry.model === undefined || entry.model === model.id))) {
        throw refuse("The target is outside the role's candidates.");
      }
      // Read-only is enforced by the provider's own plan mode, never by the text of the prompt.
      if (input.operations === "read_only" && !provider.modes.some(mode => mode.id === "plan")) throw refuse("The provider offers no read-only (plan) mode.");
      await this.expireLocal();
      const runs = await this.list();
      const now = this.clock();
      const latest = await this.deps.readSettings();
      if (!latest) throw refuse("Zelqio settings are unavailable.");
      const policy = resolveLocalPolicy(latest, input, this.clock(), { runsGranted: 0 });
      if (policy.decision === "deny") throw refuse(policy.reason);
      const automatic = policy.decision === "auto" && !!this.deps.port.createPolicyAgent &&
        await checkLocalPolicyPaths(input.cwd, input.files) &&
        await this.deps.localPolicyUsage?.reserve(policy.policyId, latest.localExecution.scope!.maxRuns).catch(() => false) === true;
      if (!automatic && runs.filter(run => !TERMINAL.has(run.status) && heldForOwner(run)).length >= MAX_OPEN_LOCAL_PROPOSALS) {
        throw refuse("Too many open local proposals.");
      }
      const base = this.queuedRun({ prompt: input.prompt, cwd: input.cwd, title: input.title, role: input.role, capability: input.capability, complexity: input.complexity });
      const local: RunLocalAuthorization = {
        id: `local-${randomUUID()}`, state: automatic ? "approved" : "proposed", target: { provider: input.target.provider, model: input.target.model },
        operations: input.operations, budgetMs: input.budgetMs, localOnly: policy.decision === "auto" || (input.localOnly ?? false), scopeDigest: "",
        objective: input.objective, acceptance: input.acceptance, ...(input.files ? { files: input.files } : {}),
        proposedAt: now, expiresAt: Math.min(now + LOCAL_AUTHORIZATION_TTL_MS, automatic ? policy.expiresAt ?? Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER),
        ...(automatic ? { decidedAt: now, decidedBy: "policy" as const, policyId: policy.policyId,
          policyRevision: localPolicyRevision(latest.localExecution) } : {}),
      };
      local.scopeDigest = localScopeDigest(base, local);
      const run = { ...base, local };
      await this.save(run, true);
      if (automatic) await this.startQueued();
      return (await this.find(run.id)) ?? run;
    });
  }

  /** The owner's decision on a proposal. Rejecting or postponing never marks the model or its provider. */
  decideLocal(input: { runId: string; proposalId: string; scopeDigest: string; outcome: "approved" | "rejected" | "postponed" }): Promise<RunRecord> {
    return this.exclusive(async () => {
      const run = await this.find(input.runId);
      const local = run?.local;
      if (!run || !local || local.id !== input.proposalId) throw new ZelqioError("not_found", "Proposal not found.");
      const refuse = (message: string) => new ZelqioError("invalid_input", message);
      if (run.status !== "queued" || !heldForOwner(run)) throw refuse("The proposal is not waiting for a decision.");
      // The owner decides on what was shown: the digest echoed back must be the one of the proposal.
      if (input.scopeDigest !== local.scopeDigest) throw refuse("The decision does not match the proposal.");
      const now = this.clock();
      if (now >= local.expiresAt) {
        await this.releaseLocal(run, "expired");
        throw refuse("The proposal expired.");
      }
      if (input.outcome === "postponed") {
        await this.save(this.note({ ...run, local: { ...local, state: "postponed" } }, "queued", { note: "local authorization postponed" }));
      } else if (input.outcome === "rejected") {
        await this.releaseLocal(run, "rejected");
        await this.startQueued();
      } else {
        if ((await this.deps.readSettings())?.localExecution.mode === "deny") throw refuse("Local execution is denied by the owner policy.");
        if (localScopeDigest(run, local) !== local.scopeDigest) throw refuse("The task no longer matches what was proposed.");
        await this.save(this.note({ ...run, local: { ...local, state: "approved", decidedAt: now, decidedBy: "owner", expiresAt: now + LOCAL_AUTHORIZATION_TTL_MS } }, "queued", { note: "local authorization approved" }));
        await this.startQueued();
      }
      return (await this.find(run.id)) ?? run;
    });
  }

  /** The proposal ends without use (rejected or expired). A local-only run is cancelled; any other run goes on with normal routing, local excluded. */
  private async releaseLocal(run: RunRecord, state: "rejected" | "expired"): Promise<void> {
    const local = run.local!;
    const released = { ...run, local: { ...local, state, ...(state === "rejected" ? { decidedAt: this.clock(), decidedBy: "owner" as const } : {}) } };
    const note = `local authorization ${state}`;
    if (local.localOnly) await this.stopRun(released, note);
    else await this.save(this.note(released, "queued", { note }));
  }

  /** Proposals and approvals that nobody used in time end here; nothing is ever approved by waiting. */
  private async expireLocal(policyOnly = false): Promise<void> {
    const runs = await this.list();
    const approved = runs.filter(run => run.status === "queued" && run.local?.state === "approved");
    const settings = approved.length ? await this.deps.readSettings().catch(() => null) : null;
    const now = this.clock();
    for (const run of runs) {
      const local = run.local;
      if (!local) continue;
      if (run.status === "queued" && local.state === "approved") {
        if (settings?.localExecution.mode === "deny" ||
            (local.policyId && (!this.deps.port.createPolicyAgent || !settings || !localGrant(run, now, settings)))) {
          await this.stopRun({ ...run, local: { ...local, state: "expired" } }, "local authorization unavailable");
          continue;
        }
      }
      if (policyOnly) continue;
      if (run.status === "queued" && now >= local.expiresAt && (heldForOwner(run) || local.state === "approved")) {
        await this.releaseLocal(run, "expired");
      }
    }
  }

  /**
   * Brings an agent that Paseo already created (for example from the native New Agent screen with Automatic on) under
   * the same coordination as a submitted request: its limits are handled, its answer is delivered. It admits only the
   * first run of an agent, from the native creation event; later turns go through `admitTurn`. A native Automatic root
   * is a coordinator, and its run records the coordination role and capability it was routed with.
   */
  adopt(input: { agentId: string; provider: string; model: string; cwd: string; prompt?: string; role?: string }): Promise<RunRecord> {
    return this.exclusive(async () => {
      const existing = rootRunOf(await this.list(), input.agentId);
      if (existing) return existing;
      const id = `run-${randomUUID()}`;
      const admitted = await this.admit(id, { ...input, prompt: input.prompt ?? (await this.deps.port.firstUserMessage(input.agentId).catch(() => null)) ?? ADOPTED_PROMPT },
        { coordinationId: id });
      // Another admission of the same agent won inside the store transaction: that one is the agent's run.
      return admitted ?? rootRunOf(await this.list(), input.agentId)!;
    });
  }

  /** Writes a native root's run and its attempt reservation together: a failed write never leaves the reservation behind. */
  private async admit(
    id: string,
    input: { agentId: string; provider: string; model: string; cwd: string; prompt: string; role?: string },
    extra: Pick<RunRecord, "coordinationId"> & Partial<Pick<RunRecord, "title" | "overrides" | "turns">>,
  ): Promise<RunRecord | null> {
    const now = this.clock();
    // The checkout stays where Paseo put it. Its state now is the baseline that tells the run's changes from others.
    const adopted = (await this.deps.git?.baseline(input.cwd)) ?? undefined;
    const global = await this.deps.readSettings().catch(() => null);
    // A model declared as local inference is never adopted as a managed run: running it takes the owner's own per-task authorization.
    const declared = global && Object.hasOwn(global.providers, input.provider) ? global.providers[input.provider] : undefined;
    if (declared && modelFundingOf(declared, input.model) === "local") throw new ZelqioError("invalid_input", "A local model is not adopted.");
    const run: RunRecord = {
      id, prompt: clip(input.prompt, 20_000) ?? ADOPTED_PROMPT, role: input.role ?? "orchestrator", capability: "coordinate", complexity: null, cwd: input.cwd,
      status: "running",
      current: { agentId: input.agentId, provider: input.provider, model: input.model, startedAt: now },
      lease: { epoch: 1, agentId: input.agentId, acquiredAt: now, progressedAt: now, expiresAt: now + this.leaseMs },
      attempts: 1, suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: null, title: extra.title ?? null, parentRunId: null, projectKey: normalizeProjectKey(input.cwd), dependsOn: [], reported: false, outcome: null, attention: false, result: null, error: null,
      coordinationId: extra.coordinationId, native: true,
      ...(extra.turns ? { turns: extra.turns } : {}),
      ...(extra.overrides ? { overrides: extra.overrides } : {}),
      ...(global ? { effective: recordedValues(resolveSettings(global, { project: input.cwd })) } : {}),
      ...(adopted ? { adopted, delivery: { state: "pending" as const } } : this.deps.git ? { delivery: { state: "unmanaged" as const } } : {}),
      history: [{ at: now, kind: "started", provider: input.provider, model: input.model, agentId: input.agentId, note: "adopted" }],
      createdAt: now, updatedAt: now,
    };
    // No run exists without a valid reservation of its attempt: a blocked or unreadable journal admits nothing.
    const key = `${id}-a1`;
    const reservation = await this.deps.attempts.reserve({ key, task: id, attempt: 1, maxConcurrent: this.maxConcurrent + 8 });
    if (reservation.status !== "reserved") throw new ZelqioError("unavailable", `The attempt of a new run could not be reserved (${reservation.status === "blocked" ? reservation.reason : reservation.status}).`);
    let recorded: boolean;
    try {
      const confirmed = await this.deps.attempts.confirmLaunch({ key, agentRef: input.agentId });
      if (confirmed.status !== "recorded") throw new ZelqioError("unavailable", "The attempt of a new run could not be confirmed.");
      recorded = await this.insertRoot(run);
    } catch (error) {
      await this.releaseAttempt(key);
      throw error;
    }
    if (!recorded) {
      await this.releaseAttempt(key);
      return null;
    }
    return run;
  }

  /** The attempt of a run that was never recorded: reserved or running, it would count against the limit forever. */
  private async releaseAttempt(key: string): Promise<void> {
    const released = await this.deps.attempts.settle({ key, outcome: "not_launched", evidenceRef: "adoption-failed" }).catch(() => null);
    if (released?.status !== "recorded") await this.deps.attempts.settle({ key, outcome: "failed", evidenceRef: "adoption-failed" }).catch(() => undefined);
  }

  /**
   * Inserts a native root run only when, in the same store transaction, the agent has no other live root run and none of
   * the run's turns was admitted before. Two admissions of one agent or turn can never both be recorded.
   */
  private insertRoot(run: RunRecord): Promise<boolean> {
    const agent = run.current!.agentId;
    return this.deps.store.update(state => {
      // The creation of a native agent is one event: once any run of that agent was recorded for it (even one already
      // delivered), a second admission of the same creation is a duplicate. A later turn is told apart by its own id.
      const creation = !run.turns?.length;
      const duplicate = state.runs.some(other => other.id === run.id
        || (other.parentRunId === null && other.current?.agentId === agent && (creation || !TERMINAL.has(other.status)))
        || (run.turns?.length && other.coordinationId === run.coordinationId && run.turns.some(turn => other.turns?.includes(turn))));
      if (duplicate) return { result: false };
      const stored = { ...run, updatedAt: this.clock(), history: run.history.slice(-MAX_HISTORY) };
      return { result: true, next: runsState.parse({ runs: [...state.runs, stored] }) };
    });
  }

  /**
   * A native turn started on an agent that already coordinates. Admission uses only what Paseo reports: the turn id of
   * the event, and the agent's own effective state read now. It never grants authority to a replaced, revoked, archived
   * or ended coordinator, never reopens a terminal run, and never admits a turn twice. A turn that arrives while the
   * run is live joins it (children keep running across turns); the first turn after the run was delivered continues
   * the same logical coordination as a new run with its own lease and epoch.
   */
  admitTurn(input: { agentId: string; turnId: string | null | undefined }): Promise<{ result: "attached" | "created" | "duplicate" | "refused"; reason?: string; run?: RunRecord }> {
    return this.exclusive(async () => {
      const refuse = (reason: string) => ({ result: "refused" as const, reason });
      if (!input.turnId) return refuse("no_turn_id");
      const runs = await this.list();
      const own = rootRunOf(runs, input.agentId);
      if (!own?.coordinationId) return refuse("not_a_native_coordinator");
      const chain = coordinationChain(runs, own);
      if (chain.some(entry => entry.turns?.includes(input.turnId!))) return { result: "duplicate" as const };
      const latest = chain.at(-1)!;
      // A replaced coordinator (its run now belongs to another agent) never recovers authority by starting a turn.
      if (latest.current?.agentId !== input.agentId) return refuse("superseded");
      const snapshot = await this.deps.port.snapshot(input.agentId).catch(() => null);
      if (!snapshot || snapshot.archived || snapshot.status === "closed" || !snapshot.provider || !snapshot.model) return refuse("agent_unverified");
      // A newer turn in progress makes this event late: that turn's own event admits it.
      if (snapshot.activeTurnId !== null && snapshot.activeTurnId !== input.turnId) return refuse("stale_turn");
      // The turn is over already (a short one): it is admitted only when Paseo's own timeline shows it, so its request and
      // reply can still be attributed. Without that evidence nothing is admitted.
      const turn = await this.deps.port.readTurn?.(input.agentId, input.turnId).catch(() => null) ?? null;
      if (snapshot.activeTurnId === null && !turn?.known) return refuse("turn_unverified");
      // A turn that is over may also be an old event delivered late. It is admitted only when Paseo's timeline shows it
      // began after the turn this coordination admitted last; an unknown order admits nothing.
      const previous = chain.flatMap(entry => entry.turns ?? []).at(-1);
      if (snapshot.activeTurnId === null && previous) {
        const follows = await this.deps.port.turnFollows?.(input.agentId, previous, input.turnId).catch(() => null) ?? null;
        if (follows !== true) return refuse(follows === false ? "stale_turn" : "turn_order_unverified");
      }
      if (latest.status === "running") {
        const attached = await this.attachTurn(latest.id, input.agentId, input.turnId);
        return attached ? { result: "attached" as const, run: attached } : refuse("changed");
      }
      if (latest.status !== "delivered") return refuse(`run_${latest.status}`);
      const id = `run-${randomUUID()}`;
      // The request is the turn's own, never the previous turn's: without it the run says so until it is read.
      const run = await this.admit(id, { agentId: input.agentId, provider: snapshot.provider, model: snapshot.model, cwd: latest.cwd, prompt: turn?.request ?? ADOPTED_PROMPT, role: latest.role },
        { coordinationId: latest.coordinationId!, turns: [input.turnId], title: latest.title, ...(latest.overrides ? { overrides: latest.overrides } : {}) });
      return run ? { result: "created" as const, run } : { result: "duplicate" as const };
    });
  }

  /** Adds the turn to the live run in one store transaction, only while that run is still the agent's live one and the turn is new. */
  private attachTurn(runId: string, agentId: string, turnId: string): Promise<RunRecord | null> {
    return this.deps.store.update(state => {
      const latest = state.runs.find(entry => entry.id === runId);
      if (!latest || latest.status !== "running" || latest.current?.agentId !== agentId || latest.handoff) return { result: null };
      if (state.runs.some(other => other.coordinationId === latest.coordinationId && other.turns?.includes(turnId))) return { result: null };
      const attached = { ...latest, turns: [...(latest.turns ?? []), turnId].slice(-16), updatedAt: this.clock() };
      return { result: attached, next: runsState.parse({ runs: state.runs.map(entry => (entry.id === runId ? attached : entry)) }) };
    });
  }

  cancel(id: string): Promise<RunRecord> {
    return this.exclusive(async () => {
      const run = await this.find(id);
      if (!run) throw new ZelqioError("not_found", "Run not found.");
      if (TERMINAL.has(run.status)) return run;
      for (const child of (await this.list()).filter(entry => entry.parentRunId === run.id && !TERMINAL.has(entry.status))) {
        await this.stopRun(child, "the coordinator run was stopped");
      }
      return this.stopRun(run);
    });
  }

  /**
   * A coordinator agent hands one self-contained task to another agent. The model is chosen like for any run, from the
   * models the user authorized; the coordinator only names the work. Only a root run can delegate, so delegation does
   * not recurse, and the number of delegated tasks is bounded.
   */
  delegate(coordinatorAgentId: string, input: {
    title: string; prompt: string; role?: string; capability?: RunRecord["capability"];
    complexity?: RunRecord["complexity"]; dependsOn?: string[]; key?: string;
  }, call?: ToolCall): Promise<RunRecord> {
    return this.exclusive(async () => {
      const runs = await this.list();
      const parent = runs.find(run => run.current?.agentId === coordinatorAgentId && run.parentRunId === null
        && (run.status === "running" || run.status === "waiting_quota"));
      if (!parent || parent.local) throw new ZelqioError("invalid_input", "Only a coordinator run can delegate tasks.");
      const parentRun = await this.requireAuthority(parent, call);
      const children = runs.filter(run => run.parentRunId === parentRun.id);
      const existing = input.key ? coordinationChildren(runs, parentRun).find(child => child.delegationKey === input.key) : undefined;
      if (existing) return existing;
      if (children.length >= MAX_CHILDREN) throw new ZelqioError("invalid_input", `A run can delegate at most ${MAX_CHILDREN} tasks.`);
      const dependsOn = [...new Set(input.dependsOn ?? [])];
      const known = coordinationChildren(runs, parentRun);
      for (const id of dependsOn) {
        if (!known.some(child => child.id === id)) throw new ZelqioError("invalid_input", `Unknown task to depend on: ${id}`);
      }
      const role = input.role ?? "developer";
      const entry = resolveRoles(await this.roles()).find(candidate => candidate.id === role);
      if (!entry) throw new ZelqioError("invalid_input", `Unknown role: ${role}`);
      const capability = input.capability ?? "implement";
      if (!entry.capabilities.includes(capability)) {
        throw new ZelqioError("invalid_input", `Role ${role} cannot take a ${capability} task. Its capabilities: ${entry.capabilities.join(", ")}.`);
      }
      const now = this.clock();
      const child: RunRecord = {
        id: `run-${randomUUID()}`, prompt: input.prompt, role, capability: input.capability ?? "implement",
        complexity: input.complexity ?? null, cwd: parentRun.gitPlan?.cwd ?? parentRun.cwd, status: "queued", current: null, attempts: 0, suspended: {},
        resumeAt: null, pending: null, handledError: null, userBaseline: null, title: clip(input.title, 120),
        parentRunId: parentRun.id, dependsOn, ...(input.key ? { delegationKey: input.key } : {}), reported: false, outcome: null, attention: false, result: null, error: null,
        projectKey: parentRun.projectKey ?? normalizeProjectKey(parentRun.cwd), ...(parentRun.overrides ? { overrides: parentRun.overrides } : {}),
        origin: "zelqio", history: [{ at: now, kind: "queued", note: "delegated" }], createdAt: now, updatedAt: now,
      };
      const saved = await this.saveChildIfAuthoritative(child, parentRun, call);
      if (saved === false) throw new ZelqioError("invalid_input", "The coordinator's authority changed before the task was created.");
      // The same idempotency key won in the same transaction (a retried call): that task is the answer, nothing is added.
      if (saved !== true) return saved;
      await this.startQueued();
      return (await this.find(child.id)) ?? child;
    });
  }

  /**
   * Whether this agent is the one coordinator of a live root run. Read-only: it changes nothing and never reopens a
   * terminal run. `reconcile` means the provider or its session changed under the same agent and `reconcileRoot` (also
   * run by every tick and agent update) has not yet re-confirmed it.
   */
  async authority(agentId: string): Promise<AuthorityReport> {
    const root = rootRunOf(await this.storedRuns(), agentId);
    if (!root) return { verdict: { status: "unverified", reason: "no_lease" }, run: null, environment: null };
    const snapshot = await this.deps.port.snapshot(agentId).catch(() => null);
    return this.report(root, snapshot, true);
  }

  /**
   * The effective state of one managed session, for the composer indicator. Read-only: it reads the stored run and,
   * only for a live run, the current agent snapshot. It never reconciles, extends a lease, ticks or writes. A run id
   * that is not stored is refused instead of being guessed from an agent.
   */
  async sessionState(runId: string): Promise<SessionState> {
    const run = (await this.storedRuns()).find(entry => entry.id === runId);
    if (!run) throw new ZelqioError("not_found", "Run not found.");
    const live = run.status === "running" || run.status === "waiting_quota";
    const agentId = run.current?.agentId;
    const snapshot = live && agentId ? await this.deps.port.snapshot(agentId).catch(() => null) : null;
    const verdict = live ? await this.confirmedVerdict(run, snapshot) : null;
    return deriveSessionState({
      runStatus: run.status,
      authority: verdict && "reason" in verdict
        ? { status: verdict.status, reason: verdict.reason }
        : verdict ? { status: verdict.status } : null,
      epoch: run.current ? run.attempts : null,
      provider: run.current?.provider ?? null,
      model: run.current?.model ?? null,
    });
  }

  /**
   * Re-confirms the authority of a live root run after its agent changed provider, model or provider session. The
   * agent identity, the run and its epoch stay the same; the previous session binding is replaced by the new one in a
   * single save, so a stale binding stops matching at once. It never reopens a terminal run, never changes status,
   * limits or permissions, and refuses a local or consumption-funded model, which needs the owner's own authorization.
   */
  reconcileRoot(agentId: string): Promise<AuthorityReport> {
    return this.exclusive(async () => {
      const root = rootRunOf(await this.list(), agentId);
      if (!root) return { verdict: { status: "unverified", reason: "no_lease" }, run: null, environment: null };
      const snapshot = await this.deps.port.snapshot(agentId).catch(() => null);
      const rebound = await this.rebindRoot(root, snapshot);
      return this.report(rebound, snapshot);
    });
  }

  private verdictOf(run: RunRecord, snapshot: AgentSnapshot | null): AuthorityVerdict {
    const claimed = snapshot?.provider && snapshot.model && snapshot.sessionId
      ? { provider: snapshot.provider, model: snapshot.model, sessionId: snapshot.sessionId } : null;
    // Without a reliable provider, model and session from the runtime nothing can be confirmed.
    if (run.status !== "running" && run.status !== "waiting_quota") return { status: "unverified", reason: "lease_expired" };
    if (!claimed || !run.current) return { status: "unverified", reason: "no_session_binding" };
    const bound = run.current.sessionId
      ? { provider: run.current.provider, model: run.current.model, sessionId: run.current.sessionId } : null;
    return evaluateCoordinatorAuthority({
      lease: runLease(run), bound, claim: { agent: run.current.agentId, epoch: run.attempts, session: claimed }, now: this.clock(),
    });
  }

  /**
   * The verdict, plus the owner's current tool policy for the provider the agent runs on. A coordinator whose provider
   * does not confirmably receive the coordination tools now is not the coordinator, whatever its lease says: an
   * unreadable policy never counts as available. Read-only.
   */
  private async confirmedVerdict(run: RunRecord, snapshot: AgentSnapshot | null): Promise<AuthorityVerdict> {
    const verdict = this.verdictOf(run, snapshot);
    if (verdict.status !== "authoritative" || !this.deps.readTools || run.parentRunId !== null || !run.current) return verdict;
    // The provider the agent runs on now, as Paseo reports it, not the one recorded at launch.
    const provider = snapshot?.provider ?? run.current.provider;
    const view = await this.deps.readTools().catch(() => null);
    if (!view) return { status: "unverified", reason: "coordination_tools_unverified" };
    return coordinationToolsAvailable(view, provider) ? verdict : { status: "unverified", reason: "coordination_tools_unavailable" };
  }

  private async report(run: RunRecord, snapshot: AgentSnapshot | null, readOnly = false): Promise<AuthorityReport> {
    return {
      verdict: await this.confirmedVerdict(run, snapshot),
      run: { id: run.id, status: run.status, epoch: run.attempts, provider: run.current?.provider ?? null, model: run.current?.model ?? null },
      environment: await this.environmentOf(run, readOnly),
    };
  }

  private async rebindRoot<T extends RunRecord>(run: T, snapshot: AgentSnapshot | null): Promise<T> {
    const current = run.current;
    if (!snapshot || !current || run.parentRunId !== null || run.status !== "running" || run.local
      || snapshot.archived || snapshot.status === "closed" || !snapshot.provider || !snapshot.model || !snapshot.sessionId) return run;
    const verdict = this.verdictOf(run, snapshot);
    if (verdict.status === "authoritative") return run;
    // Only a first bind (no recorded session) or a changed provider, model or session is re-confirmed.
    if (verdict.status !== "reconcile" && !(verdict.status === "unverified" && verdict.reason === "no_session_binding")) return run;
    const global = await this.deps.readSettings().catch(() => null);
    const declared = global && Object.hasOwn(global.providers, snapshot.provider) ? global.providers[snapshot.provider] : undefined;
    // Fail closed: without settings, or for a provider or model the owner did not declare, the funding is unknown.
    // A switch to a local or consumption-funded model needs the owner's own authorization: it is never re-confirmed here.
    if (!declared || ["local", "consumption"].includes(modelFundingOf(declared, snapshot.model))) return run;
    const binding = { provider: snapshot.provider, model: snapshot.model, sessionId: snapshot.sessionId };
    const agent = current.agentId;
    const attempts = run.attempts;
    const now = this.clock();
    let rebound: RunRecord | undefined;
    // Conditional single-transaction update: read the record again and patch only the binding, so a concurrent status
    // change, reassignment or attempt is never overwritten with the stale object this method was called with.
    await this.deps.store.update(state => {
      const latest = state.runs.find(entry => entry.id === run.id);
      if (!latest || latest.parentRunId !== null || latest.status !== "running" || latest.local || !latest.current
        || latest.current.agentId !== agent || latest.attempts !== attempts) return { result: undefined };
      if (latest.current.provider === binding.provider && latest.current.model === binding.model
        && latest.current.sessionId === binding.sessionId) {
        rebound = latest;
        return { result: undefined };
      }
      const next = this.note({ ...latest, current: { ...latest.current, ...binding } }, "reconciled", {
        agentId: agent, provider: binding.provider, model: binding.model,
        note: latest.current.provider !== binding.provider || latest.current.model !== binding.model
          ? `provider changed from ${latest.current.provider}/${latest.current.model}` : "session bound",
      });
      const updated = { ...next, updatedAt: now, history: next.history.slice(-MAX_HISTORY) };
      rebound = updated;
      const runs = state.runs.map(entry => (entry.id === run.id ? updated : entry));
      return { result: undefined, next: runsState.parse({ runs }) };
    });
    return (rebound ?? run) as T;
  }

  /** Delegation and cancellation need a confirmed coordinator and a checkout that can host work. Returns the rebound root. */
  private async requireAuthority(parent: RunRecord, call?: ToolCall): Promise<RunRecord> {
    const snapshot = await this.deps.port.snapshot(parent.current!.agentId).catch(() => null);
    // Paseo attests the calling agent and the call's own cancellation, not the turn the call came from (the 0.19.3 tool
    // context has no turn or invocation id). Authority is therefore the agent's: the live run of its coordination, under
    // the binding and tool policy confirmed below. A call Paseo cancelled changes nothing.
    if (call?.signal?.aborted) throw new ZelqioError("unavailable", "The call was cancelled by Paseo.");
    const rebound = await this.rebindRoot(parent, snapshot);
    const root = await this.heartbeat(rebound, snapshot, this.clock());
    const verdict = await this.confirmedVerdict(root, snapshot);
    if (verdict.status !== "authoritative") {
      throw new ZelqioError("invalid_input", `The coordinator's authority is not confirmed (${verdict.status}: ${"reason" in verdict ? verdict.reason : "epoch"}).`);
    }
    const environment = await this.environmentOf(root);
    if (environment?.status === "blocked") {
      throw new ZelqioError("unavailable", `The coordinator's checkout cannot host work (${environment.problems.join(", ")}).`);
    }
    return root;
  }

  /** The checkout of a root run, judged as the task's own: its uncommitted changes are recoverable work, never a reason to block. */
  private async environmentOf(run: RunRecord, readOnly = false): Promise<EnvironmentVerdict | null> {
    if (!this.deps.git) return null;
    const cwd = run.gitPlan?.cwd ?? run.cwd;
    const observed = await this.deps.git.inspectCheckout(cwd, run.gitPlan?.baseSha ?? run.adopted?.head ?? null);
    const claimedByOther = (readOnly ? await this.storedRuns() : await this.list()).some(other => other.id !== run.id
      && other.parentRunId !== run.id && (other.status === "running" || other.status === "waiting_quota")
      && this.sameCheckout(other.gitPlan?.cwd ?? other.cwd, cwd));
    return validateWorkEnvironment({ ...observed, claimedByOther }, run.gitPlan?.baseSha ?? run.adopted?.head ?? null, true);
  }

  /** Compares checkouts after resolving them, so a Windows case or separator difference does not hide a claim. */
  private sameCheckout(a: string, b: string): boolean {
    const canonical = (value: string) => {
      const resolved = resolve(value);
      return process.platform === "win32" ? resolved.toLowerCase() : resolved;
    };
    return canonical(a) === canonical(b);
  }

  /** The delegated tasks of the coordinator that owns this agent. */
  async children(coordinatorAgentId: string): Promise<RunRecord[]> {
    // A query: it reads the stored runs, never queues behind or takes part in a mutation, and writes nothing.
    const runs = await this.storedRuns();
    const parent = rootRunOf(runs, coordinatorAgentId);
    return parent ? coordinationChildren(runs, parent) : [];
  }

  /** Stops one delegated task of this coordinator. */
  cancelChild(coordinatorAgentId: string, childId: string, call?: ToolCall): Promise<RunRecord> {
    return this.exclusive(async () => {
      const runs = await this.list();
      const parent = rootRunOf(runs, coordinatorAgentId);
      const child = parent ? coordinationChildren(runs, parent).find(run => run.id === childId) : undefined;
      if (!child) throw new ZelqioError("not_found", "Delegated task not found.");
      await this.requireAuthority(parent!, call);
      if (TERMINAL.has(child.status)) return child;
      return this.stopRun(child);
    });
  }

  /**
   * The coordinator attests the verdict of one delegated review for one exact candidate commit. The server checks what it can:
   * the coordinator's authority, that the review is its own delivered review task, and that the task was assigned this commit
   * (its prompt names it). Independence is derived here from the real providers of the work and of the review, never declared.
   */
  recordReview(coordinatorAgentId: string, input: { reviewTask: string; sha: string; verdict: "approved" | "changes_requested" }, call?: ToolCall): Promise<RunReview> {
    return this.exclusive(async () => {
      const runs = await this.list();
      const parent = rootRunOf(runs, coordinatorAgentId);
      if (!parent) throw new ZelqioError("not_found", "Only the coordinator of a run can record a review.");
      const tasks = coordinationChildren(runs, parent);
      const review = tasks.find(run => run.id === input.reviewTask);
      if (!review || review.capability !== "review") throw new ZelqioError("not_found", "That is not a delegated review task of this run.");
      if (review.status !== "delivered") throw new ZelqioError("invalid_input", "The review task has not finished.");
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.sha)) throw new ZelqioError("invalid_input", "Name the full commit hash that was reviewed.");
      if (!review.prompt.includes(input.sha)) throw new ZelqioError("invalid_input", "The review task was not assigned this commit: its instructions must name it.");
      await this.requireAuthority(parent, call);
      // Independence is judged against everyone who could have produced the candidate: every coordinator of the whole
      // coordination (earlier runs and earlier agents included) and every worker that wrote. When the record of any of
      // them is missing or may have been trimmed, it stays unverified (not independent) rather than assumed.
      const chain = coordinationChain(runs, parent);
      const provenance = provenanceOf([...chain, ...tasks.filter(run => WRITERS.has(run.capability))]);
      // The reviewer's side needs the same complete evidence: a trimmed history may hide a provider it also ran on.
      const reviewer = provenanceOf([review]);
      const recorded: RunReview = {
        sha: input.sha, reviewerRunId: review.id, verdict: input.verdict, at: this.clock(),
        independent: provenance.complete && reviewer.complete && await this.candidateBound(chain, input.sha)
          && reviewer.authors.every(target => reviewIsIndependent(provenance.authors, target)),
      };
      await this.deps.store.update(state => {
        const next = state.runs.map(run => run.id === parent.id
          ? { ...run, reviews: [...(run.reviews ?? []).filter(entry => !(entry.sha === recorded.sha && entry.reviewerRunId === recorded.reviewerRunId)), recorded].slice(-8) }
          : run);
        return { result: undefined, next: runsState.parse({ runs: next }) };
      });
      return recorded;
    });
  }

  /**
   * Whether the candidate belongs to this coordination's recorded work: it must descend, in the coordination's own
   * repository, from the commit the coordination started from. Work that was already uncommitted when a native session
   * was adopted has no known author, so a candidate that may contain it is not bound. Without Git evidence: not bound.
   * The authors list stays the coordination's recorded agents; commits made in that history by anyone outside Zelqio
   * Flow (the person, another tool) cannot be told apart, a limitation recorded with the review evidence.
   */
  private async candidateBound(chain: RunRecord[], candidate: string): Promise<boolean> {
    const first = chain[0];
    if (!this.deps.git || !first) return false;
    if (chain.some(run => run.adopted && run.adopted.dirty.length > 0)) return false;
    const base = first.adopted?.head ?? first.gitPlan?.baseSha;
    const cwd = chain.at(-1)?.gitPlan?.cwd ?? chain.at(-1)?.cwd;
    if (!base || !cwd) return false;
    return this.deps.git.descends(cwd, base, candidate);
  }

  /** Looks at every active run once. Called on a timer, on agent updates and after a restart. */
  tick(): Promise<void> {
    return this.exclusive(async () => {
      await this.expireLocal(true);
      // Delegated tasks first, so a coordinator sees their outcome in the same pass.
      const runs = [...(await this.list())].sort((a, b) => Number(b.parentRunId !== null) - Number(a.parentRunId !== null));
      for (const run of runs) {
        const latest = (await this.find(run.id)) ?? run;
        try {
          // An unconfirmed creation (a recorded handoff, or a pending create after an ambiguous failure) comes before any status handling.
          if ((latest.status === "running" || latest.status === "waiting_quota") && await this.relaunchUnconfirmed(latest) !== "none") continue;
          if (latest.status === "running") await this.reconcile(await this.capturePrompt(latest));
          else if (latest.status === "waiting_quota" && latest.resumeAt !== null && this.clock() >= latest.resumeAt) await this.recover(latest);
          else if (TERMINAL.has(latest.status)) await this.advanceDelivery(latest);
        } catch (error) {
          // One broken run must not stop the others. It is retried on the next pass.
          void error;
        }
      }
      await this.startQueued();
    });
  }

  /**
   * Call once when the plugin starts. Attempts that were in flight become ambiguous, never repeated blindly:
   * an agent that was being created is requested again with the same native idempotency key, so Paseo returns the
   * agent it already made, and a resume that may not have been sent is reconciled against the agent's real state.
   */
  recoverAfterRestart(): Promise<void> {
    return this.exclusive(async () => {
      await this.deps.attempts.recoverAfterRestart();
      await this.expireLocal(true);
      for (const run of await this.list()) {
        if (TERMINAL.has(run.status)) {
          const stale = (await this.deps.attempts.read()).entries.find(item => item.key === `${run.id}-a${run.attempts}`);
          if (stale?.status === "ambiguous") {
            await this.deps.attempts.resolveAmbiguous({ key: stale.key, outcome: stale.agentRef ? "failed" : "not_launched", evidenceRef: "restart-reconciled" }).catch(() => undefined);
          }
          await this.advanceDelivery(run).catch(() => undefined);
          continue;
        }
        if (run.status !== "running" && run.status !== "waiting_quota") continue;
        try {
          if (await this.relaunchUnconfirmed(run) === "ended") continue;
          const entry = (await this.deps.attempts.read()).entries.find(item => item.key === `${run.id}-a${run.attempts}`);
          if (entry?.status === "ambiguous") {
            await this.deps.attempts.resolveAmbiguous({ key: entry.key, outcome: entry.agentRef ? "failed" : "not_launched", evidenceRef: "restart-reconciled" }).catch(() => undefined);
          }
        } catch (error) {
          void error;
        }
      }
      // An admission that crashed between confirming its attempt and recording its run left an attempt for a task that
      // does not exist. It holds no agent of ours: it is settled here, by the same reconciliation, never left counting.
      const known = new Set((await this.list()).map(run => run.id));
      for (const orphan of (await this.deps.attempts.read()).entries) {
        if (orphan.status !== "ambiguous" || known.has(orphan.task)) continue;
        await this.deps.attempts.resolveAmbiguous({ key: orphan.key, outcome: orphan.agentRef ? "failed" : "not_launched", evidenceRef: "restart-orphan" }).catch(() => undefined);
      }
    });
  }

  /** Reconciles the run that owns this agent, if any. Safe to call for every Paseo agent update. */
  onAgentUpdate(agentId: string, hint?: { error?: { message: string; code?: string | null } }, turnId?: string | null): Promise<void> {
    return this.exclusive(async () => {
      const run = (await this.list()).find(entry => entry.current?.agentId === agentId
        && (entry.status === "running" || entry.status === "waiting_quota"));
      // The failure of a turn applies to the run that admitted that turn and was still on it. A close that arrives late
      // (its turn is not the run's last) or without a turn id says nothing about the turn now in progress: the agent's own
      // state is read instead, never the stale event.
      const own = hint?.error && run?.turns?.length ? (turnId && run.turns.at(-1) === turnId ? hint : undefined) : hint;
      if (run?.status === "running") await this.reconcile(run, own);
      else if (run?.status === "waiting_quota") {
        const snapshot = await this.deps.port.snapshot(agentId);
        if (snapshot) await this.stopForTakeover(run, snapshot);
      }
    });
  }

  // ---- internals (always called inside exclusive) ----

  /**
   * Creates the agent of a run whose creation was recorded but never confirmed (a recorded handoff, or a pending create),
   * under the recorded key, so Paseo returns the agent it may already have made.
   * Returns "ended" when the run was failed instead, "launched" when it was requested, "none" when there was nothing to do.
   */
  private async relaunchUnconfirmed(run: RunRecord): Promise<"ended" | "launched" | "none"> {
    if (run.local?.policyId && run.pending?.kind === "create") {
      if (!run.attention) await this.save({ ...run, attention: true, error: "Local agent creation is uncertain. Reconcile its native session before clearing the reservation." });
      return "ended";
    }
    if (run.handoff) {
      // A person may have archived the old agent while the plugin was down: that ends the work, it is not replaced.
      const source = await this.deps.port.snapshot(run.handoff.fromAgentId).catch(() => null);
      if (source?.archived) {
        await this.save(this.note({ ...run, status: "failed", pending: null, handoff: undefined, error: "The agent is no longer available.", attention: false }, "failed", { agentId: run.handoff.fromAgentId }));
        return "ended";
      }
      await this.launch(run, null, undefined, run.pending?.kind === "create");
      return "launched";
    }
    if (run.pending?.kind === "create" && (!run.current || run.gitPlan)) {
      await this.launch(run, null, undefined, true);
      return "launched";
    }
    return "none";
  }

  private async find(id: string): Promise<RunRecord | undefined> {
    return (await this.list()).find(run => run.id === id);
  }

  private async stopRun(run: RunRecord, note?: string): Promise<RunRecord> {
    if (run.local?.policyId && run.pending?.kind === "create" && !run.current) {
      throw new ZelqioError("disabled", "The native local launch must be reconciled before releasing its slot.");
    }
    // Keep its slot and writer reservation until the native session acknowledges the stop.
    if ((run.parentRunId || run.local?.policyId) && run.current && run.status === "running") {
      await this.deps.port.stop(run.current.agentId);
    }
    const unconfirmedPlacement = run.gitPlan && run.pending?.kind === "create";
    const next = this.note({ ...run, status: "cancelled", resumeAt: null, pending: null, attention: false, stall: undefined,
      ...(unconfirmedPlacement ? { delivery: { state: "blocked" as const, reason: "operation_uncertain", retained: true } } : {}),
    }, "cancelled", { note });
    await this.save(next);
    if (run.attempts > 0) {
      await this.deps.attempts.settle({ key: `${run.id}-a${run.attempts}`, outcome: "failed", evidenceRef: "cancelled" }).catch(() => undefined);
    }
    await this.advanceDelivery(next);
    return (await this.find(run.id)) ?? next;
  }

  private async save(run: RunRecord, isNew = false): Promise<void> {
    // Older adopted records carry their provenance only in their history, which is bounded: record it durably.
    const origin = originOf(run);
    const provenance = origin === "native" && !run.native ? { ...run, native: true as const }
      : origin === "zelqio" && run.origin !== "zelqio" ? { ...run, origin: "zelqio" as const } : run;
    const settled = TERMINAL.has(provenance.status) ? { ...provenance, lease: undefined } : provenance;
    const updated = { ...settled, updatedAt: this.clock(), history: settled.history.slice(-MAX_HISTORY) };
    await this.deps.store.update(state => {
      const exists = state.runs.some(entry => entry.id === updated.id);
      if (isNew && exists) return { result: undefined };
      const runs = exists ? state.runs.map(entry => (entry.id === updated.id ? updated : entry)) : [...state.runs, updated];
      return { result: undefined, next: runsState.parse({ runs }) };
    });
    // A run that ends never keeps its attempt: whichever path ended it, the slot is released (a settled attempt stays as it is).
    if (TERMINAL.has(updated.status) && updated.attempts > 0) await this.closeAttempt(updated);
  }

  /** Settles the attempt of a run that ended: succeeded when delivered, failed otherwise, not launched when no agent ever confirmed it. */
  private async closeAttempt(run: RunRecord): Promise<void> {
    const key = `${run.id}-a${run.attempts}`;
    const evidenceRef = `run-${run.status}`;
    if (run.status === "delivered") {
      await this.deps.attempts.settle({ key, outcome: "succeeded", evidenceRef }).catch(() => undefined);
      return;
    }
    const released = await this.deps.attempts.settle({ key, outcome: "not_launched", evidenceRef }).catch(() => null);
    if (released?.status !== "recorded") await this.deps.attempts.settle({ key, outcome: "failed", evidenceRef }).catch(() => undefined);
  }

  /**
   * Inserts a delegated child only while the coordinator record is still the same live attempt and binding that was
   * validated. The check and the insert share one store transaction, so a change from another manager or process
   * cannot slip between them; the caller refuses instead of creating a task under a stale coordinator.
   */
  private saveChildIfAuthoritative(child: RunRecord, parent: RunRecord, call?: ToolCall): Promise<boolean | RunRecord> {
    const current = parent.current;
    if (!current?.sessionId) return Promise.resolve(false);
    const updated = { ...child, updatedAt: this.clock(), history: child.history.slice(-MAX_HISTORY) };
    return this.deps.store.update<boolean | RunRecord>(state => {
      const live = state.runs.find(entry => entry.id === parent.id);
      if (!live || live.status !== "running" || live.parentRunId !== null || live.local || !live.current
        || live.current.agentId !== current.agentId || live.attempts !== parent.attempts
        || live.current.provider !== current.provider || live.current.model !== current.model
        || live.current.sessionId !== current.sessionId) return { result: false };
      if (call?.signal?.aborted) return { result: false };
      if (state.runs.some(entry => entry.id === updated.id)) return { result: false };
      // Idempotency and the task limit are decided in the same transaction as the insert, over the whole coordination.
      const siblings = coordinationChildren(state.runs, live);
      const same = updated.delegationKey ? siblings.find(entry => entry.delegationKey === updated.delegationKey) : undefined;
      if (same) return { result: same };
      if (state.runs.filter(entry => entry.parentRunId === live.id).length >= MAX_CHILDREN) return { result: false };
      return { result: true, next: runsState.parse({ runs: [...state.runs, updated] }) };
    });
  }

  private note(run: RunRecord, kind: RunRecord["history"][number]["kind"], extra: Partial<RunRecord["history"][number]> = {}): RunRecord {
    return { ...run, history: [...run.history, { at: this.clock(), kind, ...extra }] };
  }

  private async roles(): Promise<RolesConfig> {
    return (await this.deps.readRoles?.().catch(() => ({}))) ?? {};
  }

  private async context() {
    const [settings, catalog, usage, roles] = await Promise.all([this.deps.readSettings(), this.deps.readCatalog(), this.deps.readUsage(), this.roles()]);
    if (!settings) throw new ZelqioError("unavailable", "Zelqio settings are unavailable.");
    return { settings, catalog, usage, roles, remembered: await this.rememberedLimits(usage) };
  }

  /** Providers an earlier run found exhausted that are still excluded, unless Paseo has since reported fresh quota for them. */
  private async rememberedLimits(usage: UsageSnapshot | null): Promise<Record<string, number>> {
    if (!this.deps.exhaustion) return {};
    try {
      const active = await this.deps.exhaustion.active();
      const quotas = providerQuotas(usage, this.clock());
      const recovered = Object.keys(active).filter(id => {
        const quota = quotas.get(id);
        return quota?.status === "fresh" && quota.observedAt !== undefined && quota.observedAt > active[id] && (quota.remainingPct ?? 0) > 0;
      });
      if (recovered.length) await this.deps.exhaustion.clear(recovered);
      return Object.fromEntries(Object.entries(active).filter(([id]) => !recovered.includes(id)));
    } catch {
      return {}; // An unreadable record never blocks routing.
    }
  }

  /**
   * A review of other runs' work prefers a reviewer of a different provider than its authors, among the targets the router already
   * allows. A run that is continuing on a target keeps it.
   */
  private async choose(
    run: RunRecord,
    ctx: Awaited<ReturnType<RunManager["context"]>>,
    options: { continuity?: RoutingTarget; suspended?: RunRecord["suspended"] } = {},
  ) {
    return this.requireCoordination(run, await this.chooseAmong(run, ctx, options));
  }

  /**
   * A root coordinator is selected, recovered, resumed or replaced only on a provider whose coordination tools are
   * confirmed available under the owner's policy read now; an unreadable policy confirms nothing. Workers are not
   * affected: a provider without the tools stays eligible for them.
   */
  private async requireCoordination<D extends Awaited<ReturnType<RunManager["routeRun"]>>>(run: RunRecord, decision: D): Promise<D> {
    if (!this.deps.readTools || run.parentRunId !== null || run.local) return decision;
    const view = await this.deps.readTools().catch(() => null);
    const kept = view ? decision.ranked.filter(target => coordinationToolsAvailable(view, target.provider)) : [];
    if (kept.length === decision.ranked.length) return decision;
    const reason = view ? "coordination_unavailable" as const : "coordination_unverified" as const;
    const dropped = decision.ranked.filter(target => !kept.includes(target)).map(target => ({ target, reason }));
    return { ...decision, ranked: kept, selected: kept[0] ?? null, excluded: [...decision.excluded, ...dropped] };
  }

  private async chooseAmong(
    run: RunRecord,
    ctx: Awaited<ReturnType<RunManager["context"]>>,
    options: { continuity?: RoutingTarget; suspended?: RunRecord["suspended"] } = {},
  ) {
    const decision = await this.routeRun(run, ctx, options);
    if (run.capability !== "review" || !run.dependsOn.length || options.continuity || !decision.ranked.length) return decision;
    const authors = (await this.list()).filter(other => run.dependsOn.includes(other.id) && other.current).map(other => ({ provider: other.current!.provider, model: other.current!.model }));
    if (!authors.length) return decision;
    const ranked = preferIndependent(authors, decision.ranked);
    return { ...decision, ranked, selected: ranked[0] ?? null };
  }

  private async routeRun(
    run: RunRecord,
    ctx: Awaited<ReturnType<RunManager["context"]>>,
    options: { continuity?: RoutingTarget; suspended?: RunRecord["suspended"] } = {},
  ) {
    const role = resolveRoles(ctx.roles).find(entry => entry.id === run.role);
    if (!role) throw new ZelqioError("invalid_input", `Unknown role: ${run.role}`);
    const settings = settingsForRun(ctx.settings, run);
    // The provider a run is continuing on is judged by the run's own record (its wait), not by what earlier runs saw.
    const { [options.continuity?.provider ?? ""]: _own, ...remembered } = ctx.remembered;
    void _own;
    const facts = (availability?: ReadonlyMap<string, ReadonlyMap<string, "available" | "unavailable">>) => deriveModelFacts({
      catalog: ctx.catalog, settings, usage: ctx.usage, now: this.clock(), suspended: { ...remembered, ...(options.suspended ?? run.suspended) }, availability,
    });
    // Only the run's own approved, unconsumed, unexpired authorization lets a local-funded target through the router.
    const localAllowed = localGrant(run, this.clock(), ctx.settings);
    const decide = (models: ReturnType<typeof facts>) => {
      const decided = route({
        catalog: ctx.catalog, settings, role, capability: run.capability, models,
        continuity: options.continuity, allowUnknownQuota: true, localAllowed,
      });
      // A run restricted to local inference has no other place to go once its authorization is gone.
      return run.local?.localOnly && !localAllowed ? { ...decided, selected: null, ranked: [] } : decided;
    };
    const decision = decide(facts());
    const probe = this.deps.availability;
    if (!probe) return decision;
    // Only the models that passed every other check are probed, and only those that configure a probe URL.
    const probed = new Map<string, Map<string, "available" | "unavailable">>();
    await Promise.all(decision.ranked.map(async target => {
      const setting = Object.hasOwn(settings.providers, target.provider) ? settings.providers[target.provider] : undefined;
      const configured = setting?.availability;
      const url = configured && Object.hasOwn(configured, target.model) ? configured[target.model].probeUrl : undefined;
      if (!url) return;
      const entry = await probe.check(target.provider, target.model, url).catch(() => undefined);
      if (!entry) return;
      const byModel = probed.get(target.provider) ?? new Map<string, "available" | "unavailable">();
      byModel.set(target.model, entry.availability);
      probed.set(target.provider, byModel);
    }));
    // Unavailable models are excluded for resource_unavailable. That is not quota: nothing here is remembered as exhaustion.
    return [...probed.values()].some(byModel => [...byModel.values()].includes("unavailable")) ? decide(facts(probed)) : decision;
  }

  private async startQueued(): Promise<void> {
    for (;;) {
      await this.expireLocal();
      const runs = await this.list();
      const open = (parent: RunRecord) => runs.some(child => child.parentRunId === parent.id && !TERMINAL.has(child.status));
      // A coordinator waiting for its delegated tasks is idle, so it does not hold a slot.
      const active = runs.filter(run => (run.status === "running" || run.status === "waiting_quota") && !(run.parentRunId === null && open(run))).length;
      if (active >= this.maxConcurrent) return;
      const cyclic = cyclicTasks(runs);
      let started = false;
      for (const next of runs.filter(run => run.status === "queued" && !heldForOwner(run))) {
        if (next.local?.state === "approved" && runs.some(other => other.id !== next.id && other.local &&
          (other.local.policyId || next.local?.policyId) &&
          (other.status === "running" || other.status === "waiting_quota"))) continue;
        // One run of Zelqio Flow per local target at a time. Other users of the same server outside Zelqio Flow cannot be
        // seen or limited from here, so this only bounds what Zelqio Flow itself sends to it.
        if (next.local?.state === "approved" && runs.some(other => other.id !== next.id && (other.status === "running" || other.status === "waiting_quota")
          && (other.local?.state === "approved" || other.local?.state === "consumed") && sameTarget(other.local.target, next.local!.target)
          && (!other.current || sameTarget(other.current, next.local!.target)))) continue;
        const parent = next.parentRunId ? runs.find(run => run.id === next.parentRunId) : undefined;
        if (parent && TERMINAL.has(parent.status)) {
          await this.save(this.note({ ...next, status: "cancelled", error: "The coordinator run has stopped." }, "cancelled"));
          started = true;
          break;
        }
        // Delegation only lets a task depend on siblings that already exist, so a cycle can only come from a damaged or
        // edited store. Such a task could never start; it fails instead of waiting forever.
        if (cyclic.has(next.id)) {
          await this.save(this.note({ ...next, status: "failed", error: "Its dependencies form a cycle." }, "failed"));
          started = true;
          break;
        }
        const blockers = next.dependsOn.map(id => runs.find(run => run.id === id));
        const broken = blockers.find(dep => !dep || dep.status === "failed" || dep.status === "cancelled");
        if (broken !== undefined || blockers.some(dep => dep === undefined)) {
          await this.save(this.note({ ...next, status: "failed", error: "A task it depends on did not finish." }, "failed"));
          started = true;
          break;
        }
        if (blockers.some(dep => dep?.status !== "delivered")) continue;
        if (blockers.some(dep => dep?.gitPlan && !["integrated", "no_changes"].includes(dep.delivery?.state ?? ""))) continue;
        let prepared = next;
        // A trivial request does not need its own worktree: it runs in place, with a baseline that tells its changes apart.
        const trivial = next.parentRunId === null && (next.complexity ?? estimateComplexity(next.prompt)) === "low";
        if (this.deps.git && writes(next) && !next.local && !next.gitPlan && !next.adopted && trivial) {
          const baseline = await this.deps.git.baseline(next.cwd).catch(() => null);
          if (baseline) {
            prepared = { ...next, adopted: baseline, delivery: { state: "pending" } };
            await this.save(prepared);
          }
        }
        if (this.deps.git && this.deps.port.createWorktree && writes(next) && !prepared.gitPlan && !prepared.adopted) {
          try {
            // A coordinator that works in a checkout of its own gets its integration target before its first writer is
            // planned, so every writer branches from that target and is integrated back into it, never into its checkout.
            const target = parent ? await this.integrationTarget(parent) : null;
            if (target === false) continue;
            const gitPlan = await this.deps.git.plan(target?.gitPlan?.cwd ?? next.cwd, next);
            if (gitPlan) {
              prepared = { ...next, gitPlan, delivery: { state: "pending" } };
              await this.save(prepared);
            }
          } catch {
            await this.save(this.note({ ...next, status: "failed", delivery: { state: "blocked", reason: "isolation_unverified" } }, "failed"));
            started = true;
            break;
          }
        }
        if (!prepared.gitPlan && writes(next) && runs.some(other =>
          other.id !== next.id && !other.gitPlan && other.cwd === next.cwd && writes(other)
          && (this.deps.git ? other.id !== next.parentRunId : other.parentRunId !== null)
          && (other.status === "running" || other.status === "waiting_quota"))) continue;
        if (parent?.gitPlan?.cwd && !prepared.gitPlan && writes(next) && parent.current) {
          const coordinator = await this.deps.port.snapshot(parent.current.agentId);
          if (!coordinator || coordinator.status === "running" || coordinator.status === "initializing" || coordinator.pendingPermissions) continue;
        }
        // A run whose approved target cannot be used now stays queued: that is not a failure.
        if (!await this.launch(prepared, null)) continue;
        started = true;
        break;
      }
      if (!started) return;
    }
  }

  /** Starts the run on the best authorized target, or on `forced` when a handoff already chose one. */
  private async launch(run: RunRecord, handoff: string | null, forced?: RoutingTarget, retry = false): Promise<boolean> {
    // The one point every new agent of an existing run passes through (first start, handoff, replacement, a persisted
    // target after a restart). A native session is created by Paseo, never by Zelqio Flow, and its permissions cannot be
    // reproduced on another agent: whatever asked for this, nothing is created.
    if (!replaceable(run)) {
      await this.withholdHandoff(run);
      return false;
    }
    // A recorded handoff already chose the target and the prompt: keep them, whatever routing would say now.
    const recorded = run.handoff;
    if (recorded) {
      handoff = recorded.prompt;
      forced = recorded.target;
    }
    run = { ...run, handoff: undefined };
    let ctx;
    try {
      ctx = await this.context();
    } catch (error) {
      await this.save(this.note({ ...run, status: "failed", error: error instanceof ZelqioError ? error.message : "Unavailable." }, "failed"));
      return true;
    }
    // After its authorization was used, a local-only run has nowhere to go.
    if (run.local?.localOnly && run.local.state === "consumed") {
      await this.save(this.note({ ...run, status: "failed", pending: null, error: LOCAL_RESTRICTED }, "failed"));
      return true;
    }
    const grant = localGrant(run, this.clock(), ctx.settings);
    if ((run.local?.policyId && !grant) || (run.local?.state === "approved" && ctx.settings.localExecution.mode === "deny")) {
      await this.stopRun({ ...run, local: { ...run.local, state: "expired" } }, "local authorization unavailable");
      return true;
    }
    // A target recorded before a restart is executed only if it is still authorized, available and fundable under the
    // current settings. Quota suspensions are not re-judged here: they were weighed when the target was chosen.
    if (recorded && !(await this.choose(run, ctx, { continuity: run.current ?? undefined, suspended: {} })).ranked.some(entry => sameTarget(entry, recorded.target))) {
      if (retry) {
        // Paseo may already hold an agent under this key on a target that is no longer allowed: never request it again.
        await this.save(this.note({ ...run, status: "failed", pending: null, attention: true,
          error: `The recorded target is no longer authorized. An agent may exist under ${recorded.key}; check Paseo.` }, "failed"));
        return true;
      }
      forced = undefined;
    }
    const decision = forced ? { selected: forced } : await this.choose(run, ctx, { continuity: run.current ?? undefined });
    // An approved run starts only on the exact target the owner approved, and only with the provider's own read-only mode.
    if (grant && (!("ranked" in decision) || !decision.ranked.some(entry => sameTarget(entry, grant))
      || (run.local!.operations === "read_only" && !ctx.catalog.providers.find(entry => entry.id === grant.provider)?.modes.some(mode => mode.id === "plan")))) return false;
    const target = grant ?? decision.selected;
    if (!target) {
      const reasons = "excluded" in decision ? [...new Set((decision as Awaited<ReturnType<RunManager["choose"]>>).excluded.map(entry => entry.reason))].join(", ") : "";
      await this.save(this.note({ ...run, status: "failed", error: `No authorized model is available${reasons ? ` (${reasons})` : ""}.` }, "failed"));
      return true;
    }
    const parentAgentId = run.parentRunId
      ? (await this.list()).find(entry => entry.id === run.parentRunId)?.current?.agentId
      : undefined;
    const attempt = retry ? run.attempts : run.attempts + 1;
    const key = `${run.id}-a${attempt}`;
    const reserved = await this.deps.attempts.reserve({ key, task: run.id, attempt, maxConcurrent: this.maxConcurrent + 8 });
    if (reserved.status === "blocked") {
      await this.save(this.note({ ...run, status: "failed", error: `Could not reserve the attempt (${reserved.reason}).` }, "failed"));
      return true;
    }
    const model = ctx.catalog.providers.find(entry => entry.id === target.provider)?.models.find(entry => entry.id === target.model);
    const remaining = providerQuotas(ctx.usage, this.clock()).get(target.provider)?.remainingPct;
    const thinkingOptionId = chooseEffort(model?.thinkingOptions ?? [], {
      complexity: run.complexity ?? estimateComplexity(run.prompt),
      strategy: settingsForRun(ctx.settings, run).strategy,
      quotaLow: remaining !== null && remaining !== undefined && remaining <= 30,
    });
    // The values the run starts with stay recorded, even if the settings change later.
    const effective = run.effective ?? recordedValues(resolveSettings(ctx.settings, { project: run.projectKey ?? run.cwd, session: run.overrides }));
    let working: RunRecord = { ...run, status: "running", attempts: attempt, pending: { kind: "create", key }, resumeAt: null, effective, handoff: recorded };
    await this.save(working);
    let phase: "worktree" | "agent" = "worktree";
    try {
      if (working.gitPlan && !working.gitPlan.cwd) {
        const plan = working.gitPlan;
        const native = await this.deps.port.createWorktree!({ ...plan, key: run.id });
        const attached = await this.deps.git!.attach(plan, native.cwd, native.workspaceId);
        working = { ...working, gitPlan: attached };
        await this.save(working);
      }
      const providerModes = ctx.catalog.providers.find(entry => entry.id === target.provider)?.modes ?? [];
      // Read-only is the provider's own plan mode, not a sentence in the prompt.
      // A local run never gets the provider's automatic permission review: its tool permissions stay with the owner.
      if (run.local?.operations === "read_only" && !providerModes.some(mode => mode.id === "plan")) throw new Error("The read-only mode of the provider is not available.");
      // A run that edits needs its own worktree: never the owner's checkout, whichever way it was routed.
      if (run.local?.operations === "write_worktree" && !working.gitPlan?.cwd) throw new Error("A local run that writes needs its own worktree.");
      const modeId = run.local?.operations === "read_only" ? "plan"
        : !run.local && working.gitPlan?.cwd && !run.adopted && writes(run) && ctx.settings.nativePermissionReview ? nativeReviewMode(providerModes) : undefined;
      const delegatedReader = Boolean(run.parentRunId && this.deps.git && !writes(run));
      phase = "agent";
      const agentInput: CreateAgentInput = {
        key, provider: target.provider, model: target.model, cwd: working.gitPlan?.cwd ?? run.cwd,
        workspaceId: working.gitPlan?.workspaceId,
        prompt: (handoff ?? (run.parentRunId ? `${run.prompt}\n\n(Delegated task${run.title ? `: ${run.title}` : ""}. Finish with a concise report of what you did.)` : run.prompt)) +
          (delegatedReader ? "\n\nRead-only task: inspect and report. Do not modify files, Git state, or remotes." : working.gitPlan
            ? "\n\nWork in the assigned checkout. Leave commits and remote publication to Zelqio Flow. Keep the checkout clean before delegating work that needs your changes." : ""),
        title: `Zelqio · ${run.title ?? clip(run.prompt, 48)}`,
        // A run that asked for a local model never gets the delegation tools, on whichever provider it ends up.
        metadata: { "zelqio.run": run.id, "zelqio.attempt": String(attempt), ...(run.parentRunId ? { "zelqio.parent": run.parentRunId } : {}), ...(run.local ? { "zelqio.local": "1" } : {}) },
        ...(parentAgentId ? { parentAgentId } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(modeId ? { modeId } : {}),
      };
      let startedAt = this.clock();
      const policyLocal = working.local?.policyId ? working.local : undefined;
      if (grant && !policyLocal) {
        const fresh = await this.deps.readSettings();
        if (!fresh || fresh.localExecution.mode === "deny" || (!retry && this.clock() >= working.local!.expiresAt)) {
          await this.deps.attempts.settle({ key, outcome: "not_launched", evidenceRef: "local-authorization-ended" });
          await this.stopRun({ ...working, pending: null, local: { ...working.local!, state: "expired" } }, "local authorization unavailable");
          return true;
        }
      }
      let checkedDispatch = false;
      const created = policyLocal ? await this.deps.port.createPolicyAgent?.(agentInput, async () => {
        if (checkedDispatch) return null;
        checkedDispatch = true;
        if (!await checkLocalPolicyPaths(run.cwd, policyLocal.files) ||
            !await checkLocalPolicyPaths(agentInput.cwd, policyLocal.files)) return null;
        const roles = await this.roles();
        const fresh = await this.deps.readSettings();
        startedAt = this.clock();
        if (!fresh || !localGrant(working, startedAt, fresh) ||
            !resolveRoles(roles).some(role => role.id === run.role && role.capabilities.includes(run.capability))) return null;
        const provider = settingsForRun(fresh, run).providers[target.provider];
        if (!provider || provider.use === "off" || (provider.models && !provider.models.includes(target.model)) ||
            modelFundingOf(provider, target.model) !== "local") return null;
        return { operations: policyLocal.operations, files: policyLocal.files ?? [],
          launchBefore: policyLocal.expiresAt, budgetMs: policyLocal.budgetMs };
      }) : await this.deps.port.create(agentInput);
      if (!created) {
        await this.deps.attempts.settle({ key, outcome: "not_launched", evidenceRef: "local-policy-denied" });
        await this.stopRun({ ...working, pending: null, local: { ...working.local!, state: "expired" } }, "local authorization unavailable");
        return true;
      }
      await this.deps.attempts.confirmLaunch({ key, agentRef: created.id }).catch(() => undefined);
      const leasedAt = this.clock();
      working = this.note({
        ...working,
        current: { agentId: created.id, provider: target.provider, model: target.model, startedAt: policyLocal ? startedAt : leasedAt },
        lease: { epoch: attempt, agentId: created.id, acquiredAt: Math.min(policyLocal ? startedAt : leasedAt, leasedAt), progressedAt: leasedAt, expiresAt: leasedAt + this.leaseMs },
        pending: null, handledError: null, handoff: undefined, createFailures: undefined, recovery: undefined,
        // Confirmed creation consumes the grant. A standing-policy launch with a missing acknowledgement is held.
        ...(grant && working.local ? { local: { ...working.local, state: "consumed" as const } } : {}),
      }, handoff ? "reassigned" : "started", { provider: target.provider, model: target.model, agentId: created.id, note: routeNote(decision, grant) });
      await this.save(working);
    } catch (error) {
      const failures = working.createFailures?.key === key ? working.createFailures.count + 1 : 1;
      if (run.local?.policyId && phase === "agent") {
        await this.save({ ...working, attention: true, error: "Local agent creation is uncertain. Reconcile its native session before clearing the reservation." });
        return true;
      }
      if (classifyCreateFailure(error, phase) === "ambiguous" && failures < MAX_AMBIGUOUS_CREATES) {
        // Paseo may have created the agent: keep the pending create and the handoff, and request the same key again.
        await this.save({ ...working, status: "running", pending: { kind: "create", key }, createFailures: { key, count: failures } });
        return true;
      }
      // No agent exists yet, so the attempt is still "reserved": a confirmed no-launch failure frees its slot.
      await this.deps.attempts.settle({ key, outcome: "not_launched", evidenceRef: "create-failed" }).catch(() => undefined);
      await this.save(this.note({ ...working, status: "failed", pending: null, handoff: undefined,
        ...(working.gitPlan ? { delivery: { state: "blocked" as const, reason: "isolation_unverified", retained: true } } : {}),
        error: working.gitPlan ? "Could not create the agent in its verified worktree." :
          clip(redactSecrets(error instanceof Error ? error.message : "Could not create the agent."), 300) }, "failed"));
    }
    return true;
  }

  /** Finishing is not meeting the goal: look for signs, in what Zelqio Flow can see, that part of the work failed. */
  private async assessOutcome(run: RunRecord, children: RunRecord[]): Promise<RunRecord["outcome"]> {
    const notes: string[] = run.local?.policyId ? ["local policy run: independent verification required"] : [];
    for (const child of children) {
      if (child.status === "failed") notes.push(clip(`A delegated task failed: ${child.title ?? child.prompt}`, 190) ?? "A delegated task failed.");
      else if (child.status === "cancelled") notes.push(clip(`A delegated task was stopped: ${child.title ?? child.prompt}`, 190) ?? "A delegated task was stopped.");
    }
    const failed = run.current ? await this.deps.port.failedTools?.(run.current.agentId).catch(() => []) ?? [] : [];
    for (const name of failed) notes.push(clip(`The tool ${name} failed in the last turn`, 190) ?? "A tool failed.");
    return notes.length ? { state: "needs_review", notes: notes.slice(0, 5) } : { state: "ok", notes: [] };
  }

  /** The reply of the run's own (last admitted) turn, or whether it could be attributed at all. */
  private async turnReply(run: RunRecord & { current: NonNullable<RunRecord["current"]> }): Promise<{ text: string | null; verified: boolean }> {
    const turnId = run.turns?.at(-1);
    // A native root that never admitted a turn has no turn its reply can be attributed to.
    if (!turnId) return run.coordinationId !== undefined ? { text: null, verified: false } : { text: await this.deps.port.lastReply(run.current.agentId), verified: true };
    if (!this.deps.port.readTurn) return { text: await this.deps.port.lastReply(run.current.agentId, turnId), verified: true };
    const turn = await this.deps.port.readTurn(run.current.agentId, turnId).catch(() => null);
    return turn?.known ? { text: turn.reply, verified: true } : { text: null, verified: false };
  }

  /** An agent created natively has its first message only after creation: keep it so a handoff can carry the task. */
  private async capturePrompt(run: RunRecord): Promise<RunRecord> {
    if (run.prompt !== ADOPTED_PROMPT || !run.current) return run;
    // A later turn's request is that turn's own; the agent's first message belongs to the first turn only.
    const turnId = run.turns?.[0];
    const first = turnId && (run.turns!.length > 0) && run.coordinationId !== run.id
      ? (await this.deps.port.readTurn?.(run.current.agentId, turnId).catch(() => null))?.request ?? null
      : await this.deps.port.firstUserMessage(run.current.agentId).catch(() => null);
    if (!first) return run;
    const next = { ...run, prompt: clip(first, 20_000) ?? run.prompt };
    await this.save(next);
    return next;
  }

  private async reconcile(seen: RunRecord, hint?: { error?: { message: string; code?: string | null } }): Promise<void> {
    if (!seen.current) return;
    // While a replacement is being created, the predecessor is neither reconciled nor recovered: the creation is
    // finished or abandoned by its own path (`relaunchUnconfirmed`), so two coordinators never overlap.
    if (seen.handoff || seen.pending?.kind === "create") return;
    let snapshot: AgentSnapshot | null;
    try {
      snapshot = await this.deps.port.snapshot(seen.current.agentId);
    } catch (error) {
      await this.recordProbeFailure(seen);
      throw error;
    }
    const cleared = await this.clearProbeFailures(seen);
    if (!cleared) return;
    const rebound = await this.rebindRoot(cleared as RunRecord & { current: NonNullable<RunRecord["current"]> }, snapshot);
    // The heartbeat never clears `current`; keep the narrowed type for the rest of the reconciliation.
    const run = await this.heartbeat(rebound, snapshot, this.clock()) as RunRecord & { current: NonNullable<RunRecord["current"]> };
    const children = run.parentRunId === null ? (await this.list()).filter(entry => entry.parentRunId === run.id) : [];
    const reportKey = `${run.id}-c`;
    // Earlier versions used a quota-resume marker for a report.
    const pendingReport = run.pending?.kind === "report" || (run.pending?.kind === "resume" && run.pending.key === reportKey);
    const needsReport = children.length > 0 && (!run.reported || pendingReport);
    const canRestoreForReport = snapshot?.status === "closed" && snapshot.restorable && needsReport;
    if (!snapshot || snapshot.archived || (snapshot.status === "closed" && !canRestoreForReport)) {
      // A person who archived the agent ended it on purpose: only an agent that vanished or closed is replaced.
      // A closed session that can be restored is reopened first, a bounded number of times.
      if (await this.reopenClosed(run, snapshot)) return;
      if (!snapshot?.archived && await this.reassignLost(run, children)) return;
      await this.save(this.note({ ...run, status: "failed", error: "The agent is no longer available.", attention: false, stall: undefined }, "failed", { agentId: run.current.agentId }));
      return;
    }
    if (await this.integrateEarly(run, children)) return;
    if (snapshot.status === "initializing" || snapshot.status === "running") {
      // A local run has a fixed time budget from the moment its agent started. Cancelling uses the regular cancel path.
      if (run.local?.state === "consumed" && this.clock() - run.current.startedAt >= run.local.budgetMs) {
        if (!run.local.policyId) await this.deps.port.stop(run.current.agentId);
        await this.stopRun(run, "local time budget reached");
        return;
      }
      const confirmed = run.pending?.kind === "resume" && !pendingReport ? this.confirmResume(run) : run;
      // A stall is flagged for the person, never acted on: the agent is not stopped, resent to or replaced.
      const lastProgressAt = this.stalledSince(run, snapshot);
      const attention = snapshot.pendingPermissions > 0 || lastProgressAt !== undefined;
      const stallChanged = (lastProgressAt !== undefined) !== (run.stall !== undefined);
      if (attention !== run.attention || confirmed !== run || stallChanged) {
        let next: RunRecord = { ...confirmed, attention, stall: lastProgressAt === undefined ? undefined : { lastProgressAt } };
        if (stallChanged) {
          next = lastProgressAt === undefined
            ? this.note(next, "progress", { agentId: run.current.agentId, ...(snapshot.pendingPermissions > 0 ? { note: "waiting for a permission" } : {}) })
            : this.note(next, "stalled", { agentId: run.current.agentId,
              note: `no progress for ${Math.floor((this.clock() - lastProgressAt) / 60_000)} minutes` });
        }
        await this.save(next);
      }
      return;
    }
    if (pendingReport) {
      if (await this.holdUnlessAllowed(run, snapshot, run.pending?.binding ?? null)) return;
      await this.sendReport(run, children, reportKey);
      return;
    }
    if (run.pending?.kind === "resume") {
      // The resume was recorded but the agent is not running: send it again with the same message id, if it is still the authorized agent.
      if (await this.holdUnlessAllowed(run, snapshot, run.pending.binding ?? null)) return;
      await this.deps.port.send(run.current.agentId, "The usage limit was restored. Continue the task from where you stopped.", run.pending.key);
      await this.save(this.confirmResume(run));
      return;
    }
    if ((snapshot.status === "idle" || canRestoreForReport) && !snapshot.lastError && !hint?.error) {
      // Messages still waiting in the agent's own queue mean its work has not finished: do not deliver or replace yet.
      if (snapshot.status === "idle" && await this.queuePending(run)) return;
      // The reply of the turn this run admitted, never an earlier turn's. When Paseo's timeline cannot attribute that turn
      // the result stays unverified: it is delivered as such and never read for a usage limit.
      const reply = await this.turnReply(run);
      const full = reply.text;
      const limit = reply.verified ? limitFromReply(full, this.clock()) : null;
      if (limit && (full === null ? null : redactSecrets(full)) !== run.handledError) {
        await this.exhausted({ ...run, userBaseline: snapshot.lastUserMessageAt }, full ?? "", limit.resetsAt, false, true);
        return;
      }
      // Integrate completed writers before waiting for dependents that need their commits.
      const reportedChildren = needsReport ? await this.integrateChildren(run, children) : children;
      if (!reportedChildren || reportedChildren.some(child => !TERMINAL.has(child.status))) return;
      if (needsReport) {
        if (await this.holdUnlessAllowed(run, snapshot)) return;
        await this.save({ ...run, pending: { kind: "report", key: reportKey, binding: bindingOf(run.current) } });
        await this.sendReport(run, reportedChildren, reportKey);
        return;
      }
      const text = clip(full, MAX_REPLY);
      await this.deps.attempts.settle({ key: `${run.id}-a${run.attempts}`, outcome: "succeeded", evidenceRef: "agent-idle" }).catch(() => undefined);
      const outcome = await this.assessOutcome(run, reportedChildren ?? children);
      const delivered = this.note({ ...run, outcome, status: "delivered", result: text ?? (reply.verified ? "The agent finished without a final message." : UNVERIFIED_RESULT),
        attention: false, stall: undefined, pending: null, ...(run.gitPlan || run.adopted ? { userBaseline: snapshot.lastUserMessageAt } : {}) }, "delivered", { agentId: run.current.agentId });
      await this.save(delivered);
      await this.advanceDelivery(delivered);
      return;
    }
    const message = snapshot.lastError ?? hint?.error?.message ?? "The agent reported an error.";
    if (redactSecrets(message) === run.handledError) return;
    const signal = classifyFailure(message, this.clock(), hint?.error?.code);
    if (signal.kind === "other") {
      await this.deps.attempts.settle({ key: `${run.id}-a${run.attempts}`, outcome: "failed", evidenceRef: "agent-error" }).catch(() => undefined);
      await this.save(this.note({ ...run, status: "failed", error: clip(redactSecrets(message), 300), handledError: redactSecrets(message), attention: false, stall: undefined }, "failed", { agentId: run.current.agentId }));
      return;
    }
    await this.exhausted({ ...run, userBaseline: snapshot.lastUserMessageAt }, message, signal.resetsAt, signal.kind === "rate_limit");
  }

  /**
   * Changes only what a recovery step owns, against the latest stored record, in one store transaction. It applies only
   * while that record is still the live, settled attempt that was observed (same status, agent and attempt, no
   * replacement being created); otherwise it changes nothing and returns undefined, and the caller stops.
   */
  private async patchLive(
    run: RunRecord & { current: NonNullable<RunRecord["current"]> },
    change: (latest: RunRecord & { current: NonNullable<RunRecord["current"]> }) => RunRecord | undefined,
  ): Promise<RunRecord | undefined> {
    let applied: RunRecord | undefined;
    await this.deps.store.update(state => {
      const latest = state.runs.find(entry => entry.id === run.id);
      if (!latest?.current || latest.status !== "running" || latest.current.agentId !== run.current.agentId
        || latest.attempts !== run.attempts || latest.handoff || latest.pending?.kind === "create") return { result: undefined };
      const next = change(latest as RunRecord & { current: NonNullable<RunRecord["current"]> });
      if (!next) return { result: undefined };
      applied = { ...next, updatedAt: this.clock(), history: next.history.slice(-MAX_HISTORY) };
      return { result: undefined, next: runsState.parse({ runs: state.runs.map(entry => (entry.id === run.id ? applied! : entry)) }) };
    });
    return applied;
  }

  /** Marks the run as needing a person, once, without acting on the agent. */
  private async holdForPerson(run: RunRecord & { current: NonNullable<RunRecord["current"]> }, why: string): Promise<boolean> {
    await this.patchLive(run, latest => latest.attention ? undefined : this.note({ ...latest, attention: true }, "stalled", { agentId: latest.current.agentId, note: why }));
    return true;
  }

  /** Whether the agent still has messages queued. An unreadable queue is unknown, never empty, and does not block. */
  private async queuePending(run: RunRecord & { current: NonNullable<RunRecord["current"]> }): Promise<boolean> {
    const queued = await this.deps.port.queue?.(run.current.agentId).catch(() => null);
    if (!queued || queued.depth === 0) return false;
    // A queue that is held does not drain by itself: ask the person to look, without acting on the agent.
    if (queued.held) await this.holdForPerson(run, "its message queue is held");
    return true;
  }

  /**
   * A closed session that Paseo can restore is reopened, at most `maxReopens` times per attempt, before the agent is
   * replaced. The reopen is claimed in a conditional transaction before it is requested, so neither a crash nor a second
   * manager repeats it. The agent is replaced only when the reload is known to have finished and the session still reads
   * as closed; a reload whose outcome is unknown could still take effect later, so the run is held for a person instead.
   * Returns true while the reopen is requested, waiting, or held; false when the agent may be replaced now.
   */
  private async reopenClosed(run: RunRecord & { current: NonNullable<RunRecord["current"]> }, snapshot: AgentSnapshot | null): Promise<boolean> {
    const port = this.deps.port;
    if (snapshot?.archived || run.local || !port.reopen) return false;
    const recovery = run.recovery?.epoch === run.attempts ? run.recovery : undefined;
    const reopens = recovery?.reopens ?? 0;
    if (snapshot && snapshot.status !== "closed") return false;
    // The session must still be the one that was authorized: another provider or model is never reopened.
    const sameBinding = !snapshot || ((!snapshot.provider || snapshot.provider === run.current.provider)
      && (!snapshot.model || snapshot.model === run.current.model));
    const now = this.clock();
    const plan = planAgentLoss({
      restorable: snapshot !== null && snapshot.restorable && sameBinding, reopens, reopenedAt: recovery?.reopenedAt, outcome: recovery?.reopened,
    }, now, LOSS_LIMITS);
    if (plan.action === "replace") return false;
    if (plan.action === "wait") return true;
    // A reopen revives the same agent, so it needs the same standing as a resume.
    if (plan.action === "reopen" && await this.holdUnlessAllowed(run, snapshot ? { ...snapshot, status: "idle" } : snapshot)) return true;
    if (plan.action === "hold") return this.holdForPerson(run, "its reopen has no confirmed outcome; the agent is kept as it is");
    const claimed = await this.patchLive(run, latest => {
      const mine = latest.recovery?.epoch === latest.attempts ? latest.recovery : undefined;
      if ((mine?.reopens ?? 0) !== reopens) return undefined;
      return this.note({ ...latest, recovery: { ...mine, epoch: latest.attempts, reopens: reopens + 1, reopenedAt: now, reopened: "requested", probeFailures: mine?.probeFailures ?? 0 } },
        "reconciled", { agentId: latest.current.agentId, note: "reopening its closed session" });
    });
    if (!claimed) return true;
    let outcome: "completed" | "ambiguous" = "completed";
    await port.reopen(run.current.agentId).catch(() => { outcome = "ambiguous"; });
    await this.patchLive(run, latest => latest.recovery?.epoch === latest.attempts && latest.recovery.reopened === "requested"
      ? { ...latest, recovery: { ...latest.recovery, reopened: outcome } } : undefined);
    return true;
  }

  /** Paseo could not be read. After the lease expired this is counted, never taken as proof that the agent is gone. */
  private async recordProbeFailure(seen: RunRecord): Promise<void> {
    if (!seen.current || seen.status !== "running") return;
    const now = this.clock();
    await this.patchLive(seen as RunRecord & { current: NonNullable<RunRecord["current"]> }, latest => {
      const lease = runLease(latest);
      if (!lease) return undefined;
      const recovery = latest.recovery?.epoch === latest.attempts ? latest.recovery : undefined;
      const outcome = planProbeFailure(recovery ? { failures: recovery.probeFailures, failedAt: recovery.probeFailedAt } : undefined, lease, now, PROBE_LIMITS);
      // Once the budget is spent and a person was asked, further failures write nothing.
      if (outcome.status === "skip" || (outcome.status === "exhausted" && recovery && recovery.probeFailures >= PROBE_LIMITS.maxFailures && latest.attention)) return undefined;
      const next: RunRecord = { ...latest, recovery: { reopens: 0, ...recovery, epoch: latest.attempts, probeFailures: outcome.failures, probeFailedAt: outcome.failedAt } };
      return outcome.status === "exhausted" && !latest.attention
        ? this.note({ ...next, attention: true }, "stalled", { agentId: latest.current.agentId, note: "Paseo cannot be read; the agent is kept as it is" })
        : next;
    });
  }

  /** Clears the failure count after a successful read. Undefined means the run is no longer the attempt that was observed. */
  private async clearProbeFailures(run: RunRecord): Promise<RunRecord | undefined> {
    if (!run.recovery?.probeFailures) return run;
    return this.patchLive(run as RunRecord & { current: NonNullable<RunRecord["current"]> }, latest => latest.recovery
      ? { ...latest, recovery: { ...latest.recovery, probeFailures: 0, probeFailedAt: undefined } } : undefined) ?? undefined;
  }

  /**
   * The last time a running agent made progress, when it has been quiet for longer than the threshold. With a live
   * coordinator lease the snapshot is classified as active, inactive, interrupted or obsolete; a run without a lease
   * keeps the older threshold so records written before the lease existed still work.
   */
  private stalledSince(run: RunRecord, snapshot: AgentSnapshot): number | undefined {
    if (this.stallMs <= 0 || snapshot.status !== "running" || snapshot.pendingPermissions > 0 || !run.current) return undefined;
    // Without any update time from the runtime there is no progress to measure: never report a stall.
    if (snapshot.updatedAt == null && snapshot.turnStartedAt == null) return undefined;
    const now = this.clock();
    if (run.lease && run.lease.agentId === run.current.agentId && run.lease.epoch === run.attempts) {
      const lease = {
        agent: run.lease.agentId, epoch: run.lease.epoch, checkpoint: run.id,
        acquiredAt: run.lease.acquiredAt, expiresAt: run.lease.expiresAt,
      };
      const observation = this.observe(run, snapshot, now);
      const activity = observation
        ? classifyCoordinator(lease, observation, now, { observationAge: this.leaseMs, progressAge: this.stallMs })
        : "unknown";
      return activity === "obsolete" ? observation?.turn?.progressedAt : undefined;
    }
    const last = Math.max(snapshot.updatedAt ?? 0, snapshot.turnStartedAt ?? 0);
    return last > 0 && now - last > this.stallMs ? last : undefined;
  }

  /** A normalized, timestamp-clamped observation of the agent for the pure watchdog classifier. */
  private observe(run: RunRecord, snapshot: AgentSnapshot, now: number): SessionObservation | undefined {
    if (!run.current) return undefined;
    const base = { agent: run.current.agentId, epoch: run.attempts, observedAt: now };
    if (snapshot.archived || snapshot.status === "closed") return { ...base, state: "missing" };
    if (snapshot.status === "error") return { ...base, state: "interrupted" };
    if (snapshot.status !== "running") return { ...base, state: "idle" };
    const startedAt = Math.min(snapshot.turnStartedAt ?? run.current.startedAt, now);
    const progressedAt = Math.min(Math.max(snapshot.updatedAt ?? startedAt, startedAt), now);
    return { ...base, state: "running", turn: { id: `${run.id}-a${run.attempts}`, startedAt, progressedAt } };
  }

  /**
   * Renews the coordinator lease from a live runtime snapshot in one conditional store update. A missing, closed,
   * archived or errored agent renews nothing; a changed agent or attempt is never renewed by this run.
   */
  private async heartbeat(run: RunRecord, snapshot: AgentSnapshot | null, now: number): Promise<RunRecord> {
    if (!run.current || !snapshot || snapshot.archived || snapshot.status === "closed" || snapshot.status === "error") return run;
    const agent = run.current.agentId;
    const attempts = run.attempts;
    let updated: RunRecord | undefined;
    await this.deps.store.update(state => {
      const latest = state.runs.find(entry => entry.id === run.id);
      if (!latest || !latest.current || latest.current.agentId !== agent || latest.attempts !== attempts || TERMINAL.has(latest.status)) {
        return { result: undefined };
      }
      const current = latest.lease && latest.lease.agentId === agent && latest.lease.epoch === attempts ? latest.lease : undefined;
      const acquiredAt = Math.min(current?.acquiredAt ?? latest.current.startedAt, now);
      const progressedAt = current?.progressedAt ?? acquiredAt;
      // Renew at the halfway point only: frequent agent updates do not each write the store.
      if (current && now - progressedAt < Math.max(1, Math.floor(this.leaseMs / 2))) {
        updated = latest;
        return { result: undefined };
      }
      const lease = { epoch: attempts, agentId: agent, acquiredAt, progressedAt: now, expiresAt: now + this.leaseMs };
      const next: RunRecord = { ...latest, lease, updatedAt: now };
      updated = next;
      return { result: undefined, next: runsState.parse({ runs: state.runs.map(entry => (entry.id === run.id ? next : entry)) }) };
    });
    return updated ?? run;
  }

  /**
   * A root that follows an adopted checkout delivers from a worktree of its own, apart from its agent's checkout, so what
   * its workers delivered can be integrated while the coordinator is still working: dependents waiting for those commits
   * start, without waiting for the coordinator to go idle. Returns whether it acted (the caller then stops, its record is stale).
   */
  private async integrateEarly(run: RunRecord, children: RunRecord[]): Promise<boolean> {
    if (!this.deps.git || run.parentRunId !== null || !run.adopted || run.local || !isIntegrationTarget(run)) return false;
    if (!children.some(child => child.status === "delivered" && child.gitPlan && child.delivery?.state === "local")) return false;
    await this.integrateChildren(run, children);
    // Only a blocked integration changes the coordinator itself (it fails); otherwise its reconciliation goes on.
    const fresh = await this.find(run.id);
    return !fresh || TERMINAL.has(fresh.status);
  }

  /**
   * The integration target of a native root, prepared once (see `GitDelivery.prepareIntegration`). Returns the root as
   * it is when it needs none (not native, no Git, a target already exists), the updated root once prepared, null when
   * the checkout is not a repository, and false when it could not be prepared now (the writer waits, visibly).
   */
  private async integrationTarget(parent: RunRecord): Promise<RunRecord | null | false> {
    if (!this.deps.git || parent.parentRunId !== null || !parent.adopted || parent.local || parent.gitPlan || originOf(parent) !== "native") return parent;
    let plan: RunGitPlan | null;
    try {
      plan = await this.deps.git.prepareIntegration(parent, parent.title ?? (parent.prompt === ADOPTED_PROMPT ? null : (parent.prompt.split(/\r?\n/, 1)[0] ?? null)));
    } catch (error) {
      const reason = error instanceof Error ? error.message : "isolation_unverified";
      if (!parent.attention) await this.save(this.note({ ...parent, attention: true }, "stalled", { note: clip(`integration target not ready: ${reason}`, 120) ?? undefined }));
      return false;
    }
    if (!plan) return null;
    const latest = (await this.find(parent.id)) ?? parent;
    const updated: RunRecord = { ...latest, gitPlan: plan };
    await this.save(updated);
    return updated;
  }

  private async integrateChildren(original: RunRecord, children: RunRecord[]): Promise<RunRecord[] | null> {
    const git = this.deps.git;
    const run = original;
    if (!git || !run.gitPlan) return children;
    if (children.some(child => !WRITERS.has(child.capability) && child.status === "running")) return null;
    for (const child of children) {
      if (!child.gitPlan || child.status !== "delivered") continue;
      if (child.delivery?.state === "pending") await this.advanceDelivery(child);
      const fresh = (await this.find(child.id)) ?? child;
      if (fresh.delivery?.state === "no_changes" || fresh.delivery?.state === "integrated") continue;
      if (fresh.delivery?.state !== "local" && fresh.delivery?.state !== "blocked") return null;
      const outcome = fresh.delivery.state === "local" ? await git.integrate(fresh, run) : fresh.delivery;
      const delivered = { ...fresh, delivery: outcome };
      await this.save(delivered);
      if (outcome.state === "integrated") await this.advanceDelivery(delivered);
      if (outcome.state === "blocked") {
        await this.save(this.note({ ...run, status: "failed", attention: true,
          delivery: { state: "blocked", reason: outcome.reason, retained: true },
          error: "Delegated Git integration stopped. Review the child and coordinator branches." }, "failed"));
        return null;
      }
    }
    return (await this.list()).filter(entry => entry.parentRunId === run.id);
  }

  private async sendReport(run: RunRecord, children: RunRecord[], key: string): Promise<void> {
    await this.deps.port.send(run.current!.agentId, childReport(children), key);
    await this.save({ ...run, reported: true, pending: null });
  }

  private async advanceDelivery(original: RunRecord): Promise<void> {
    const git = this.deps.git;
    let run = original;
    if (!git || !run.gitPlan?.cwd && !run.adopted) return;
    let delivery = run.delivery;
    // An adopted run that ended without an answer leaves its checkout to the person: there is nothing to deliver.
    if (run.adopted && !run.gitPlan && (run.status === "failed" || run.status === "cancelled") && delivery?.state === "pending") {
      await this.save({ ...run, delivery: { state: "unmanaged" } });
      return;
    }
    if (run.status === "delivered" && (delivery?.state === "pending" ||
        delivery?.nextAt !== undefined && this.clock() >= delivery.nextAt)) {
      const previous = delivery;
      const snapshot = run.current && await this.deps.port.snapshot(run.current.agentId);
      if (snapshot && (snapshot.lastUserMessageAt ?? 0) > (run.userBaseline ?? 0)) {
        await this.save({ ...run, delivery: { ...previous, state: "blocked", reason: "checkout_taken_over", nextAt: undefined } });
        return;
      }
      if (run.current && (!snapshot || snapshot.status === "running" || snapshot.status === "initializing" || snapshot.pendingPermissions)) return;
      const settings = await this.deps.readSettings();
      if (!settings) return;
      if (run.adopted && !run.gitPlan?.cwd) {
        // The agent's own checkout is only read. Delivery happens from a separate worktree of the same repository.
        const first = run.prompt === ADOPTED_PROMPT ? null : (run.prompt.split(/\r?\n/, 1)[0] ?? null);
        const prepared = await git.adopt(run, run.title ?? first);
        if (!prepared.plan) {
          await this.save({ ...run, delivery: prepared.delivery });
          return;
        }
        run = { ...run, gitPlan: prepared.plan, delivery: prepared.delivery };
        await this.save(run);
      }
      if (run.adopted && isIntegrationTarget(run)) {
        // The coordinator's own work, done in its checkout, joins its workers' in the integration target first.
        const folded = await git.foldCheckout(run);
        if (folded) {
          await this.save({ ...run, delivery: { ...previous, ...folded } });
          return;
        }
      }
      delivery = await git.deliver(run, settingsForRun(settings, run));
      if (run.local?.policyId) delivery = { ...delivery, retained: true };
      await this.save({ ...run, delivery });
    }
    const local = delivery?.state === "no_changes" || delivery?.state === "remote_denied" || delivery?.state === "integrated" ||
      delivery?.state === "local" && !run.parentRunId;
    const cancelled = run.status === "cancelled" && !run.pending &&
      delivery?.reason !== "checkout_taken_over" && delivery?.reason !== "operation_uncertain";
    if (!run.local?.policyId && run.gitPlan?.cwd && !delivery?.retired && (local || delivery?.state === "direct" || delivery?.state === "merged" || cancelled) &&
        (this.deps.port.worktreeInactive || run.adopted)) {
      const retired = await git.retire({ ...run, delivery }, async () => {
        const tasks = await this.list();
        if (tasks.some(entry => entry.id !== run.id && !TERMINAL.has(entry.status) &&
            (entry.gitPlan?.cwd === run.gitPlan!.cwd || entry.cwd === run.gitPlan!.cwd))) return false;
        // The delivery worktree of an adopted run is created by Zelqio Flow and has no agent or Paseo workspace.
        if (run.adopted) return true;
        const owners = run.history.flatMap(event => event.agentId ? [event.agentId] : []);
        if (run.current) owners.push(run.current.agentId);
        return this.deps.port.worktreeInactive!(run.gitPlan!.workspaceId!, run.gitPlan!.cwd!, owners);
      });
      if (retired || !delivery?.retained) {
        await this.save({ ...run, delivery: { state: "pending", ...delivery, retired, retained: !retired } });
      }
    }
  }

  /**
   * A native run asked for another agent (a handoff recorded before this rule, a recovery, a persisted target). The
   * request is dropped and the session stays with its own agent, which is waited for or resumed under the same
   * permissions. With no agent left to wait for the run ends visibly. Never creates, never routes.
   */
  private async withholdHandoff(run: RunRecord): Promise<void> {
    const cleared: RunRecord = { ...run, handoff: undefined, pending: run.pending?.kind === "create" ? null : run.pending };
    if (!run.current || run.status === "queued") {
      await this.failNative(cleared);
      return;
    }
    const note = withheldNote(run);
    const alreadyNoted = run.history.at(-1)?.note?.includes(note) === true;
    const resumeAt = run.resumeAt ?? this.clock() + this.recheckMs;
    const waiting: RunRecord = { ...cleared, status: "waiting_quota", resumeAt, verifyAfter: run.status === "waiting_quota" && run.verifyAfter !== undefined ? run.verifyAfter : Math.max(resumeAt, this.clock()), attention: false, stall: undefined };
    await this.save(alreadyNoted ? waiting : this.note(waiting, "waiting", { agentId: run.current.agentId, note }));
  }

  /** The agent of a native run is gone and nothing else may stand in for it: the run ends, visibly and with its attempt settled. */
  private async failNative(run: RunRecord): Promise<void> {
    await this.save(this.note({ ...run, status: "failed", pending: null, handoff: undefined, resumeAt: null, attention: true, stall: undefined,
      error: "The agent is no longer available and its permissions cannot be reproduced on a replacement." }, "failed", { agentId: run.current?.agentId, note: withheldNote(run) }));
  }

  /** Records the replacement chosen for a quota handoff before the new agent is created, so a restart cannot lose or change it. */
  private async prepareHandoff(run: RunRecord, prompt: string, target: RoutingTarget, reason: "quota" | "agent_lost" = "quota"): Promise<RunRecord> {
    // Invariant of the handoff record: a native run never gets one, whichever path got here.
    if (!replaceable(run)) throw new ZelqioError("invalid_input", withheldNote(run));
    const prepared: RunRecord = {
      ...run,
      handoff: {
        key: `${run.id}-a${run.attempts + 1}`, reason, fromAgentId: run.current!.agentId, fromEpoch: run.attempts,
        target: { provider: target.provider, model: target.model }, prompt,
      },
    };
    await this.save(prepared);
    return prepared;
  }

  /** The current agent is gone: hand the work to a replacement when attempts and an authorized target remain. */
  private async reassignLost(run: RunRecord, children: RunRecord[], quotaWait = false): Promise<boolean> {
    if (run.local?.localOnly) return this.failRestricted(run);
    if (!replaceable(run)) {
      await this.failNative(run);
      return true;
    }
    if (run.attempts >= this.maxAttempts) return false;
    let target: RoutingTarget | undefined;
    try {
      // The wait of a limit that already passed does not exclude the same provider for the replacement.
      // A run waiting for quota keeps that wait: losing the agent does not show that the quota came back.
      const suspended = quotaWait ? run.suspended : Object.fromEntries(Object.entries(run.suspended).filter(([name]) => name !== run.current!.provider));
      target = (await this.choose({ ...run, suspended }, await this.context(), { continuity: quotaWait ? undefined : run.current ?? undefined, suspended })).selected ?? undefined;
    } catch {
      return false;
    }
    if (!target) return false;
    const activity = (await this.deps.port.recentActivity(run.current!.agentId).catch(() => "")) ?? "";
    const prompt = handoffPrompt(run, activity, "its agent is no longer available") + (children.length ? `

${childReport(children)}` : "");
    await this.deps.attempts.settle({ key: `${run.id}-a${run.attempts}`, outcome: "failed", evidenceRef: "agent_lost" }).catch(() => undefined);
    const prepared = await this.prepareHandoff({ ...run, handledError: null, attention: false, stall: undefined, resumeAt: null }, prompt, target, "agent_lost");
    await this.launch(prepared, null);
    return true;
  }

  /** A local-only run lost its agent or its limit: its authorization was used, so it ends here. Never a retry on local. */
  private async failRestricted(run: RunRecord): Promise<boolean> {
    await this.deps.attempts.settle({ key: `${run.id}-a${run.attempts}`, outcome: "failed", evidenceRef: "local-restricted" }).catch(() => undefined);
    await this.save(this.note({ ...run, status: "failed", pending: null, resumeAt: null, attention: false, stall: undefined, error: LOCAL_RESTRICTED }, "failed", { agentId: run.current?.agentId }));
    return true;
  }

  /** The provider of the current agent reached a limit: keep the work, then reassign or wait. */
  private async exhausted(run: RunRecord, message: string, hintedReset: number | undefined, transient: boolean, fromReply = false): Promise<void> {
    const current = run.current!;
    const now = this.clock();
    if (run.prompt === ADOPTED_PROMPT) {
      const first = await this.deps.port.firstUserMessage(current.agentId).catch(() => null);
      if (first) run = { ...run, prompt: clip(first, 20_000) ?? run.prompt };
    }
    let ctx;
    try {
      ctx = await this.context();
    } catch {
      return; // Try again on the next pass; nothing was changed.
    }
    const quotas = providerQuotas(ctx.usage, now);
    const reportedReset = quotas.get(current.provider)?.resetsAt;
    const base = hintedReset ?? reportedReset ?? now + (transient ? Math.min(this.defaultWaitMs, 2 * 60_000) : this.defaultWaitMs);
    // A short margin after the reset, so the first request is not sent at the very second the window opens.
    const resumeAt = base + (hintedReset !== undefined || reportedReset !== undefined ? 30_000 : 0);
    const suspended = { ...run.suspended, [current.provider]: now };
    // A transient rate limit says nothing about the plan's quota, so only a real limit is remembered for the next runs.
    // A local model has no plan quota to remember, and a local run never waits to be resumed on local: that would be a retry.
    const onLocal = run.local !== undefined && sameTarget(current, run.local.target);
    if (run.local?.localOnly) { await this.failRestricted(run); return; }
    if (!transient && !onLocal) await this.deps.exhaustion?.remember(current.provider, hintedReset ?? reportedReset).catch(() => undefined);
    let working = this.note({ ...run, suspended, handledError: redactSecrets(message) }, "exhausted", {
      provider: current.provider, model: current.model, agentId: current.agentId, ...(fromReply ? { note: "from the last reply" } : {}),
    });
    await this.deps.attempts.settle({ key: `${run.id}-a${run.attempts}`, outcome: "failed", evidenceRef: "quota" }).catch(() => undefined);

    const withheld = !replaceable(run);
    if (run.attempts < this.maxAttempts && !withheld) {
      const decision = await this.choose(working, ctx, { continuity: current, suspended });
      const alternative = decision.selected;
      if (alternative && alternative.provider !== current.provider) {
        const activity = (await this.deps.port.recentActivity(current.agentId).catch(() => "")) ?? "";
        working = await this.prepareHandoff({ ...working, handledError: null, attention: false, stall: undefined }, handoffPrompt(run, activity), alternative);
        await this.launch(working, null);
        return;
      }
    }
    if (onLocal) {
      await this.save(this.note({ ...working, status: "failed", pending: null, error: "The local model reached a limit and no authorization remains.", attention: false, stall: undefined }, "failed"));
      return;
    }
    working = this.note({ ...working, status: "waiting_quota", resumeAt, verifyAfter: Math.max(resumeAt, now), attention: false, stall: undefined }, "waiting", {
      provider: current.provider, model: current.model, agentId: current.agentId,
      note: `until ${new Date(resumeAt).toISOString()}${withheld ? ` (${withheldNote(run)})` : ""}`,
    });
    await this.save(working);
  }

  private async stopForTakeover(run: RunRecord, snapshot: AgentSnapshot): Promise<boolean> {
    // Older runs, and native prompts sent without a message ID, may have no user timestamp at exhaustion.
    const baseline = run.userBaseline ?? run.history.findLast(event => event.kind === "exhausted")?.at ?? run.createdAt;
    if (snapshot.lastUserMessageAt === null || snapshot.lastUserMessageAt <= baseline) return false;
    await this.save(this.note({ ...run, status: "cancelled", resumeAt: null,
      ...(run.gitPlan ? { delivery: { state: "blocked" as const, reason: "checkout_taken_over", retained: true } } : {}) },
    "cancelled", { agentId: snapshot.id, note: "the user took over" }));
    return true;
  }

  private confirmResume(run: RunRecord): RunRecord {
    const current = run.current!;
    const { [current.provider]: _removed, ...remaining } = run.suspended;
    void _removed;
    const confirmed: RunRecord = { ...run, pending: null, suspended: remaining, handledError: null };
    // Older state could persist the history entry while still leaving the resume pending.
    const alreadyRecorded = run.history.at(-1)?.kind === "resumed";
    return alreadyRecorded ? confirmed : this.note(confirmed, "resumed", {
      provider: current.provider, model: current.model, agentId: current.agentId,
    });
  }

  /** A waiting run reached its check time: resume the same agent when its provider recovered, or hand the work over. */
  private async recover(run: RunRecord): Promise<void> {
    const current = run.current;
    if (!current) return;
    const now = this.clock();
    const snapshot = await this.deps.port.snapshot(current.agentId);
    if (!snapshot || snapshot.archived || (snapshot.status === "closed" && !snapshot.restorable)) {
      if (!snapshot?.archived && await this.reassignLost(run, run.parentRunId === null ? (await this.list()).filter(entry => entry.parentRunId === run.id) : [], true)) return;
      await this.save(this.note({ ...run, status: "failed", error: "The agent is no longer available.", resumeAt: null }, "failed", { agentId: current.agentId }));
      return;
    }
    if (await this.stopForTakeover(run, snapshot)) return;
    if (snapshot.pendingPermissions > 0 || snapshot.status === "running" || snapshot.status === "initializing") {
      await this.save({ ...run, resumeAt: now + this.recheckMs, attention: snapshot.pendingPermissions > 0 });
      return;
    }
    let ctx;
    try {
      ctx = await this.context();
    } catch {
      await this.keepWaiting(run, now + this.recheckMs); // A failed probe is unverified, never a reset.
      return;
    }
    const quota = providerQuotas(ctx.usage, now).get(current.provider);
    // When Paseo reports on the provider, the same agent resumes only on fresh quota, observed after the wait began, that
    // shows availability. A provider Paseo does not report on cannot be verified: it is tried once the wait is over and
    // simply waits again if the limit is still there. With no usage snapshot at all nothing is verified.
    const reported = quota !== undefined;
    // A report that Paseo could not produce for this provider is not the same as no report: nothing is verified.
    const probeFailed = !reported && (ctx.usage?.reports.some(report => report.sourceId === current.provider && report.status !== "available") ?? false);
    // The sample must be newer than the point fixed when the wait began: its start and the announced reset. Never newer
    // than the next check time, nor than a later note on the same wait: those move after unverified checks, so a sample
    // would have to land between a check's schedule and its run. A record from before this field fixes it at its first
    // check, from its last wait entry and its current check time.
    const verifyAfter = run.verifyAfter ?? Math.max(run.history.findLast(entry => entry.kind === "waiting")?.at ?? 0, run.resumeAt ?? 0);
    const verified = reported ? (quota.status === "fresh" && quota.observedAt !== undefined
      && quota.observedAt >= verifyAfter && quota.remainingPct !== null && quota.remainingPct > 0)
      : ctx.usage?.status === "available" && !probeFailed;
    const suspended = reported ? run.suspended : Object.fromEntries(Object.entries(run.suspended).filter(([provider]) => provider !== current.provider));
    const decision = await this.choose({ ...run, suspended }, ctx, { continuity: current, suspended });
    const originalOk = verified && decision.ranked.some(target => target.provider === current.provider && target.model === current.model);
    if (originalOk) {
      // The same agent resumes only while it is still the authorized one under the owner's current policy.
      if (await this.holdUnlessAllowed(run as RunRecord & { current: NonNullable<RunRecord["current"]> }, snapshot)) return;
      const key = `${run.id}-r${run.history.filter(entry => entry.kind === "resumed").length + 1}`;
      const marked: RunRecord = { ...run, suspended, unverifiedChecks: 0, attention: false, status: "running", resumeAt: null, pending: { kind: "resume", key, binding: bindingOf(current) }, handledError: run.handledError };
      await this.save(marked);
      try {
        await this.deps.port.send(current.agentId, "The usage limit was restored. Continue the task from where you stopped.", key);
      } catch (error) {
        await this.save(this.note({ ...marked, status: "waiting_quota", pending: null, resumeAt: now + this.recheckMs, verifyAfter: now }, "waiting", { note: clip(redactSecrets(error instanceof Error ? error.message : "resume failed"), 120) ?? undefined }));
        return;
      }
      await this.deps.exhaustion?.clear([current.provider]).catch(() => undefined);
      await this.save(this.confirmResume(marked));
      return;
    }
    const alternative = decision.selected;
    if (alternative && alternative.provider !== current.provider && run.attempts < this.maxAttempts && replaceable(run)) {
      const activity = (await this.deps.port.recentActivity(current.agentId).catch(() => "")) ?? "";
      await this.launch(await this.prepareHandoff({ ...run, suspended, unverifiedChecks: 0, attention: false }, handoffPrompt(run, activity), alternative), null);
      return;
    }
    await this.keepWaiting({ ...run, suspended, verifyAfter }, Math.max(now + this.recheckMs, quota?.resetsAt ?? 0));
  }

  /**
   * Whether this run's own agent may be acted on again (resumed, reopened, sent a report): the one control for every
   * recovery path. The agent must still be the one that was authorized (same provider, model and provider session), and
   * a coordinator must still confirmably receive the coordination tools under the owner's policy now. Unverifiable means no.
   */
  private async mayActOn(run: RunRecord & { current: NonNullable<RunRecord["current"]> }, snapshot: AgentSnapshot | null,
    authorized: { provider: string; model: string; sessionId?: string | null } | null = run.current): Promise<{ ok: true } | { ok: false; reason: string }> {
    // A side effect recorded earlier is bound to the identity that authorized it then, not to whatever the run is bound to
    // now: a later reconciliation of the same agent under another provider, model or session is not that authorization.
    if (!authorized) return { ok: false, reason: "authorization_unrecorded" };
    if (!snapshot || snapshot.archived) return { ok: false, reason: "agent_unverified" };
    if (!snapshot.provider || !snapshot.model || snapshot.provider !== authorized.provider || snapshot.model !== authorized.model
      || run.current.provider !== authorized.provider || run.current.model !== authorized.model) {
      return { ok: false, reason: "provider_changed" };
    }
    const session = authorized.sessionId ?? run.current.sessionId ?? null;
    if (session && snapshot.sessionId !== session) return { ok: false, reason: "session_changed" };
    // Every root that coordinates receives the coordination tools: a native root of any role (older ones were adopted as
    // developers), or a coordinator. Its tools must still be confirmed under the owner's policy now.
    if (run.parentRunId === null && (run.capability === "coordinate" || originOf(run) !== "zelqio") && this.deps.readTools) {
      const view = await this.deps.readTools().catch(() => null);
      if (!view) return { ok: false, reason: "coordination_tools_unverified" };
      if (!coordinationToolsAvailable(view, run.current.provider)) return { ok: false, reason: "coordination_tools_unavailable" };
    }
    return { ok: true };
  }

  /** Records, once, why a recovery step did not act, and leaves the run as it is for a person. */
  private async holdUnlessAllowed(run: RunRecord & { current: NonNullable<RunRecord["current"]> }, snapshot: AgentSnapshot | null,
    authorized: { provider: string; model: string; sessionId?: string | null } | null = run.current): Promise<boolean> {
    const allowed = await this.mayActOn(run, snapshot, authorized);
    if (allowed.ok) return false;
    await this.patchHeld(run, `not resumed: ${allowed.reason}`);
    return true;
  }

  private async patchHeld(run: RunRecord & { current: NonNullable<RunRecord["current"]> }, why: string): Promise<void> {
    const waiting = run.status === "waiting_quota";
    const latest = (await this.find(run.id)) ?? run;
    if (latest.current?.agentId !== run.current.agentId || TERMINAL.has(latest.status)) return;
    const noted = latest.history.at(-1)?.note === why;
    const next: RunRecord = { ...latest, attention: true, ...(waiting ? { resumeAt: Math.max(latest.resumeAt ?? 0, this.clock() + this.recheckMs) } : {}) };
    await this.save(noted ? next : this.note(next, "stalled", { agentId: run.current.agentId, note: why }));
  }

  /** Nothing verified the reset: keep waiting (never failed), and ask for a person only after repeated unverified checks. */
  private async keepWaiting(run: RunRecord, resumeAt: number): Promise<void> {
    const unverifiedChecks = (run.unverifiedChecks ?? 0) + 1;
    const flagged = unverifiedChecks >= MAX_UNVERIFIED_CHECKS;
    // After the person was asked, the checks back off (never faster than the normal interval, at most every 6 hours).
    const backoff = flagged ? Math.min(this.recheckMs * 2 ** (unverifiedChecks - MAX_UNVERIFIED_CHECKS + 1), 6 * 60 * 60_000) : 0;
    const waiting: RunRecord = { ...run, unverifiedChecks, resumeAt: Math.max(resumeAt, this.clock() + backoff), attention: flagged };
    await this.save(flagged && !run.attention ? this.note(waiting, "waiting", {
      note: `The usage limit could not be verified as over after ${unverifiedChecks} checks; still waiting.`,
    }) : waiting);
  }
}

/** Ids of the delegated tasks whose dependencies form a cycle, judged per coordinator. Missing dependencies are handled where they are read. */
function cyclicTasks(runs: readonly RunRecord[]): ReadonlySet<string> {
  const found = new Set<string>();
  const parents = new Set(runs.filter(run => run.parentRunId).map(run => run.parentRunId!));
  for (const parent of parents) {
    const children = runs.filter(run => run.parentRunId === parent);
    const ids = new Set(children.map(child => child.id));
    const graph = compileTaskGraph(children.map(child => ({ id: child.id, dependencies: child.dependsOn.filter(id => ids.has(id)) })));
    if (!graph.ok && graph.reason === "cycle") for (const id of graph.tasks) found.add(id);
  }
  return found;
}
