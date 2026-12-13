import { z } from "zod";
import { capability } from "./roles";
import { mergedPull } from "./run-resolution";
import { defineZelqioRpc } from "./rpc";
import { runLocalAuthorization, runStatus } from "./runs";
import { effectiveValues } from "./scoped-settings";
import { projectKey, sessionOverride } from "./settings";

const reference = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const epoch = z.number().int().nonnegative();

/** Bounds of the paginated listing and of the text excerpts of the detail. */
export const runViewLimits = {
  page: { default: 25, max: 100 },
  title: 120,
  note: 120,
  notes: 3,
  historyNote: 300,
  prompt: 500,
  result: 4000,
  error: 400,
  cursor: 400,
} as const;

const text = (max: number) => z.string().max(max);
const excerpt = (max: number) => z.strictObject({ text: text(max), truncated: z.boolean() });

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);

const localSummary = runLocalAuthorization.pick({ id: true, state: true, target: true, operations: true, budgetMs: true, localOnly: true, expiresAt: true })
  .extend({ decidedBy: z.enum(["owner", "policy"]).nullable(), policyId: z.string().max(64).nullable() });

/** One run as the listing shows it: ids, states and bounded metadata. Never the prompt, result, error, handoff or history text. */
export const runSummary = z.strictObject({
  id: reference,
  parentRunId: reference.nullable(),
  title: text(runViewLimits.title).nullable(),
  role: reference,
  capability,
  status: runStatus,
  attention: z.boolean(),
  stalled: z.boolean(),
  outcome: z.strictObject({
    state: z.enum(["ok", "needs_review"]),
    notes: z.array(text(runViewLimits.note)).max(runViewLimits.notes),
  }).nullable(),
  delivery: z.strictObject({
    state: z.string(),
    reason: text(200).nullable(),
    sha: sha.nullable(),
    prUrl: z.string().nullable(),
    iteration: epoch.nullable(),
    fix: z.strictObject({
      attempts: epoch,
      since: sha,
      previousSha: sha.nullable(),
      checks: z.array(z.strictObject({ name: text(100), status: z.enum(["passed", "failed"]) })).max(50),
    }).nullable(),
    approval: z.strictObject({ expiresAt: epoch }).nullable(),
  }).nullable(),
  current: z.strictObject({ provider: z.string(), model: z.string(), agentId: reference }).nullable(),
  /** The owner's authorization to use a local-inference model, when the run asked for one. */
  local: localSummary.nullable(),
  attempts: epoch,
  effective: effectiveValues.nullable(),
  projectKey: projectKey.nullable(),
  createdAt: epoch,
  updatedAt: epoch,
  resumeAt: epoch.nullable(),
  /** Found after the run ended: its pull request was merged outside Zelqio Flow. The delivery above stays as it was. */
  resolution: mergedPull.extend({ at: epoch, reviewedSha: sha.nullable() }).optional(),
  /** Present while a person may mark what needs attention as seen; it is the incident they would be acknowledging. */
  acknowledgeable: z.string().max(64).optional(),
  /** A person marked the current incident as seen. It resolves and authorizes nothing. */
  acknowledgement: z.strictObject({ at: epoch }).optional(),
  /** How many times each history kind occurred in the run's record. */
  history: z.record(z.string(), z.int().positive()),
});
export type RunSummary = z.infer<typeof runSummary>;

const runPageData = z.strictObject({
  items: z.array(runSummary).max(runViewLimits.page.max),
  /** Opaque. Null when there is no further page. */
  nextCursor: z.string().max(runViewLimits.cursor).nullable(),
  /** How many runs match the filters, not only this page. */
  total: epoch,
  generatedAt: epoch,
});
export type RunPageData = z.infer<typeof runPageData>;

/** Only an opaque cursor and filters: nothing the caller sends selects a path, a SHA or a command. */
export const runsPageRpc = defineZelqioRpc({
  name: "runs.page",
  input: z.strictObject({
    cursor: z.string().min(1).max(runViewLimits.cursor).optional(),
    limit: z.int().min(1).max(runViewLimits.page.max).optional(),
    status: runStatus.optional(),
    projectKey: projectKey.optional(),
    provider: z.string().min(1).max(200).optional(),
    /** A run id selects the children of that run; null selects the runs that have no parent. */
    parentRunId: reference.nullable().optional(),
  }),
  data: runPageData,
});

const runDetailData = z.strictObject({
  requested: sessionOverride.optional(),
  /** The Git destination the run resolved to, without local paths or repository internals. */
  git: z.strictObject({ branch: text(300), baseRef: text(300), baseSha: sha }).nullable(),
  ...runSummary.shape,
  local: localSummary.extend({ objective: text(300), acceptance: text(500), files: z.array(text(200)).max(20) }).nullable(),
  prompt: excerpt(runViewLimits.prompt),
  result: excerpt(runViewLimits.result).nullable(),
  error: excerpt(runViewLimits.error).nullable(),
  events: z.array(z.strictObject({
    kind: z.string(),
    at: epoch,
    provider: z.string().nullable(),
    model: z.string().nullable(),
    agentId: reference.nullable(),
    note: text(runViewLimits.historyNote).nullable(),
  })),
  childRunIds: z.array(reference),
  generatedAt: epoch,
});
export type RunDetailData = z.infer<typeof runDetailData>;

export const runsGetRpc = defineZelqioRpc({
  name: "runs.get",
  input: z.strictObject({ id: reference }),
  data: runDetailData,
});
