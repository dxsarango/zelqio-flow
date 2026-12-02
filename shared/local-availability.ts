import { z } from "zod";
import { defineZelqioRpc } from "./rpc";

const timestamp = z.int().nonnegative();
const state = z.enum(["available", "unavailable"]);
const detail = z.enum(["ready", "answering", "auth_rejected", "not_ready", "no_answer"]);

/** Read-only: whether the server of each model with a configured probe answers, plus the last state changes. No probe URLs. */
export const localAvailabilityRpc = defineZelqioRpc({
  name: "local.availability",
  input: z.strictObject({}),
  data: z.strictObject({
    models: z.array(z.strictObject({ provider: z.string(), model: z.string(), availability: state, detail, checkedAt: timestamp, since: timestamp })),
    events: z.array(z.strictObject({ provider: z.string(), model: z.string(), from: z.enum(["unknown", "available", "unavailable"]), to: state, at: timestamp })),
  }),
});
