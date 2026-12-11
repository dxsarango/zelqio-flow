import { z } from "zod";
import { defineZelqioRpc } from "./rpc";
import { expectedBase, remoteDigest, workspaceId } from "./runs";
import { gitWorkflow, localExecutionPolicy, projectKey, remoteAuthorization, strategy, workMode } from "./settings";

const coordinationLocation = z.enum(["worktree", "directory", "managed", "retired", "inaccessible", "unverifiable"]);
export type CoordinationLocation = z.infer<typeof coordinationLocation>;
export const usableCoordinationLocation = (location: CoordinationLocation | "blocked") =>
  location === "directory" || location === "worktree" || location === "managed";

/** What a worktree would start from. Reading it changes nothing in the checkout. */
export const coordinationBase = z.strictObject({
  ref: expectedBase.shape.ref,
  sha: expectedBase.shape.sha,
  /** The checkout that was read. */
  directory: z.string().min(1).max(1024),
  /** Modified or untracked entries there: they are not part of the base. */
  uncommitted: z.number().int().nonnegative(),
  /** The branch the project integrates into, as last fetched; null when none can be told. */
  integration: z.strictObject({
    ref: z.string().min(1).max(300), sha: expectedBase.shape.sha, remote: remoteDigest, behind: z.number().int().nonnegative(), ahead: z.number().int().nonnegative(),
  }).nullable(),
});
export type CoordinationBase = z.infer<typeof coordinationBase>;

/**
 * What a coordination started now in one project would use. It is a reading of the current routing and settings, not a
 * reservation, and it never states that the coordination tools are available: only the started session can confirm that.
 */
export const coordinatorPreview = z.strictObject({
  coordinator: z.strictObject({ provider: z.string().min(1).max(256), model: z.string().min(1).max(256) }).nullable(),
  /** Why no model is eligible: the router's exclusion codes. Empty when there is a coordinator. */
  reasons: z.array(z.string().max(60)).max(30),
  strategy,
  strategySource: z.enum(["global", "project"]),
  mode: workMode,
  workflow: gitWorkflow,
  remoteAuthorization,
  remoteAuthorizationNote: z.literal("remote_denied_above").optional(),
  /** `blocked`: Git cannot isolate this checkout now, so a start would fail. */
  workspace: coordinationLocation.or(z.literal("blocked")),
  /** Null outside Git, or when the base could not be read. */
  base: coordinationBase.nullable(),
  permissions: z.enum(["native_review", "supervised", "provider_default"]),
  /** The owner's policy for local models, which never coordinate; shown with the other authorizations. */
  localExecution: localExecutionPolicy.shape.mode.unwrap(),
  extraUsage: z.boolean(),
});
export type CoordinatorPreview = z.infer<typeof coordinatorPreview>;

/** Read-only. Lists the projects Paseo has open and, for one of them, the preview. */
export const coordinationOptionsRpc = defineZelqioRpc({
  name: "coordination.options",
  /** `workspaceId` previews a start in that workspace's directory instead of a project's root. */
  input: z.strictObject({ projectKey: projectKey.optional(), workspaceId: workspaceId.optional() }),
  data: z.strictObject({
    projects: z.array(z.strictObject({ key: z.string().min(1).max(400), name: z.string().max(200).nullable() })).max(200),
    selected: z.strictObject({
      key: z.string().min(1).max(400), cwd: z.string().min(1).max(1024), preview: coordinatorPreview,
      recoveryProject: projectKey.optional(),
    }).nullable(),
  }),
});
