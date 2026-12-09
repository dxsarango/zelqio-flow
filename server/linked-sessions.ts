import { normalizeProjectKey } from "../shared/project-key";
import { draftOrchestration } from "../shared/orchestration";
import type { LinkedSession, LinkedSessionsData } from "../shared/linked-sessions";
import type { RunRecord } from "../shared/runs";

/** What the projection needs of a native agent, as the Paseo list reports it. */
export interface NativeAgentView {
  id: string;
  status: string;
  cwd: string;
  title: string | null;
  provider: string | null;
  model: string | null;
  updatedAt: number | null;
  turnStartedAt: number | null;
  pendingPermissions: number;
  archived: boolean;
  parentAgentId: string | null;
  metadata: Readonly<Record<string, unknown>>;
}

const live = new Set(["running", "initializing"]);
const statuses = new Set(["running", "initializing", "idle", "error", "closed"]);
const running = (run: RunRecord) => run.status === "running" || run.status === "waiting_quota" || run.status === "queued";

/**
 * Native conversations linked to Zelqio by the Automatic intent that are working now without a live run. Informational
 * only: it grants nothing, reopens nothing and creates no run. A session that a run already covers is left to that run.
 */
export function buildLinkedSessions(agents: readonly NativeAgentView[], runs: readonly RunRecord[], now: number, complete = true): LinkedSessionsData {
  const byAgent = new Map<string, RunRecord[]>();
  for (const run of runs) {
    const agentId = run.current?.agentId;
    if (!agentId) continue;
    const list = byAgent.get(agentId) ?? [];
    list.push(run);
    byAgent.set(agentId, list);
  }
  const sessions: LinkedSession[] = [];
  for (const agent of agents) {
    // A delegated worker belongs to its coordinator's run; an archived or intent-less session is not linked work.
    if (agent.archived || agent.parentAgentId || Object.hasOwn(agent.metadata, "zelqio.parent")) continue;
    if (draftOrchestration(agent.metadata) !== "automatic") continue;
    const working = live.has(agent.status) || agent.pendingPermissions > 0;
    if (!working) continue;
    const known = byAgent.get(agent.id) ?? [];
    if (known.some(running)) continue;
    const last = [...known].sort((a, b) => b.updatedAt - a.updatedAt)[0];
    const routing = agent.metadata["zelqio-flow.routing"] as { provider?: unknown; model?: unknown } | undefined;
    sessions.push({
      agentId: agent.id,
      title: agent.title ? agent.title.slice(0, 160) : null,
      projectKey: agent.cwd ? normalizeProjectKey(agent.cwd) : null,
      provider: typeof routing?.provider === "string" ? routing.provider : agent.provider,
      model: typeof routing?.model === "string" && routing.model ? routing.model : agent.model,
      nativeStatus: statuses.has(agent.status) ? agent.status as LinkedSession["nativeStatus"] : "running",
      turnStartedAt: agent.turnStartedAt,
      updatedAt: agent.updatedAt ?? now,
      pendingPermissions: agent.pendingPermissions,
      linkage: last ? "after_finished_run" : "no_run",
      lastRun: last ? { id: last.id, status: last.status, updatedAt: last.updatedAt, deliveryState: last.delivery?.state ?? null } : null,
      authority: "unconfirmed",
    });
  }
  sessions.sort((a, b) => b.updatedAt - a.updatedAt);
  return { generatedAt: now, sessions: sessions.slice(0, 50), complete: complete && sessions.length <= 50 };
}
