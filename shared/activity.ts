import { z } from "zod";
import { defineZelqioRpc } from "./rpc";
import { runStatus } from "./runs";

const reference = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);
const timestamp = z.int().nonnegative();
const freshness = z.strictObject({
  status: z.enum(["fresh", "stale", "unknown"]),
  ageMs: z.number().nullable(),
  maxAgeMs: z.number(),
});

export const activityLimit = { default: 50, max: 200 } as const;

const providerActivity = z.strictObject({
  providerId: z.string().min(1),
  activity: z.strictObject({ state: z.enum(["active", "inactive", "interrupted", "obsolete", "unknown"]), freshness }),
  quota: z.strictObject({ state: z.enum(["verified", "stale", "unknown", "exhausted", "reset"]), freshness }),
  blockers: z.array(z.string()),
  reentry: z.string(),
});

/** One run as the activity view shows it. It carries ids and states only: never the prompt, title, result or error text. */
const activityRun = z.strictObject({
  id: reference,
  parentRunId: reference.nullable(),
  childRunIds: z.array(reference),
  /** Sibling tasks this one waits for. Ids only: the edges of the dependency graph, never inferred. */
  dependsOn: z.array(reference).max(10),
  role: reference,
  status: runStatus,
  attention: z.boolean(),
  stalled: z.boolean(),
  deliveryState: z.string().nullable(),
  outcome: z.enum(["ok", "needs_review"]).nullable(),
  attempts: z.int().nonnegative(),
  provider: z.string().nullable(),
  lastEvent: z.strictObject({ kind: z.string(), at: timestamp }).nullable(),
  /** How many times each history kind occurred in the run's record. */
  history: z.record(z.string(), z.int().positive()),
  createdAt: timestamp,
  updatedAt: timestamp,
});

const activityData = z.strictObject({
  generatedAt: timestamp,
  totalRuns: z.int().nonnegative(),
  /** Runs are listed most recently updated first and cut to the requested limit. */
  truncated: z.boolean(),
  providers: z.array(providerActivity),
  runs: z.array(activityRun),
});
export type ActivityData = z.infer<typeof activityData>;

export const activityGetRpc = defineZelqioRpc({
  name: "activity.get",
  input: z.strictObject({ limit: z.int().min(1).max(activityLimit.max).optional() }),
  data: activityData,
});
