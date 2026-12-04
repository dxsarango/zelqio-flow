import { evidencePreviewRpc } from "./evidence-preview";
import { projectsListRpc } from "./local-state";
import { runsGetRpc, runsPageRpc } from "./run-views";

// The Flow UI polls stored snapshots. Keep the existing RPCs for callers that depend on their native refresh behavior.
export const flowRunsPageRpc = { ...runsPageRpc, name: "zelqio.flow.runs.page" };
export const flowRunsGetRpc = { ...runsGetRpc, name: "zelqio.flow.runs.get" };
export const flowEvidenceRpc = { ...evidencePreviewRpc, name: "zelqio.flow.evidence" };
export const flowProjectsRpc = { ...projectsListRpc, name: "zelqio.flow.projects" };
