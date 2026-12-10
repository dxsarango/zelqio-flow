import { z } from "zod";
import { capability } from "./roles";
import { defineZelqioRpc } from "./rpc";
import { effectiveValues } from "./scoped-settings";
import { projectKey, sessionOverride } from "./settings";

const reference = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const epoch = z.number().int().nonnegative();

export const runStatus = z.enum(["queued", "running", "waiting_quota", "delivered", "failed", "cancelled"]);
export type RunStatus = z.infer<typeof runStatus>;

const historyKind = z.enum(["queued", "started", "exhausted", "reassigned", "waiting", "resumed", "delivered", "failed", "cancelled", "stalled", "progress", "reconciled"]);

/** `sessionId` is the provider session the run's authority was last confirmed against. Absent on runs recorded before it existed. */
const target = z.strictObject({
  agentId: reference, provider: z.string().min(1), model: z.string().min(1), startedAt: epoch, sessionId: z.string().min(1).max(256).optional(),
});

export const runGitPlan = z.strictObject({
  repository: z.string().min(1),
  source: z.string().min(1),
  baseRef: z.string().startsWith("refs/heads/"),
  baseSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  branch: z.string().min(1),
  cwd: z.string().min(1).optional(),
  workspaceId: z.string().min(1).optional(),
});
export type RunGitPlan = z.infer<typeof runGitPlan>;

const runDelivery = z.strictObject({
  state: z.enum(["pending", "no_changes", "local", "remote_denied", "review", "checks", "merged", "direct", "integrated", "blocked", "unmanaged", "manual"]),
  sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  prUrl: z.url({ protocol: /^https$/, hostname: /^github\.com$/ }).optional(),
  reason: z.string().max(200).optional(),
  /** For a manual delivery: the exact commands the owner can run in the agent's checkout. */
  next: z.string().max(400).optional(),
  nextAt: epoch.optional(),
  /** Consecutive looks at an uncertain outcome; bounded so the delivery cannot be polled forever. */
  polls: z.number().int().nonnegative().optional(),
  /** Autopilot only: new candidates produced after the remote base moved. Only a new candidate SHA increments it; capped. */
  iteration: z.number().int().nonnegative().optional(),
  /**
   * Autopilot only: fixing failed required checks with new commits on the published branch. `since` is the base of the pull
   * request, fixed for the whole pipeline; `previousSha` is the candidate the pull request pointed to before a fix commit.
   * `checks` holds only the name and status of the required checks, never any GitHub text.
   */
  fix: z.strictObject({
    attempts: z.number().int().nonnegative(),
    since: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    previousSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
    checks: z.array(z.strictObject({ name: z.string().min(1).max(100), status: z.enum(["passed", "failed"]) })).max(50).optional(),
  }).optional(),
  retired: z.boolean().optional(),
  retained: z.boolean().optional(),
  /** The owner approval requested for this exact candidate and policy revision. Local confirmation: it does not verify who decided. */
  approval: z.strictObject({ id: reference, policyRevision: reference, expiresAt: epoch }).optional(),
});
export type RunDelivery = z.infer<typeof runDelivery>;

/** What an adopted agent's checkout looked like when Zelqio Flow started coordinating it. */
export const runAdoption = z.strictObject({
  repository: z.string().min(1),
  head: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  /** The branch ref checked out at adoption; empty when HEAD was detached. */
  ref: z.string().max(300),
  /** Files that were already modified or untracked at adoption (at most the first 50). */
  dirty: z.array(z.string().max(300)).max(50),
});
export type RunAdoption = z.infer<typeof runAdoption>;

/**
 * The owner's authorization to run ONE task on a local-inference model. It is bound to the exact scope in `scopeDigest`,
 * is used once and is never extended. The decision is a local, unverified owner confirmation: the server records no approver.
 */
