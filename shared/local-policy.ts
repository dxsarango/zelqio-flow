import { z } from "zod";
import { defineZelqioRpc } from "./rpc";
import { localExecutionPolicy, localExecutionScope } from "./settings";

export const localPolicyRpc = defineZelqioRpc({
  name: "local.policy",
  input: z.strictObject({}),
  data: z.strictObject({
    mode: localExecutionPolicy.shape.mode,
    effectiveMode: localExecutionPolicy.shape.mode,
    id: z.string().max(64).nullable(),
    scope: localExecutionScope.nullable(),
    grantedAt: z.number().int().nonnegative().nullable(),
    expiresAt: z.number().int().nonnegative().nullable(),
    remainingMs: z.number().int().nonnegative().nullable(),
    valid: z.boolean(),
    runsGranted: z.number().int().nonnegative(),
    maxRuns: z.number().int().min(1).max(100),
    activeLocalRuns: z.number().int().nonnegative(),
    protectedPaths: z.array(z.string()),
  }),
});