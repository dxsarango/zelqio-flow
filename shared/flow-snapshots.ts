import { z } from "zod";
import { localAvailabilityRpc } from "./local-availability";
import { defineZelqioRpc } from "./rpc";
import { evidencePreviewRpc } from "./evidence-preview";
import { projectsListRpc } from "./local-state";
import { runsGetRpc, runsPageRpc } from "./run-views";

// The Flow UI polls stored snapshots. Keep the existing RPCs for callers that depend on their native refresh behavior.
/** Attaches the runtime when a person opens Flow. Snapshot reads are independent of this command. */
export const flowConnectRpc = defineZelqioRpc({ name: "flow.connect", input: z.strictObject({}), data: z.strictObject({ connected: z.literal(true) }) });
export const flowConnectionRpc = defineZelqioRpc({ name: "flow.connection", input: z.strictObject({}), data: z.strictObject({ connected: z.boolean() }) });

/** Refreshes only configured local models of the selected provider. */
export const flowAvailabilityRpc = {
  ...localAvailabilityRpc,
  name: "zelqio.flow.availability",
  input: z.strictObject({ provider: z.string().min(1).max(200) }),
};

/** The person's own mark that they saw an incident. Only the interface calls it: no agent tool does. */
export const flowRunsAcknowledgeRpc = defineZelqioRpc({
  name: "flow.runs.acknowledge",
  input: z.strictObject({ id: z.string().min(1).max(200), incident: z.string().min(1).max(64) }),
  data: z.strictObject({ acknowledged: z.literal(true) }),
});
export const flowRunsPageRpc = { ...runsPageRpc, name: "zelqio.flow.runs.page" };
export const flowRunsGetRpc = { ...runsGetRpc, name: "zelqio.flow.runs.get" };
export const flowEvidenceRpc = { ...evidencePreviewRpc, name: "zelqio.flow.evidence" };
export const flowProjectsRpc = { ...projectsListRpc, name: "zelqio.flow.projects" };
