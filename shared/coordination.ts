import { z } from "zod";
import { defineZelqioRpc } from "./rpc";
import { gitWorkflow, localExecutionPolicy, projectKey, remoteAuthorization, strategy, workMode } from "./settings";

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
  /** `blocked`: Git cannot isolate this checkout now, so a start would fail. */
  workspace: z.enum(["worktree", "directory", "blocked"]),
  permissions: z.enum(["native_review", "provider_default"]),
  /** The owner's policy for local models, which never coordinate; shown with the other authorizations. */
  localExecution: localExecutionPolicy.shape.mode.unwrap(),
  extraUsage: z.boolean(),
});
export type CoordinatorPreview = z.infer<typeof coordinatorPreview>;

/** Read-only. Lists the projects Paseo has open and, for one of them, the preview. */
export const coordinationOptionsRpc = defineZelqioRpc({
  name: "coordination.options",
  input: z.strictObject({ projectKey: projectKey.optional() }),
  data: z.strictObject({
    projects: z.array(z.strictObject({ key: z.string().min(1).max(400), name: z.string().max(200).nullable() })).max(200),
    selected: z.strictObject({ key: z.string().min(1).max(400), cwd: z.string().min(1).max(1024), preview: coordinatorPreview }).nullable(),
  }),
});