export const runLocalAuthorization = z.strictObject({
  id: reference,
  state: z.enum(["proposed", "approved", "rejected", "postponed", "consumed", "expired"]),
  target: z.strictObject({ provider: z.string().min(1), model: z.string().min(1) }),
  operations: z.enum(["read_only", "write_worktree"]),
  budgetMs: z.number().int().min(60_000).max(900_000),
  localOnly: z.boolean(),
  /** sha256 (hex) of the JSON of {prompt, cwd, role, capability, target, operations, budgetMs, acceptance}. */
  scopeDigest: z.string().regex(/^[a-f0-9]{64}$/),
  objective: z.string().max(300),
  acceptance: z.string().max(500),
  files: z.array(z.string().max(200)).max(20).optional(),
  proposedAt: epoch,
  decidedAt: epoch.optional(),
  expiresAt: epoch,
  decidedBy: z.enum(["owner", "policy"]).optional(),
  policyId: z.string().min(1).max(64).optional(),
  policyRevision: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
export type RunLocalAuthorization = z.infer<typeof runLocalAuthorization>;

/** A review of one exact candidate commit. `independent` is derived by the server from the real providers, never declared. */
export const runReview = z.strictObject({
  sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  reviewerRunId: reference,
  verdict: z.enum(["approved", "changes_requested"]),
  independent: z.boolean(),
  at: epoch,
});
export type RunReview = z.infer<typeof runReview>;

/** One user request coordinated across native Paseo agents. The prompt stays local, in the plugin's own state. */
export const runRecord = z.strictObject({
  id: reference,
  prompt: z.string().min(1).max(20_000),
  role: reference,
  capability,
  /** How demanding the request is. Null means it is estimated from the request. */
  complexity: z.enum(["low", "medium", "high"]).nullable(),
  cwd: z.string().min(1),
  status: runStatus,
  /** The agent that currently owns the work. Earlier agents stay in Paseo untouched. */
  current: target.nullable(),
  attempts: z.number().int().nonnegative(),
  /**
   * The coordinator lease of the current attempt: the agent that owns it and when it must be renewed. `epoch` is the
   * attempt that acquired it. Absent on delegated runs and on records written before it existed.
   */
  lease: z.strictObject({
    epoch: z.number().int().positive(),
    agentId: reference,
    acquiredAt: epoch,
    progressedAt: epoch,
    expiresAt: epoch,
  }).refine(record => record.acquiredAt <= record.progressedAt && record.progressedAt < record.expiresAt,
    "the lease must progress before it expires").optional(),
  /**
   * Bounded recovery of the current attempt: how often its closed session was reopened and how often Paseo could not
   * be read since the lease expired. It is tied to the attempt (`epoch`), so a replacement starts clean.
   */
  recovery: z.strictObject({
    epoch: z.number().int().positive(),
    reopens: z.number().int().nonnegative(),
    reopenedAt: epoch.optional(),
    /** Whether the reload finished: "requested" is recorded before it is sent, so a crash leaves it unknown. */
    reopened: z.enum(["requested", "completed", "ambiguous"]).optional(),
    probeFailures: z.number().int().nonnegative(),
    probeFailedAt: epoch.optional(),
  }).optional(),
  /** Providers that returned a limit, with the time it happened. They stay out until Paseo reports fresh quota. */
  suspended: z.record(z.string(), epoch),
  /** When a waiting run should be checked again. */
  resumeAt: epoch.nullable(),
  /** A side effect started but not confirmed; reconciled on restart so it never runs twice. */
  pending: z.strictObject({ kind: z.enum(["create", "resume", "report"]), key: reference }).nullable(),
  /**
   * A handoff decided but not yet confirmed: the replacement agent's target and prompt, recorded before it is created,
   * so a restart creates that same agent under the same attempt key instead of routing again. Cleared once launched.
   */
  handoff: z.strictObject({
    key: reference,
    reason: z.enum(["quota", "agent_lost", "interrupted"]),
    fromAgentId: reference,
    fromEpoch: z.number().int().nonnegative(),
    target: z.strictObject({ provider: z.string().min(1), model: z.string().min(1) }),
    prompt: z.string().min(1).max(100_000),
  }).optional(),
  /** The last error text already handled, so the same failure is not processed twice. */
  handledError: z.string().nullable(),
  /** When the user last wrote to the agent as of the stop. A later message means a person took over. */
  userBaseline: epoch.nullable(),
  /** Short name shown in listings; set for delegated tasks. */
  title: z.string().max(200).nullable().default(null),
  /** The run that delegated this one. Only a coordinator delegates, so the tree is one level deep. */
  parentRunId: reference.nullable().default(null),
  /** Delegated tasks of the same coordinator that must be delivered before this one starts. */
  dependsOn: z.array(reference).max(10).default([]),
  /** Idempotency key the coordinator gave when delegating; the same key returns this run instead of creating another. */
  delegationKey: reference.optional(),
  /** A review task: the delivered commit of its coordination it was assigned, fixed by the server when it was created. */
  reviewOf: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/).optional(),
  /** The coordinator was told that its delegated tasks finished. */
  reported: z.boolean().default(false),
  /** Canonical key of the project the run belongs to (see `normalizeProjectKey`). Absent on older runs. */
  projectKey: projectKey.optional(),
  /** Strategy and mode this run was submitted with. They are a request: the effective values still obey the safety limits. */
  overrides: sessionOverride.optional(),
  /** The values this run resolved to when it started (global, project and session scopes combined). */
  effective: effectiveValues.optional(),
  /** Present only on a run that proposed to use a local-inference model. Absent on older runs. */
  local: runLocalAuthorization.optional(),
  gitPlan: runGitPlan.optional(),
  delivery: runDelivery.optional(),
  /** Reviews the coordinator attested for exact candidate commits. Written only by the server, only for a verified review task. */
  reviews: z.array(runReview).max(8).optional(),
  /** Baseline of the checkout of an agent created natively and adopted, so its changes can be attributed to the run. */
  adopted: runAdoption.optional(),
  /** Set while the agent reports running but has made no progress for a long time. Cleared when progress resumes. */
  stall: z.strictObject({ lastProgressAt: epoch }).optional(),
  /**
   * Finishing a session is not the same as meeting its goal. The run is delivered when its agent finishes; the outcome
   * says whether Zelqio Flow saw signs that the goal was not fully met. Absent signs it stays "ok", which is not a proof.
   */
  outcome: z.strictObject({
    state: z.enum(["ok", "needs_review"]),
    notes: z.array(z.string().max(200)).max(5),
  }).nullable().default(null),
  /** Consecutive checks after a wait in which Paseo did not verify that the provider's limit is over. */
  unverifiedChecks: z.number().int().min(0).optional(),
  /**
   * The point a quota sample must be newer than to verify that a wait is over: the later of the wait's start and the
   * announced reset (plus its margin). Fixed for the whole wait; the next check time (resumeAt) moves after every unverified check.
   */
  verifyAfter: epoch.optional(),
  /** Consecutive ambiguous failures of the agent creation under one attempt key. Bounded, so a recoverable run cannot loop forever. */
  createFailures: z.strictObject({ key: reference, count: z.number().int().min(1) }).optional(),
  attention: z.boolean(),
  result: z.string().nullable(),
  error: z.string().nullable(),
  history: z.array(z.strictObject({
    at: epoch,
    kind: historyKind,
    provider: z.string().optional(),
    model: z.string().optional(),
    agentId: reference.optional(),
    note: z.string().max(300).optional(),
  })).max(200),
  createdAt: epoch,
  updatedAt: epoch,
});
export type RunRecord = z.infer<typeof runRecord>;

export const runsState = z.strictObject({ runs: z.array(runRecord) }).refine(
  ({ runs }) => new Set(runs.map(run => run.id)).size === runs.length,
  "duplicate run id",
);
export type RunsState = z.infer<typeof runsState>;

/** An absolute local path: a drive or a root. A network share (UNC) or a device path is refused because using it can start a network login. */
export const localAbsolutePath = z.string().min(1).max(1024).refine(
  value => /^(?:[A-Za-z]:[\\/]|\/(?![\\/]))/.test(value) && !value.includes(String.fromCharCode(0)),
  "The working directory must be an absolute local path.",
);

/**
 * A plan's base is persisted as a branch ref. A base taken from the integration branch keeps the exact ref it was read
 * from, and a digest of where that remote pointed, under a name Git refuses for any ref (`^`), so no branch can collide
 * with it: only the recorded ref anchors it, and an older version that does not know the name blocks its delivery.
 */
const integrationPrefix = "refs/heads/^integration/";
export const integrationBaseRef = (ref: string, remote: string): string => integrationPrefix + remote + "/" + ref;
export const anchorRef = (baseRef: string): string => baseRef.startsWith(integrationPrefix)
  ? "refs/remotes/" + baseRef.slice(baseRef.indexOf("/", integrationPrefix.length) + 1) : baseRef;

export const remoteDigest = z.string().regex(/^[a-f0-9]{16}$/);

/**
 * The base a coordination's caller was shown; null when it was shown no Git base. The run starts from exactly it, or is
 * refused before anything is stored.
 */
export const expectedBase = z.strictObject({
  // Room for the longest integration branch a reading can show (300) behind `refs/remotes/`.
  ref: z.string().max(320),
  sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
  /** For an integration branch: where its remote pointed when it was shown. */
  remote: remoteDigest.optional(),
});
/** The `baseRef` a plan records for a shown base. */
export const recordedBaseRef = (base: z.infer<typeof expectedBase>): string =>
  base.remote ? integrationBaseRef(base.ref.replace(/^refs\/remotes\//, ""), base.remote) : base.ref;

export const workspaceId = z.string().min(1).max(256);

export const runSubmitInput = z.strictObject({
  prompt: z.string().trim().min(1).max(20_000),
  title: z.string().trim().min(1).max(100).optional(),
  cwd: localAbsolutePath,
  /** Starting from a workspace: the server verifies `cwd` is its directory and applies its project's settings. */
  workspaceId: workspaceId.optional(),
  role: reference.default("developer"),
  capability: capability.default("implement"),
  complexity: z.enum(["low", "medium", "high"]).optional(),
  /** Makes the request idempotent: repeating it with the same key returns the run it created. */
  key: reference.optional(),
  base: expectedBase.nullable().optional(),
  /** Session overrides for this run only. A mode more elevated than the project's is ignored. */
  strategy: sessionOverride.shape.strategy,
  mode: sessionOverride.shape.mode,
});

export const runsSubmitRpc = defineZelqioRpc({ name: "runs.submit", input: runSubmitInput, data: runRecord });
export const runsListRpc = defineZelqioRpc({
  name: "runs.list", input: z.strictObject({}),
  data: z.strictObject({ runs: z.array(runRecord), storageRecovery: z.literal("recovered_from_backup").optional() }),
});
export const runsCancelRpc = defineZelqioRpc({ name: "runs.cancel", input: z.strictObject({ id: reference }), data: runRecord });

/** The caller never names the approver: the server records the decision as the local owner's, which is unverified. */
export const deliveriesDecideRpc = defineZelqioRpc({
  name: "deliveries.decide",
  input: z.strictObject({
    runId: reference,
    outcome: z.enum(["approved", "rejected"]),
    candidateSha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
    policyRevision: reference,
    /** The id of the approval the person saw in the delivery, so a click made for an earlier request cannot land on a new one. */
    approvalId: reference,
  }),
  data: runRecord,
});

/** Proposes ONE task for a local-inference model. The run is created held: it starts only after `localRuns.decide` approves it. */
export const localRunsProposeRpc = defineZelqioRpc({
  name: "local-runs.propose",
  input: z.strictObject({
    title: z.string().trim().min(1).max(100),
    // Small, concrete tasks: the owner is shown the whole prompt, so it is bounded to what the detail view shows.
    prompt: z.string().trim().min(1).max(500),
    cwd: localAbsolutePath,
    role: reference,
    capability,
    complexity: z.enum(["low", "medium", "high"]).optional(),
    target: z.strictObject({ provider: z.string().min(1), model: z.string().min(1) }),
    operations: z.enum(["read_only", "write_worktree"]),
    budgetMs: z.number().int().min(60_000).max(900_000),
    objective: z.string().trim().min(1).max(300),
    acceptance: z.string().trim().min(1).max(500),
    files: z.array(z.string().min(1).max(200)).max(20).optional(),
    localOnly: z.boolean().optional(),
  }),
  data: runRecord,
});

/** The caller never names the approver: the server records the decision as the local owner's, which is unverified. */
export const localRunsDecideRpc = defineZelqioRpc({
  name: "local-runs.decide",
  input: z.strictObject({ runId: reference, proposalId: reference, scopeDigest: z.string().regex(/^[a-f0-9]{64}$/), outcome: z.enum(["approved", "rejected", "postponed"]) }),
  data: runRecord,
});
