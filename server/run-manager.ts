import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { ZelqioError } from "../shared/errors";
import type { ProviderCatalogData } from "../shared/providers";
import type { RolesConfig } from "../shared/roles";
import { runsState, type RunReview, type RunGitPlan, type RunLocalAuthorization, type RunRecord, type RunsState, recordedBaseRef } from "../shared/runs";
import { deriveSessionState, type SessionState } from "../shared/session-state";
import { normalizeProjectKey, recordedValues, resolveSettings, settingsForRun } from "../shared/scoped-settings";
import { modelFundingOf, type SessionOverride, type ZelqioSettings } from "../shared/settings";
import type { UsageSnapshot } from "../shared/usage";
import type { AttemptJournal } from "./attempt-journal";
import { chooseEffort, estimateComplexity } from "./effort";
import type { ProviderExhaustion } from "./provider-exhaustion";
import { deliveryNotice, type DeliveryNotice } from "./delivery-notice";
import type { GitDelivery } from "./git-delivery";
import { deriveModelFacts, providerQuotas } from "./model-facts";
import type { ModelAvailability } from "./local-availability";
import { classifyFailure, limitFromReply, redactSecrets } from "./quota-signal";
import { resolveRoles } from "./roles";
import { heldForOwner, localGrant, localScopeDigest, LOCAL_AUTHORIZATION_TTL_MS, MAX_OPEN_LOCAL_PROPOSALS } from "./local-authorization";
import { checkLocalPolicyPaths, localPolicyRevision, resolveLocalPolicy, type LocalPolicyUsage } from "./local-policy";
import { route, type RoutingTarget } from "./router";
import type { VersionedStore } from "./store";
import { usableCoordinationLocation, type CoordinatorPreview } from "../shared/coordination";
import { inspectCoordinationContext, type CoordinationContext, type CoordinationWorkspaceEntry } from "./coordination-projects";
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
  /** When the user last wrote to the agent, in epoch milliseconds. Used to notice that a person took over. */
  lastUserMessageAt: number | null;
  /** When Paseo last updated the agent, in epoch milliseconds. Absent when the source cannot say. */
  updatedAt?: number | null;
  /** When the turn in progress started, in epoch milliseconds. */
  turnStartedAt?: number | null;
  /** Paseo waits on work the agent started, whatever its lifecycle says: it can start another turn by itself. */
  waiting?: boolean;
}

const NO_TOOLS = "Paseo opened this coordinator without coordination tools";
const RESUME_ABSENT = "The timeline does not hold the resume; it is not sent again until a person checks the agent.";
const BUDGET_UNCONFIRMED = "The local time budget is over, but Paseo has not confirmed that the agent stopped.";

/** What stands for the session of an agent whose provider has reported none. */
export const standInSession = (agentId: string) => `agent:${agentId}`;

/** How often and for how long a launch waits for its coordinator's provider session: 250 ms, at most 30 s. */
const SESSION_BIND_PAUSE_MS = 250;
const SESSION_BIND_ATTEMPTS = 120;
/** The longest an authority check waits for the launch of its own agent. */
const SESSION_WAIT_MS = 35_000;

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

/**
 * Mode ids mean different things in different providers, so each one is named: Claude's `auto` reviews prompts by itself,
 * while Codex's `auto` is its default approval flow, which asks the person, and its automatic review is `auto-review`.
 * A provider not listed keeps its own permission settings. None of these modes skips permission prompts.
 */
const automaticReview = new Map([["claude", "auto"], ["codex", "auto-review"]]);
const supervisedFallback = new Map([["codex", "auto"]]);

/** The mode a writer in its own worktree starts with: the automatic review, or else the supervised default. */
export function nativeReviewMode(provider: string, modes: Array<{ id: string }>): string | undefined {
  return [automaticReview.get(provider), supervisedFallback.get(provider)].find(id => modes.some(mode => mode.id === id));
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
  /** OpenCode's Auto Accept. Only ever switched off: nothing here can turn automatic approval on. */
  autoAccept?: false;
}

/**
 * Whether a sent message is in the agent's timeline, by its own identifier. `latest`: it is the last user message and the
 * agent produced output in its turn. `superseded`: it is, and a later user message exists. `absent`: the whole history
 * does not hold it and the last user message still carries an identifier of the same run.
 */
export type MessageEvidence = "latest" | "superseded" | "absent" | "unknown";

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
  /** Absent or `unknown` keeps the judgement based on the agent's state. */
  messageEvidence?(agentId: string, messageId: string): Promise<MessageEvidence>;
  stop(agentId: string): Promise<void>;
  /** The final answer of the latest turn, if any. */
  lastReply(agentId: string): Promise<string | null>;
  /** A short transcript tail used to brief a replacement agent. */
  recentActivity(agentId: string): Promise<string>;
  /** Zelqio tools whose last call in the agent's final turn failed. Optional: absent means it cannot be told. */
  failedTools?(agentId: string): Promise<string[]>;
  /** Whether the agent's recent timeline holds a call to a Zelqio coordination tool. Null when it cannot be read. */
  usedTools?(agentId: string): Promise<boolean | null>;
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
  /** Tells the person about a coordination's delivery, without waiting for the notification. It never changes the delivery. */
  announce?(notice: DeliveryNotice): Promise<unknown>;
  /** Enables filesystem and run-record validation for coordination on the daemon. */
  verifyCoordinationContext?: boolean;
  readCatalog(): Promise<ProviderCatalogData>;
  readUsage(): Promise<UsageSnapshot | null>;
  readSettings(): Promise<ZelqioSettings | null>;
  /** The user's role edits and custom roles. Built-in roles apply when absent. */
  readRoles?(): Promise<RolesConfig>;
  clock?: () => number;
  sessionWaitMs?: number;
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
const LOCAL_RESTRICTED = "The task is restricted to local inference and no authorization remains.";
const TERMINAL = new Set<RunRecord["status"]>(["delivered", "failed", "cancelled"]);
const MAX_CHILDREN = 8;
const MAX_HISTORY = 200;

/** Whether the pending resume was once found missing from the timeline. */
function resumeHeld(run: RunRecord): boolean {
  if (run.pending?.kind !== "resume") return false;
  const last = run.history.map(entry => entry.kind).lastIndexOf("resumed");
  return run.history.slice(last + 1).some(entry => entry.note === RESUME_ABSENT);
}

/** The newest entries, never losing the note that holds a pending resume: that would release it with no evidence. */
export function trimHistory(run: RunRecord): RunRecord["history"] {
  const kept = run.history.slice(-MAX_HISTORY);
  if (!resumeHeld(run) || resumeHeld({ ...run, history: kept })) return kept;
  return [[...run.history].reverse().find(entry => entry.note === RESUME_ABSENT)!, ...kept.slice(1)];
}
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
  /** The coordinator launch in progress: its agent may call a tool before the launch has stored it. */
  private launching: { runId: string; done: Promise<void> } | undefined;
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

  async coordinationContext(cwd: string, project: string, entry?: CoordinationWorkspaceEntry, offerRecovery = false): Promise<CoordinationContext> {
    if (!this.deps.git) return { location: "unverifiable" } as const;
    return inspectCoordinationContext(this.deps.git, await this.storedRuns(), cwd, project, entry, offerRecovery);
  }

  /** Runs a maintenance step (retention, deleting local state) between the mutations of this manager, never during one. */
  maintain<T>(work: () => Promise<T>): Promise<T> {
    return this.exclusive(work);
  }

  private async projectWorkflow(run: RunRecord) {
    const settings = await this.deps.readSettings();
    return settings ? resolveSettings(settings, { project: run.projectKey ?? run.cwd }).values.workflow : undefined;
  }

  /**
   * `key` makes one request idempotent: while the run it created is stored, repeating it returns that run (in whatever state,
   * never reopened) instead of creating another. A key reused for another goal or directory is refused.
   */
  submit(input: { prompt: string; cwd: string; title?: string; role?: string; capability?: RunRecord["capability"]; complexity?: RunRecord["complexity"]; key?: string; base?: { ref: string; sha: string; remote?: string } | null; projectKey?: string } & SessionOverride, entry?: CoordinationWorkspaceEntry): Promise<RunRecord> {
    return this.exclusive(async () => {
      const asked = this.queuedRun(input);
      const kind = (run: RunRecord) => JSON.stringify([run.prompt, run.cwd, run.role, run.capability, run.overrides?.strategy ?? null, run.overrides?.mode ?? null]);
      const startsFrom = (plan: RunRecord["gitPlan"]) => input.base === null ? !plan
        : plan?.baseRef === recordedBaseRef(input.base!) && plan.baseSha === input.base!.sha;
      if (input.key) {
        const existing = (await this.list()).find(entry => entry.parentRunId === null && entry.delegationKey === input.key);
        if (existing) {
          if (kind(existing) !== kind(asked)) throw new ZelqioError("invalid_input", "This request key was already used for another request.");
          // Never answer for another base than the one on screen, and never create a second coordinator for the key.
          if (input.base !== undefined && !startsFrom(existing.gitPlan)) {
            throw new ZelqioError("invalid_input", `This request already created ${existing.id} from another base. Check it in Runs; change the goal to start another.`);
          }
          return existing;
        }
      }
      let run: RunRecord = { ...asked, ...(input.key ? { delegationKey: input.key } : {}) };
      if (!resolveRoles(await this.roles()).some(role => role.id === run.role)) throw new ZelqioError("invalid_input", `Unknown role: ${run.role}`);
      const context = this.deps.verifyCoordinationContext && run.capability === "coordinate"
        ? await this.coordinationContext(run.cwd, entry?.projectRootPath ?? run.projectKey ?? run.cwd, entry) : undefined;
      const location = context?.location;
      if (location && (!usableCoordinationLocation(location) || (location === "directory" && !entry))) {
        const reason = location === "directory" ? "unverifiable" : location;
        throw new ZelqioError("invalid_input", `Coordination directory: ${reason}. Review the project and start again.`);
      }
      if (input.base !== undefined || location) {
        // Only a coordinator always gets its own worktree: pinning another task would move it out of the checkout.
        if (run.capability !== "coordinate") throw new ZelqioError("invalid_input", "Only a coordination can be started from a shown base.");
        // Planned now and stored with the run, so a later start cannot pick up another branch or commit.
        let readable = true;
        let gitPlan = this.deps.git && this.deps.port.createWorktree
          ? await this.deps.git.plan(run.cwd, run).catch(() => { readable = false; return undefined; }) : undefined;
        if (gitPlan && input.base?.remote) {
          // The integration branch is whatever the server reads now, never a ref the caller names.
          const workflow = await this.projectWorkflow(run);
          const found = workflow ? (await this.deps.git!.describeBase(run.cwd, workflow).catch(() => null))?.integration : null;
          if (found && input.base.ref === "refs/remotes/" + found.ref && input.base.sha === found.sha && input.base.remote === found.remote) {
            gitPlan = { ...gitPlan, baseRef: recordedBaseRef(input.base), baseSha: found.sha };
          }
        }
        if (!readable || (context && (context.repository !== gitPlan?.repository || (location !== "directory" && !gitPlan))) ||
            (input.base !== undefined && !startsFrom(gitPlan))) {
          throw new ZelqioError("invalid_input", "The base changed since it was shown, or Git cannot isolate it now. Review it and start again.");
        }
        if (gitPlan) run = { ...run, gitPlan, delivery: { state: "pending" } };
      }
      await this.save(run, true);
      await this.startQueued();
      return (await this.find(run.id)) ?? run;
    });
  }

  /**
   * What `submit` would choose now for a coordinator of this directory: the same routing as a launch, including the
   * availability check of a model the owner configured one for. Read-only: it saves no run, creates nothing and clears no
   * remembered limit. It promises nothing about the coordination tools, which only the session can confirm after it starts.
   * `sources` reads Paseo through the asking request, so that asking never connects the runtime's periodic maintenance.
   */
  async previewCoordinator(cwd: string, sources?: Pick<RunManagerDeps, "readCatalog" | "readUsage">, projectKey?: string, location?: CoordinatorPreview["workspace"]): Promise<CoordinatorPreview> {
    const draft = this.queuedRun({ prompt: "preview", cwd, projectKey, role: "orchestrator", capability: "coordinate" });
    const ctx = await this.context(true, sources);
    const decision = await this.choose(draft, ctx);
    const resolution = resolveSettings(ctx.settings, { project: draft.projectKey ?? cwd });
    let workspace: CoordinatorPreview["workspace"] = location ?? "directory";
    let base: CoordinatorPreview["base"] = null;
    if ((!location || location === "worktree" || location === "managed") && this.deps.git && this.deps.port.createWorktree) {
      try {
        if (await this.deps.git.plan(cwd, draft)) {
          workspace = location ?? "worktree";
          base = await this.deps.git.describeBase(cwd, resolution.values.workflow);
        } else if (location) workspace = "blocked";
      } catch {
        workspace = "blocked";
      }
    }
    const target = decision.selected;
    const modes = ctx.catalog.providers.find(entry => entry.id === target?.provider)?.modes ?? [];
    // What the launch will send for this coordinator: the same condition and the same choice.
    const modeId = base && ctx.settings.nativePermissionReview && target ? nativeReviewMode(target.provider, modes) : undefined;
    return {
      coordinator: target ? { provider: target.provider, model: target.model } : null,
      reasons: target ? [] : [...new Set(decision.excluded.map(entry => entry.reason))],
      strategy: resolution.values.strategy, strategySource: resolution.sources.strategy === "project" ? "project" : "global",
      mode: resolution.values.mode, workflow: resolution.values.workflow, remoteAuthorization: resolution.values.remoteAuthorization,
      ...(resolution.notes.some(note => note.code === "remote_denied_above") ? { remoteAuthorizationNote: "remote_denied_above" } : {}),
      workspace, base,
      permissions: !modeId ? "provider_default" : modeId === automaticReview.get(target!.provider) ? "native_review" : "supervised",
      localExecution: ctx.settings.localExecution.mode, extraUsage: ctx.settings.consumptionOptIn,
    };
  }

  /** `projectKey` is given when `cwd` is a workspace of a project rather than its root, so its settings still apply. */
  private queuedRun(input: { prompt: string; cwd: string; title?: string; role?: string; capability?: RunRecord["capability"]; complexity?: RunRecord["complexity"]; projectKey?: string } & SessionOverride): RunRecord {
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
        projectKey: input.projectKey ?? normalizeProjectKey(input.cwd),
        ...(overrides ? { overrides } : {}),
        dependsOn: [],
        reported: false, outcome: null,
        attention: false,
        result: null,
        error: null,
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
   * the same coordination as a submitted request: its limits are handled, its answer is delivered.
   */
  adopt(input: { agentId: string; provider: string; model: string; cwd: string; prompt?: string; role?: string }): Promise<RunRecord> {
    return this.exclusive(async () => {
      const existing = (await this.list()).find(run => run.current?.agentId === input.agentId);
      if (existing) return existing;
      const now = this.clock();
      const prompt = input.prompt ?? (await this.deps.port.firstUserMessage(input.agentId).catch(() => null)) ?? ADOPTED_PROMPT;
      const id = `run-${randomUUID()}`;
      // The checkout stays where Paseo put it. Its state now is the baseline that tells the run's changes from others.
      const adopted = (await this.deps.git?.baseline(input.cwd)) ?? undefined;
      const global = await this.deps.readSettings().catch(() => null);
      // A model declared as local inference is never adopted as a managed run: running it takes the owner's own per-task authorization.
      const declared = global && Object.hasOwn(global.providers, input.provider) ? global.providers[input.provider] : undefined;
      if (declared && modelFundingOf(declared, input.model) === "local") throw new ZelqioError("invalid_input", "A local model is not adopted.");
      const run: RunRecord = {
        id, prompt: clip(prompt, 20_000) ?? ADOPTED_PROMPT, role: input.role ?? "developer", capability: "implement", complexity: null, cwd: input.cwd,
        status: "running",
        current: { agentId: input.agentId, provider: input.provider, model: input.model, startedAt: now },
        lease: { epoch: 1, agentId: input.agentId, acquiredAt: now, progressedAt: now, expiresAt: now + this.leaseMs },
        attempts: 1, suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: null, title: null, parentRunId: null, projectKey: normalizeProjectKey(input.cwd), dependsOn: [], reported: false, outcome: null, attention: false, result: null, error: null,
        ...(global ? { effective: recordedValues(resolveSettings(global, { project: input.cwd })) } : {}),
        ...(adopted ? { adopted, delivery: { state: "pending" as const } } : this.deps.git ? { delivery: { state: "unmanaged" as const } } : {}),
        history: [{ at: now, kind: "started", provider: input.provider, model: input.model, agentId: input.agentId, note: "adopted" }],
        createdAt: now, updatedAt: now,
      };
      await this.deps.attempts.reserve({ key: `${id}-a1`, task: id, attempt: 1, maxConcurrent: this.maxConcurrent + 8 }).catch(() => undefined);
      await this.deps.attempts.confirmLaunch({ key: `${id}-a1`, agentRef: input.agentId }).catch(() => undefined);
      await this.save(run, true);
      return run;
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
  }): Promise<RunRecord> {
    return this.exclusive(async () => {
      const runs = await this.list();
      const parent = runs.find(run => run.current?.agentId === coordinatorAgentId && run.parentRunId === null
        && (run.status === "running" || run.status === "waiting_quota"));
      if (!parent || parent.local) throw new ZelqioError("invalid_input", "Only a coordinator run can delegate tasks.");
      const parentRun = await this.requireAuthority(parent);
      const children = runs.filter(run => run.parentRunId === parentRun.id);
      const existing = input.key ? children.find(child => child.delegationKey === input.key) : undefined;
      if (existing) return existing;
      if (children.length >= MAX_CHILDREN) throw new ZelqioError("invalid_input", `A run can delegate at most ${MAX_CHILDREN} tasks.`);
      const dependsOn = [...new Set(input.dependsOn ?? [])];
      for (const id of dependsOn) {
        if (!children.some(child => child.id === id)) throw new ZelqioError("invalid_input", `Unknown task to depend on: ${id}`);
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
        ...(capability === "review" ? reviewBinding(input.prompt, [parentRun, ...children]) : {}),
        id: `run-${randomUUID()}`, prompt: input.prompt, role, capability: input.capability ?? "implement",
        complexity: input.complexity ?? null, cwd: parentRun.gitPlan?.cwd ?? parentRun.cwd, status: "queued", current: null, attempts: 0, suspended: {},
        resumeAt: null, pending: null, handledError: null, userBaseline: null, title: clip(input.title, 120),
        parentRunId: parentRun.id, dependsOn, ...(input.key ? { delegationKey: input.key } : {}), reported: false, outcome: null, attention: false, result: null, error: null,
        projectKey: parentRun.projectKey ?? normalizeProjectKey(parentRun.cwd), ...(parentRun.overrides ? { overrides: parentRun.overrides } : {}),
        history: [{ at: now, kind: "queued", note: "delegated" }], createdAt: now, updatedAt: now,
      };
      if (!(await this.saveChildIfAuthoritative(child, parentRun))) {
        throw new ZelqioError("invalid_input", "The coordinator's authority changed before the task was created.");
      }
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
    const root = (await this.storedRuns()).find(run => run.parentRunId === null && run.current?.agentId === agentId);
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
    const verdict = live ? this.verdictOf(run, snapshot) : null;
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
      const root = (await this.list()).find(run => run.parentRunId === null && run.current?.agentId === agentId);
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

  private async report(run: RunRecord, snapshot: AgentSnapshot | null, readOnly = false): Promise<AuthorityReport> {
    return {
      verdict: this.verdictOf(run, snapshot),
      run: { id: run.id, status: run.status, epoch: run.attempts, provider: run.current?.provider ?? null, model: run.current?.model ?? null },
      environment: await this.environmentOf(run, readOnly),
    };
  }

  /**
   * Records the session of the coordinator being launched, so that its first authority check can be confirmed without
   * waiting for the next tick. A provider reports the session as its first turn opens. The stand-in id is never recorded
   * here, because the real one would then read as a session change: an agent that is no longer starting or working and
   * still reports none will not report one.
   */
  private async bindSession(run: RunRecord): Promise<void> {
    const agentId = run.current!.agentId;
    for (let attempt = 0; attempt < SESSION_BIND_ATTEMPTS; attempt += 1) {
      const snapshot = await this.deps.port.snapshot(agentId);
      if (!snapshot?.sessionId || snapshot.archived || snapshot.status === "closed") return;
      if (snapshot.sessionId !== standInSession(agentId)) {
        await this.rebindRoot(run, snapshot);
        return;
      }
      if (snapshot.status !== "initializing" && snapshot.status !== "running") return;
      await new Promise(resolve => setTimeout(resolve, SESSION_BIND_PAUSE_MS));
    }
  }

  /**
   * Resolves once the launch of this agent has recorded its session, waiting a bounded time and never for another
   * operation. It only waits: the binding belongs to the launch, never to whoever asks.
   */
  async sessionBound(agentId: string): Promise<void> {
    const launching = this.launching;
    if (!launching) return;
    const own = (await this.storedRuns()).find(run => run.parentRunId === null && run.current?.agentId === agentId);
    // Stored and either bound or not the one being launched: there is nothing of its own to wait for.
    if (own && (own.current?.sessionId || own.id !== launching.runId)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>(resolve => { timer = setTimeout(resolve, this.deps.sessionWaitMs ?? SESSION_WAIT_MS); });
    await Promise.race([launching.done, limit]).finally(() => clearTimeout(timer));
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
      const updated = { ...next, updatedAt: now, history: trimHistory(next) };
      rebound = updated;
      const runs = state.runs.map(entry => (entry.id === run.id ? updated : entry));
      return { result: undefined, next: runsState.parse({ runs }) };
    });
    return (rebound ?? run) as T;
  }

  /** Delegation and cancellation need a confirmed coordinator and a checkout that can host work. Returns the rebound root. */
  private async requireAuthority(parent: RunRecord): Promise<RunRecord> {
    const snapshot = await this.deps.port.snapshot(parent.current!.agentId).catch(() => null);
    const rebound = await this.rebindRoot(parent, snapshot);
    const root = await this.heartbeat(rebound, snapshot, this.clock());
    const verdict = this.verdictOf(root, snapshot);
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
    // A query: it reads the stored runs outside the manager's mutation queue (a tick can wait on Paseo or Git) and writes
    // nothing. The store still orders it after a file write already in progress.
    const runs = await this.storedRuns();
    const parent = runs.find(run => run.current?.agentId === coordinatorAgentId && run.parentRunId === null);
    return parent ? runs.filter(run => run.parentRunId === parent.id) : [];
  }

  /** Stops one delegated task of this coordinator. */
  cancelChild(coordinatorAgentId: string, childId: string): Promise<RunRecord> {
    return this.exclusive(async () => {
      const runs = await this.list();
      const parent = runs.find(run => run.current?.agentId === coordinatorAgentId && run.parentRunId === null);
      const child = parent ? runs.find(run => run.id === childId && run.parentRunId === parent.id) : undefined;
      if (!child) throw new ZelqioError("not_found", "Delegated task not found.");
      await this.requireAuthority(parent!);
      if (TERMINAL.has(child.status)) return child;
      return this.stopRun(child);
    });
  }

  /**
   * The coordinator attests the verdict of one delegated review for one exact candidate commit. The server checks what it can:
   * the coordinator's authority, that the review is its own delivered review task, and that the task was assigned this commit
   * (its prompt names it). Independence is derived here from the real providers of the work and of the review, never declared.
   */
  recordReview(coordinatorAgentId: string, input: { reviewTask: string; sha: string; verdict: "approved" | "changes_requested" }): Promise<RunReview> {
    return this.exclusive(async () => {
      const runs = await this.list();
      const parent = runs.find(run => run.current?.agentId === coordinatorAgentId && run.parentRunId === null);
      if (!parent) throw new ZelqioError("not_found", "Only the coordinator of a run can record a review.");
      const review = runs.find(run => run.id === input.reviewTask && run.parentRunId === parent.id);
      if (!review || review.capability !== "review") throw new ZelqioError("not_found", "That is not a delegated review task of this run.");
      if (review.status !== "delivered") throw new ZelqioError("invalid_input", "The review task has not finished.");
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(input.sha)) throw new ZelqioError("invalid_input", "Name the full commit hash that was reviewed.");
      if (!review.prompt.includes(input.sha)) throw new ZelqioError("invalid_input", "The review task was not assigned this commit: its instructions must name it.");
      await this.requireAuthority(parent);
      // Authority checks can rebind the coordinator's session and record a new provider: judge the runs as they are now.
      const current = await this.list();
      const fresh = current.find(run => run.id === parent.id) ?? parent;
      const recorded: RunReview = {
        sha: input.sha, reviewerRunId: review.id, verdict: input.verdict, at: this.clock(),
        independent: reviewIndependent(fresh, current, review.id, input.sha),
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
   * The delivery decision never trusts a stored independence flag alone: each recorded review is derived again against the
   * runs as they are now (binding, every task's providers, bounded histories). Only the copy handed to Git changes.
   */
  private async withVerifiedReviews(run: RunRecord): Promise<RunRecord> {
    if (!run.reviews?.length || run.parentRunId !== null) return run;
    const runs = await this.list();
    const parent = runs.find(entry => entry.id === run.id) ?? run;
    return { ...run, reviews: run.reviews.map(entry => ({ ...entry, independent: entry.independent && reviewIndependent(parent, runs, entry.reviewerRunId, entry.sha) })) };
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
          // A cancelled root leaves its native agent running (Zelqio never stopped it): its ambiguous attempt stays.
          const agentMayRun = run.status === "cancelled" && !run.parentRunId && !run.local?.policyId;
          if (stale?.status === "ambiguous" && !agentMayRun) {
            await this.deps.attempts.resolveAmbiguous({ key: stale.key, outcome: stale.agentRef ? "failed" : "not_launched", evidenceRef: "restart-reconciled" }).catch(() => undefined);
          }
          await this.advanceDelivery(run).catch(() => undefined);
          continue;
        }
        if (run.status !== "running" && run.status !== "waiting_quota") continue;
        try {
          // The attempt of an active run stays ambiguous: its agent may still be working. It is resolved by the outcome the
          // run observes next (settleAttempt), never by the restart itself.
          if (await this.relaunchUnconfirmed(run) === "ended") continue;
        } catch (error) {
          void error;
        }
      }
    });
  }

  /** Reconciles the run that owns this agent, if any. Safe to call for every Paseo agent update. */
  onAgentUpdate(agentId: string, hint?: { error?: { message: string; code?: string | null } }): Promise<void> {
    return this.exclusive(async () => {
      const run = (await this.list()).find(entry => entry.current?.agentId === agentId
        && (entry.status === "running" || entry.status === "waiting_quota"));
      if (run?.status === "running") await this.reconcile(run, hint);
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
    const stopped = !!((run.parentRunId || run.local?.policyId) && run.current && run.status === "running");
    if (stopped) await this.deps.port.stop(run.current!.agentId);
    const unconfirmedPlacement = run.gitPlan && run.pending?.kind === "create";
    const next = this.note({ ...run, status: "cancelled", resumeAt: null, pending: null, attention: false, stall: undefined,
      ...(unconfirmedPlacement ? { delivery: { state: "blocked" as const, reason: "operation_uncertain", retained: true } } : {}),
    }, "cancelled", { note });
    await this.save(next);
    if (run.attempts > 0) {
      // A root's native agent keeps running after its run is cancelled: an ambiguous attempt (after a restart) is resolved
      // only when Zelqio stopped the agent itself.
      await this.settleAttempt(run, "failed", "cancelled", stopped);
    }
    await this.advanceDelivery(next);
    return (await this.find(run.id)) ?? next;
  }

  private async save(run: RunRecord, isNew = false): Promise<void> {
    const settled = TERMINAL.has(run.status) ? { ...run, lease: undefined } : run;
    const updated = { ...settled, updatedAt: this.clock(), history: trimHistory(settled) };
    await this.deps.store.update(state => {
      const exists = state.runs.some(entry => entry.id === updated.id);
      if (isNew && exists) return { result: undefined };
      const runs = exists ? state.runs.map(entry => (entry.id === updated.id ? updated : entry)) : [...state.runs, updated];
      return { result: undefined, next: runsState.parse({ runs }) };
    });
  }

  /**
   * Inserts a delegated child only while the coordinator record is still the same live attempt and binding that was
   * validated. The check and the insert share one store transaction, so a change from another manager or process
   * cannot slip between them; the caller refuses instead of creating a task under a stale coordinator.
   */
  private saveChildIfAuthoritative(child: RunRecord, parent: RunRecord): Promise<boolean> {
    const current = parent.current;
    if (!current?.sessionId) return Promise.resolve(false);
    const updated = { ...child, updatedAt: this.clock(), history: trimHistory(child) };
    return this.deps.store.update(state => {
      const live = state.runs.find(entry => entry.id === parent.id);
      if (!live || live.status !== "running" || live.parentRunId !== null || live.local || !live.current
        || live.current.agentId !== current.agentId || live.attempts !== parent.attempts
        || live.current.provider !== current.provider || live.current.model !== current.model
        || live.current.sessionId !== current.sessionId) return { result: false };
      if (state.runs.some(entry => entry.id === updated.id)) return { result: false };
      // A new task is not covered by an earlier report: the coordinator is reported to again, and a report it is acting on
      // is not resent.
      const reporting = live.pending?.kind === "report" || (live.pending?.kind === "resume" && live.pending.key === `${live.id}-c`);
      const runs = state.runs.map(entry => entry.id === live.id ? { ...live, reported: false, ...(reporting ? { pending: null } : {}) } : entry);
      return { result: true, next: runsState.parse({ runs: [...runs, updated] }) };
    });
  }

  private note(run: RunRecord, kind: RunRecord["history"][number]["kind"], extra: Partial<RunRecord["history"][number]> = {}): RunRecord {
    return { ...run, history: [...run.history, { at: this.clock(), kind, ...extra }] };
  }

  private async roles(): Promise<RolesConfig> {
    return (await this.deps.readRoles?.().catch(() => ({}))) ?? {};
  }

  private async context(readOnly = false, sources: Pick<RunManagerDeps, "readCatalog" | "readUsage"> = this.deps) {
    const [settings, catalog, usage, roles] = await Promise.all([this.deps.readSettings(), sources.readCatalog(), sources.readUsage(), this.roles()]);
    if (!settings) throw new ZelqioError("unavailable", "Zelqio settings are unavailable.");
    return { settings, catalog, usage, roles, remembered: await this.rememberedLimits(usage, readOnly) };
  }

  /** Providers an earlier run found exhausted that are still excluded, unless Paseo has since reported fresh quota for them. */
  private async rememberedLimits(usage: UsageSnapshot | null, readOnly: boolean): Promise<Record<string, number>> {
    if (!this.deps.exhaustion) return {};
    try {
      const active = await (readOnly ? this.deps.exhaustion.peek() : this.deps.exhaustion.active());
      const quotas = providerQuotas(usage, this.clock());
      const recovered = Object.keys(active).filter(id => {
        const quota = quotas.get(id);
        return quota?.status === "fresh" && quota.observedAt !== undefined && quota.observedAt > active[id] && (quota.remainingPct ?? 0) > 0;
      });
      if (recovered.length && !readOnly) await this.deps.exhaustion.clear(recovered);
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
        // A coordinator is never trivial, however short its goal: its delegated writers branch from its own checkout.
        const trivial = next.parentRunId === null && next.capability !== "coordinate" && (next.complexity ?? estimateComplexity(next.prompt)) === "low";
        if (this.deps.git && writes(next) && !next.local && !next.gitPlan && !next.adopted && trivial) {
          const baseline = await this.deps.git.baseline(next.cwd).catch(() => null);
          if (baseline) {
            prepared = { ...next, adopted: baseline, delivery: { state: "pending" } };
            await this.save(prepared);
          }
        }
        if (this.deps.git && this.deps.port.createWorktree && writes(next) && !prepared.gitPlan && !prepared.adopted) {
          try {
            const gitPlan = await this.deps.git.plan(next.cwd, next);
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
    // A pending create may already exist in Paseo. Recover it under the recorded key even if its source changed.
    if (!retry && this.deps.verifyCoordinationContext && run.capability === "coordinate" && !run.adopted) {
      const context = await this.coordinationContext(run.gitPlan?.cwd ?? run.cwd, run.projectKey ?? run.cwd);
      if (!usableCoordinationLocation(context.location) || context.repository !== run.gitPlan?.repository) {
        await this.save(this.note({ ...run, status: "failed", pending: null, error: "The coordination directory could not be verified at launch." }, "failed"));
        return true;
      }
    }
    // Asked before the creation is recorded or requested. A recovery skips it: its creation already passed this, and Paseo
    // may hold the worktree under the key.
    if (!retry && run.gitPlan && !run.gitPlan.cwd) {
      try {
        await this.deps.git!.requireBase(run.gitPlan, await this.projectWorkflow(run));
      } catch {
        await this.save(this.note({ ...run, status: "failed", pending: null, delivery: { state: "blocked", reason: "base_diverged" },
          error: "The base branch was removed or rewritten, or is no longer the integration branch, before the run started." }, "failed"));
        return true;
      }
    }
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
    let launched: (() => void) | undefined;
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
        : !run.local && working.gitPlan?.cwd && !run.adopted && writes(run) && ctx.settings.nativePermissionReview ? nativeReviewMode(target.provider, providerModes) : undefined;
      const delegatedReader = Boolean(run.parentRunId && this.deps.git && !writes(run));
      phase = "agent";
      if (working.parentRunId === null && working.capability === "coordinate" && !working.local) this.launching = { runId: working.id, done: new Promise(resolve => { launched = resolve; }) };
      const agentInput: CreateAgentInput = {
        key, provider: target.provider, model: target.model, cwd: working.gitPlan?.cwd ?? run.cwd,
        workspaceId: working.gitPlan?.workspaceId,
        prompt: (handoff ?? (run.parentRunId ? `${run.prompt}\n\n(Delegated task${run.title ? `: ${run.title}` : ""}. Finish with a concise report of what you did.)` : run.prompt)) +
          (delegatedReader ? "\n\nRead-only task: inspect and report. Do not modify files, Git state, or remotes." : working.gitPlan
            ? "\n\nWork in the assigned checkout. Leave commits and remote publication to Zelqio Flow. Keep the checkout clean before delegating work that needs your changes." : "") +
          // An instruction, not a permission: it changes nothing about what the provider allows.
          (target.provider === "opencode" ? "\n\nRead and search files with your read, glob and grep tools rather than shell commands: shell commands can wait for a person's approval." : ""),
        title: `Zelqio · ${run.title ?? clip(run.prompt, 48)}`,
        // A run that asked for a local model never gets the delegation tools, on whichever provider it ends up.
        metadata: { "zelqio.run": run.id, "zelqio.attempt": String(attempt), ...(run.parentRunId ? { "zelqio.parent": run.parentRunId } : {}), ...(run.local ? { "zelqio.local": "1" } : {}) },
        ...(parentAgentId ? { parentAgentId } : {}),
        ...(thinkingOptionId ? { thinkingOptionId } : {}),
        ...(modeId ? { modeId } : {}),
        // Paseo merges the owner's configured OpenCode options, Auto Accept included, into every agent a plugin creates;
        // the creation's own value wins. A worker, that is a delegated or local task, keeps its prompts with the person.
        ...(target.provider === "opencode" && (working.parentRunId || working.local) ? { autoAccept: false as const } : {}),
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
      // Part of the launch, which holds the queue: nothing can save an older copy over it or delay it. A failed read is not
      // a failed launch, and the periodic reconciliation still covers the run.
      if (launched) await this.bindSession(working).catch(() => undefined);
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
    } finally {
      if (launched) this.launching = undefined;
      launched?.();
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
    const missing = run.current && run.parentRunId === null && run.capability === "coordinate" ? this.toolsMissing.get(run.current.agentId) : undefined;
    if (missing) notes.push(clip(`Paseo opened the coordinator without: ${missing.join(", ")}`, 190)!);
    const failed = run.current ? await this.deps.port.failedTools?.(run.current.agentId).catch(() => []) ?? [] : [];
    for (const name of failed) notes.push(clip(`The tool ${name} failed in the last turn`, 190) ?? "A tool failed.");
    // A managed coordinator that delegated nothing and never touched a coordination tool probably did not receive them: its provider
    // may not expose plugin tools. The runtime's capability flag is not reliable for that (it reads false until a live session exists),
    // so this only reports what the timeline shows and never fails or stops the run.
    if (run.parentRunId === null && run.capability === "coordinate" && children.length === 0 && run.current) {
      const used = await this.deps.port.usedTools?.(run.current.agentId).catch(() => null) ?? null;
      if (used === false && !this.toolsMissing.has(run.current.agentId)) notes.push("The coordinator never used Zelqio's coordination tools: its provider may not expose them.");
    }
    return notes.length ? { state: "needs_review", notes: notes.slice(0, 5) } : { state: "ok", notes: [] };
  }

  /** An agent created natively has its first message only after creation: keep it so a handoff can carry the task. */
  private async capturePrompt(run: RunRecord): Promise<RunRecord> {
    if (run.prompt !== ADOPTED_PROMPT || !run.current) return run;
    const first = await this.deps.port.firstUserMessage(run.current.agentId).catch(() => null);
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
    // Earlier versions used a quota-resume marker for a report.
    const pendingReport = run.pending?.kind === "report" || (run.pending?.kind === "resume" && run.pending.key === `${run.id}-c`);
    // Each batch of delegated tasks has its own message id; a retry keeps the id that was recorded.
    const reportKey = pendingReport ? run.pending!.key : `${run.id}-c${children.length}`;
    // A delivered writer whose commit is not integrated yet is never covered by an earlier report, whatever the flag says
    // (for example one delegated before this version was installed).
    const unintegrated = run.gitPlan !== undefined && children.some(child => child.status === "delivered" && child.gitPlan !== undefined
      && WRITERS.has(child.capability) && (child.delivery?.state === "pending" || child.delivery?.state === "local"));
    const needsReport = children.length > 0 && (!run.reported || pendingReport || unintegrated);
    const canRestoreForReport = snapshot?.status === "closed" && snapshot.restorable && needsReport;
    if (!snapshot || snapshot.archived || (snapshot.status === "closed" && !canRestoreForReport)) {
      // A person who archived the agent ended it on purpose: only an agent that vanished or closed is replaced.
      // A closed session that can be restored is reopened first, a bounded number of times.
      if (await this.reopenClosed(run, snapshot)) return;
      // As in recover(): a held resume may have run, so nothing takes its work over.
      const held = resumeHeld(run);
      if (held && snapshot && !snapshot.archived) return;
      if (!held && !snapshot?.archived && await this.reassignLost(run, children)) return;
      await this.save(this.note({ ...run, status: "failed", error: "The agent is no longer available.", attention: false, stall: undefined }, "failed", { agentId: run.current.agentId }));
      return;
    }
    const busy = snapshot.status === "initializing" || snapshot.status === "running";
    // A local run has a fixed time budget from the moment its agent started. Cancelling uses the regular cancel path. A
    // stop that was not confirmed stays owed even if the agent is quiet later: its answer came after the deadline.
    if (run.local?.state === "consumed" && this.clock() - run.current.startedAt >= run.local.budgetMs
      && (busy || snapshot.waiting || run.history.some(entry => entry.note === BUDGET_UNCONFIRMED))) {
      try {
        if (!run.local.policyId) await this.deps.port.stop(run.current.agentId);
        await this.stopRun(run, "local time budget reached");
      } catch {
        // The slot stays reserved and the stop is tried again; a person is told once.
        if (!run.history.some(entry => entry.note === BUDGET_UNCONFIRMED)) await this.save(this.note({ ...run, attention: true }, "waiting", { note: BUDGET_UNCONFIRMED }));
      }
      return;
    }
    if (busy) {
      if (run.pending?.kind === "resume" && !pendingReport && this.newerUserMessage(run, snapshot)) {
        // A newer user message may be the resume or a person's own turn: the waiting check asks a person, never confirms.
        await this.save({ ...run, status: "waiting_quota", resumeAt: this.clock() });
        return;
      }
      // A turn that started after the resume was marked proves nothing on its own: a history without the message says it
      // never arrived. That is written down, so that no later look takes activity or a failed read as proof. The run stays
      // running: its agent is working, and cancelling or the time budget must still stop it.
      const resuming = run.pending?.kind === "resume" && !pendingReport;
      const absent = resuming && await this.resumeEvidence(run) === "absent";
      const confirmed = !resuming ? run : !absent ? this.confirmResume(run)
        : resumeHeld(run) ? run : this.note(run, "waiting", { agentId: run.current.agentId, note: RESUME_ABSENT });
      // A stall is flagged for the person, never acted on: the agent is not stopped, resent to or replaced.
      const lastProgressAt = this.stalledSince(run, snapshot);
      const missing = run.parentRunId === null && run.capability === "coordinate" ? this.toolsMissing.get(run.current.agentId) : undefined;
      const attention = snapshot.pendingPermissions > 0 || lastProgressAt !== undefined || missing !== undefined || absent;
      const stallChanged = (lastProgressAt !== undefined) !== (run.stall !== undefined);
      // Said once, as soon as the run is watched: waiting for the answer to find out costs the whole coordination.
      const toldMissing = missing && !run.history.some(entry => entry.note?.startsWith(NO_TOOLS));
      if (attention !== run.attention || confirmed !== run || stallChanged || toldMissing) {
        let next: RunRecord = { ...confirmed, attention, stall: lastProgressAt === undefined ? undefined : { lastProgressAt } };
        if (stallChanged) {
          next = lastProgressAt === undefined
            ? this.note(next, "progress", { agentId: run.current.agentId, ...(snapshot.pendingPermissions > 0 ? { note: "waiting for a permission" } : {}) })
            : this.note(next, "stalled", { agentId: run.current.agentId,
              note: `no progress for ${Math.floor((this.clock() - lastProgressAt) / 60_000)} minutes` });
        }
        if (toldMissing) next = this.note(next, "progress", { agentId: run.current.agentId, note: `${NO_TOOLS}: ${missing.join(", ")}` });
        await this.save(next);
      }
      return;
    }
    if (pendingReport) {
      await this.sendReport(run, children, reportKey);
      return;
    }
    if (run.pending?.kind === "resume") {
      // The resume was recorded but its confirmation was not (a stop between them), and the agent is not running: it may
      // already have received and finished it. It is never sent again; the waiting check asks a person.
      await this.save({ ...run, status: "waiting_quota", resumeAt: this.clock() });
      return;
    }
    if ((snapshot.status === "idle" || canRestoreForReport) && !snapshot.lastError && !hint?.error) {
      // Messages still waiting in the agent's own queue mean its work has not finished: do not deliver or replace yet.
      if (snapshot.status === "idle" && await this.queuePending(run)) return;
      const full = await this.deps.port.lastReply(run.current.agentId);
      const limit = limitFromReply(full, this.clock());
      if (limit && (full === null ? null : redactSecrets(full)) !== run.handledError) {
        await this.exhausted({ ...run, userBaseline: snapshot.lastUserMessageAt }, full ?? "", limit.resetsAt, false, true);
        return;
      }
      // Integrating erases the sign that a report is still owed, so that is recorded first.
      if (unintegrated && run.reported) await this.amend(run.id, () => ({ reported: false }));
      // Integrate completed writers before waiting for dependents that need their commits.
      const reportedChildren = needsReport ? await this.integrateChildren(run, children) : children;
      if (!reportedChildren || reportedChildren.some(child => !TERMINAL.has(child.status))) return;
      if (needsReport) {
        // Marked only while it still covers every delegated task; otherwise the next pass builds a new one.
        const covered = new Set(reportedChildren.map(child => child.id));
        if (await this.amend(run.id, (_live, runs) => runs.some(entry => entry.parentRunId === run.id && !covered.has(entry.id))
          ? null : { pending: { kind: "report", key: reportKey } })) await this.sendReport(run, reportedChildren, reportKey);
        return;
      }
      // Results are integrated and reported above; only closing the run waits for the agent's own native work.
      if (snapshot.waiting) {
        await this.holdForNativeWork(run, snapshot);
        return;
      }
      const reply = clip(full, MAX_REPLY);
      await this.settleAttempt(run, "succeeded", "agent-idle");
      const outcome = await this.assessOutcome(run, reportedChildren ?? children);
      const delivered = this.note({ ...run, outcome, status: "delivered", result: reply ?? "The agent finished without a final message.",
        attention: false, stall: undefined, pending: null, ...(run.gitPlan || run.adopted ? { userBaseline: snapshot.lastUserMessageAt } : {}) }, "delivered", { agentId: run.current.agentId });
      await this.save(delivered);
      await this.advanceDelivery(delivered);
      return;
    }
    const message = snapshot.lastError ?? hint?.error?.message ?? "The agent reported an error.";
    if (redactSecrets(message) === run.handledError) return;
    const signal = classifyFailure(message, this.clock(), hint?.error?.code);
    if (signal.kind === "other") {
      await this.settleAttempt(run, "failed", "agent-error");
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
      applied = { ...next, updatedAt: this.clock(), history: trimHistory(next) };
      return { result: undefined, next: runsState.parse({ runs: state.runs.map(entry => (entry.id === run.id ? applied! : entry)) }) };
    });
    return applied;
  }

  /** Permission requests waiting for a person, by agent. Only observed, never answered, and not persisted. */
  private readonly permissionSince = new Map<string, { at: number; tool: string }>();

  /** A native permission request was raised. Starts timing the wait; it changes nothing about the run. */
  permissionRequested(agentId: string, requestId: string, tool: string): void {
    this.permissionSince.set(agentId + ":" + requestId, { at: this.clock(), tool });
  }

  /**
   * The request was answered, by a person or by a rule. A wait of a minute or more is written to the run's history, so the
   * time spent waiting for approval is told apart from the time the agent worked. The note holds only the tool name.
   */
  async permissionResolved(agentId: string, requestId: string, behavior: string): Promise<void> {
    const key = agentId + ":" + requestId;
    const waiting = this.permissionSince.get(key);
    this.permissionSince.delete(key);
    if (!waiting || this.clock() - waiting.at < 60_000) return;
    const minutes = Math.round((this.clock() - waiting.at) / 60_000);
    const run = (await this.list()).find(entry => entry.status === "running" && entry.current?.agentId === agentId);
    if (!run?.current) return;
    const safeTool = /^[\w.:-]{1,40}$/.test(waiting.tool) ? waiting.tool : "tool";
    await this.patchLive(run as RunRecord & { current: NonNullable<RunRecord["current"]> },
      latest => this.note(latest, "progress", { agentId, note: `waited ${minutes} min for a person to answer a ${safeTool} request (${behavior === "allow" ? "allowed" : "denied"})` }));
  }

  /** Coordinator sessions Paseo opened without some coordination tool. Observed at each open, not persisted. */
  private readonly toolsMissing = new Map<string, string[]>();

  sessionTools(agentId: string, missing: string[]): void {
    if (missing.length) this.toolsMissing.set(agentId, missing);
    else this.toolsMissing.delete(agentId);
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

  private async integrateChildren(run: RunRecord, children: RunRecord[]): Promise<RunRecord[] | null> {
    const git = this.deps.git;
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
        await this.announceDelivery(run);
        return null;
      }
    }
    return (await this.list()).filter(entry => entry.parentRunId === run.id);
  }

  private async sendReport(run: RunRecord, children: RunRecord[], key: string): Promise<void> {
    await this.deps.port.send(run.current!.agentId, childReport(children), key);
    // Only the report that is still pending is closed: a task created while it was being sent has already reopened it.
    await this.amend(run.id, live => live.pending?.key === key ? { reported: true, pending: null } : null);
  }

  /** Changes fields of the stored run as it is now, in one update; `change` returns null to leave it. */
  private amend(id: string, change: (live: RunRecord, runs: readonly RunRecord[]) => Partial<RunRecord> | null): Promise<boolean> {
    return this.deps.store.update(state => {
      const live = state.runs.find(entry => entry.id === id);
      const patch = live && change(live, state.runs);
      if (!live || !patch) return { result: false };
      const next = { ...live, ...patch, updatedAt: this.clock() };
      return { result: true, next: runsState.parse({ runs: state.runs.map(entry => entry.id === id ? next : entry) }) };
    });
  }

  private async advanceDelivery(original: RunRecord): Promise<void> {
    await this.deliveryStep(original);
    await this.announceDelivery(original);
  }

  /** Only a change since `before` is told, so records that predate this are never announced. */
  private async announceDelivery(before: RunRecord): Promise<void> {
    if (!this.deps.announce || before.parentRunId !== null) return;
    // Informing never changes what the delivery did: every failure here is dropped.
    try {
      const tasks = await this.list();
      const run = tasks.find(entry => entry.id === before.id);
      // The same re-derived review independence the delivery decision uses, not the stored flag.
      const notice = run && deliveryNotice(before, await this.withVerifiedReviews(run), tasks);
      if (notice) await this.deps.announce(notice);
    } catch { /* the run records already hold the outcome */ }
  }

  private async deliveryStep(original: RunRecord): Promise<void> {
    const git = this.deps.git;
    let run = original;
    // A planned worktree that was never created has nothing to deliver.
    if (git && run.gitPlan && !run.gitPlan.cwd && !run.adopted && !run.pending && run.delivery?.state === "pending" &&
        (run.status === "failed" || run.status === "cancelled")) {
      await this.save({ ...run, delivery: undefined });
      return;
    }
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
      if (run.current && (!snapshot || snapshot.status === "running" || snapshot.status === "initializing" || snapshot.waiting || snapshot.pendingPermissions)) return;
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
      const siblings = run.parentRunId === null ? (await this.list()).filter(entry => entry.parentRunId === run.id) : [];
      delivery = await git.deliver(await this.withVerifiedReviews(run), settingsForRun(settings, run),
        siblings.map(entry => ({ capability: entry.capability, status: entry.status, delivery: entry.delivery?.state ?? null })));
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

  /** Records the replacement chosen for a quota handoff before the new agent is created, so a restart cannot lose or change it. */
  private async prepareHandoff(run: RunRecord, prompt: string, target: RoutingTarget, reason: "quota" | "agent_lost" = "quota"): Promise<RunRecord> {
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
    await this.settleAttempt(run, "failed", "agent_lost");
    const prepared = await this.prepareHandoff({ ...run, handledError: null, attention: false, stall: undefined, resumeAt: null }, prompt, target, "agent_lost");
    await this.launch(prepared, null);
    return true;
  }

  /** A local-only run lost its agent or its limit: its authorization was used, so it ends here. Never a retry on local. */
  private async failRestricted(run: RunRecord): Promise<boolean> {
    await this.settleAttempt(run, "failed", "local-restricted");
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
    await this.settleAttempt(run, "failed", "quota");

    if (run.attempts < this.maxAttempts) {
      const decision = await this.choose(working, ctx, { continuity: current, suspended });
      const alternative = decision.selected;
      if (alternative && alternative.provider !== current.provider && await this.canReplace(run, current.agentId)) {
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
      provider: current.provider, model: current.model, agentId: current.agentId, note: `until ${new Date(resumeAt).toISOString()}`,
    });
    await this.save(working);
  }

  /**
   * A replacement starts only when, read again just before it, the old agent is quiet: no turn, no permission, no work
   * Paseo waits on and nothing new from a person. So it cannot write beside its successor. Only observed: nothing is
   * stopped here, since the agent may be in use.
   */
  private canReplace(run: RunRecord, agentId: string): Promise<boolean> {
    return this.deps.port.snapshot(agentId).then(snapshot => !snapshot || (!snapshot.waiting && !snapshot.pendingPermissions
      && snapshot.status !== "running" && snapshot.status !== "initializing" && !this.newerUserMessage(run, snapshot)), () => false);
  }

  /** Keeps a run open while its idle agent waits on its own work. A long quiet wait is flagged, never acted on. */
  private async holdForNativeWork(run: RunRecord, snapshot: AgentSnapshot): Promise<void> {
    const quietSince = this.stallMs > 0 && snapshot.updatedAt != null && this.clock() - snapshot.updatedAt > this.stallMs ? snapshot.updatedAt : undefined;
    const attention = snapshot.pendingPermissions > 0 || quietSince !== undefined;
    if (attention === run.attention && (quietSince !== undefined) === (run.stall !== undefined)) return;
    const next: RunRecord = { ...run, attention, stall: quietSince === undefined ? undefined : { lastProgressAt: quietSince } };
    await this.save(quietSince === undefined ? next : this.note(next, "stalled", { agentId: snapshot.id,
      note: `waiting on its own work for ${Math.floor((this.clock() - quietSince) / 60_000)} minutes` }));
  }

  /** Whether the agent received a user message after the run's baseline (the exhaustion, for older runs). */
  private newerUserMessage(run: RunRecord, snapshot: AgentSnapshot): boolean {
    // Older runs, and native prompts sent without a message ID, may have no user timestamp at exhaustion.
    const baseline = run.userBaseline ?? run.history.findLast(event => event.kind === "exhausted")?.at ?? run.createdAt;
    return snapshot.lastUserMessageAt !== null && snapshot.lastUserMessageAt > baseline;
  }

  private async stopForTakeover(run: RunRecord, snapshot: AgentSnapshot): Promise<boolean> {
    // With a resume of ours possibly delivered, a newer user message may be that resume: the waiting check decides.
    if (run.pending?.kind === "resume" || !this.newerUserMessage(run, snapshot)) return false;
    await this.save(this.note({ ...run, status: "cancelled", resumeAt: null,
      ...(run.gitPlan ? { delivery: { state: "blocked" as const, reason: "checkout_taken_over", retained: true } } : {}) },
    "cancelled", { agentId: snapshot.id, note: "the user took over" }));
    return true;
  }

  /** Settles the run's current attempt on observed evidence; after a restart the attempt is ambiguous and is resolved the same way. */
  private async settleAttempt(run: RunRecord, outcome: "succeeded" | "failed", evidenceRef: string, resolvesAmbiguity = true): Promise<void> {
    const key = `${run.id}-a${run.attempts}`;
    const settled = await this.deps.attempts.settle({ key, outcome, evidenceRef }).catch(() => ({ status: "blocked" as const }));
    if (settled.status === "blocked" && resolvesAmbiguity) await this.deps.attempts.resolveAmbiguous({ key, outcome, evidenceRef }).catch(() => undefined);
  }

  private async evidence(run: RunRecord): Promise<MessageEvidence> {
    if (!run.current || run.pending?.kind !== "resume" || !this.deps.port.messageEvidence) return "unknown";
    return this.deps.port.messageEvidence(run.current.agentId, run.pending.key).catch(() => "unknown" as const);
  }

  /** Once found missing, only the message itself releases the resume: not a later failed read, and not activity. */
  private async resumeEvidence(run: RunRecord): Promise<MessageEvidence> {
    const evidence = await this.evidence(run);
    return evidence !== "latest" && resumeHeld(run) ? "absent" : evidence;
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
      // A held resume may have run: nothing takes the work over, and a session that only reads closed is kept.
      const held = resumeHeld(run);
      if (held && snapshot && !snapshot.archived) {
        await this.save({ ...run, resumeAt: now + this.recheckMs });
        return;
      }
      if (!held && !snapshot?.archived && await this.reassignLost(run, run.parentRunId === null ? (await this.list()).filter(entry => entry.parentRunId === run.id) : [], true)) return;
      await this.save(this.note({ ...run, status: "failed", error: "The agent is no longer available.", resumeAt: null }, "failed", { agentId: current.agentId }));
      return;
    }
    if (await this.stopForTakeover(run, snapshot)) return;
    if (run.pending?.kind === "resume") {
      // An earlier resume may or may not have reached the agent. A running agent with no newer user message shows it did.
      // Anything else cannot tell (a newer user message may be the resume itself or a person taking over): it is never sent
      // again, handed over or cancelled until a person checks it.
      const evidence = await this.resumeEvidence(run);
      const active = snapshot.status === "running" || snapshot.status === "initializing";
      // The message itself, as the last thing written to the agent, proves the delivery whatever the agent is doing now.
      const proven = evidence === "latest" && (active || snapshot.status === "idle" && !snapshot.lastError);
      if (proven || evidence !== "absent" && active && !this.newerUserMessage(run, snapshot)) {
        await this.save(this.confirmResume({ ...run, status: "running", resumeAt: null, unverifiedChecks: 0, verifyAfter: undefined, attention: snapshot.pendingPermissions > 0 }));
        return;
      }
      const note = evidence === "absent" ? RESUME_ABSENT
        : "The resume could not be confirmed as delivered; it is not sent again until a person checks the agent.";
      await this.save(run.attention && (run.history.at(-1)?.note === note || note === RESUME_ABSENT && resumeHeld(run))
        ? { ...run, resumeAt: now + this.recheckMs }
        : this.note({ ...run, resumeAt: now + this.recheckMs, attention: true }, "waiting", { note }));
      return;
    }
    if (snapshot.pendingPermissions > 0 || snapshot.status === "running" || snapshot.status === "initializing") {
      await this.save({ ...run, resumeAt: now + this.recheckMs, attention: snapshot.pendingPermissions > 0 });
      return;
    }
    // The sample must be newer than the point fixed when the wait began: its start and the announced reset. Never newer
    // than the next check time, nor than a later note on the same wait: those move after unverified checks, so a sample
    // would have to land between a check's schedule and its run. A record from before this field fixes it at its first
    // check, from its last wait entry and its current check time.
    const verifyAfter = run.verifyAfter ?? Math.max(run.history.findLast(entry => entry.kind === "waiting")?.at ?? 0, run.resumeAt ?? 0);
    let ctx;
    try {
      ctx = await this.context();
    } catch {
      await this.keepWaiting({ ...run, verifyAfter }, now + this.recheckMs); // A failed probe is unverified, never a reset.
      return;
    }
    const quota = providerQuotas(ctx.usage, now).get(current.provider);
    // The same agent resumes only on a fresh, usable sample of its own provider, observed after the threshold fixed when
    // the wait began. A provider Paseo does not report on, a failed report or no usage snapshot verifies nothing: the
    // run waits (or hands over to a verified alternative) and asks for a person after repeated unverified checks.
    const verified = quota !== undefined && quota.status === "fresh" && quota.observedAt !== undefined
      && quota.observedAt >= verifyAfter && quota.remainingPct !== null && quota.remainingPct > 0;
    const suspended = run.suspended;
    const decision = await this.choose({ ...run, suspended }, ctx, { continuity: current, suspended });
    const originalOk = verified && decision.ranked.some(target => target.provider === current.provider && target.model === current.model);
    if (originalOk) {
      // Read again just before sending: the agent may have woken, or a person taken over, while the reset was checked.
      const fresh = await this.deps.port.snapshot(current.agentId);
      if (fresh && (fresh.status === "running" || fresh.status === "initializing" || fresh.pendingPermissions || this.newerUserMessage(run, fresh))) {
        await this.save({ ...run, resumeAt: now + this.recheckMs, attention: fresh.pendingPermissions > 0 });
        return;
      }
      const key = `${run.id}-r${run.history.filter(entry => entry.kind === "resumed").length + 1}`;
      const marked: RunRecord = { ...run, suspended, unverifiedChecks: 0, verifyAfter: undefined, attention: false, status: "running", resumeAt: null, pending: { kind: "resume", key }, handledError: run.handledError };
      await this.save(marked);
      try {
        await this.deps.port.send(current.agentId, "The usage limit was restored. Continue the task from where you stopped.", key);
      } catch (error) {
        // The send may still have reached the agent: the resume stays pending (never sent twice) and the threshold stays the
        // one fixed by the exhaustion.
        await this.save(this.note({ ...marked, status: "waiting_quota", resumeAt: now + this.recheckMs, verifyAfter }, "waiting", { note: clip(redactSecrets(error instanceof Error ? error.message : "resume failed"), 120) ?? undefined }));
        return;
      }
      await this.deps.exhaustion?.clear([current.provider]).catch(() => undefined);
      await this.save(this.confirmResume(marked));
      return;
    }
    const alternative = decision.selected;
    if (alternative && alternative.provider !== current.provider && run.attempts < this.maxAttempts && await this.canReplace(run, current.agentId)) {
      const activity = (await this.deps.port.recentActivity(current.agentId).catch(() => "")) ?? "";
      await this.launch(await this.prepareHandoff({ ...run, suspended, unverifiedChecks: 0, attention: false }, handoffPrompt(run, activity), alternative), null);
      return;
    }
    await this.keepWaiting({ ...run, suspended, verifyAfter }, Math.max(now + this.recheckMs, quota?.resetsAt ?? 0));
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

/**
 * Whether a review counts as independent evidence for `sha`: the review task is bound to that commit (reviewOf), and every
 * provider and model that worked on the coordination (the coordinator and every other task, with their earlier agents)
 * differs from every one that worked on the review. A trimmed history cannot show them all, so it never counts.
 */
function reviewIndependent(parent: RunRecord, runs: readonly RunRecord[], reviewId: string, sha: string): boolean {
  const review = runs.find(run => run.id === reviewId && run.parentRunId === parent.id);
  if (!review || review.capability !== "review" || review.reviewOf !== sha) return false;
  const authors = [parent, ...runs.filter(run => run.parentRunId === parent.id && run.id !== review.id)].map(contributors);
  const reviewers = contributors(review);
  const authorTargets = authors.flatMap(entry => entry.targets);
  return authors.every(entry => entry.complete) && reviewers.complete && reviewers.targets.length > 0
    && reviewers.targets.every(target => reviewIsIndependent(authorTargets, target));
}

/**
 * The commit a review task is bound to: the one full commit hash its instructions name, when Zelqio had already recorded it
 * as the delivered commit of this coordination. Without one, a verdict on that task is never independent evidence.
 */
function reviewBinding(prompt: string, coordination: readonly RunRecord[]): { reviewOf?: string } {
  const named = new Set(prompt.match(/\b(?:[a-f0-9]{64}|[a-f0-9]{40})\b/g) ?? []);
  if (named.size !== 1) return {};
  const [sha] = named;
  return coordination.some(run => run.delivery?.sha === sha) ? { reviewOf: sha } : {};
}

/**
 * Every provider and model that ran this run: every history entry that names one (starts, handovers, session rebinds) and its
 * current agent. Incomplete when
 * the history reached its bound and may have lost earlier entries.
 */
function contributors(run: RunRecord): { targets: Array<{ provider: string; model: string }>; complete: boolean } {
  const seen = new Map<string, { provider: string; model: string }>();
  const add = (provider: string | undefined, model: string | undefined) => { if (provider && model) seen.set(JSON.stringify([provider, model]), { provider, model }); };
  for (const entry of run.history) add(entry.provider, entry.model); // Starts, handovers, session rebinds: every recorded agent.
  add(run.current?.provider, run.current?.model);
  return { targets: [...seen.values()], complete: run.history.length < MAX_HISTORY };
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
