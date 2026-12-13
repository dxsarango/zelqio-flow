import { acknowledgeable, incidentOf, type Acknowledgement } from "./run-acknowledgements";
import type { Resolution } from "./run-resolutions";
import { ZelqioError } from "../shared/errors";
import { runViewLimits, type RunDetailData, type RunPageData, type RunSummary } from "../shared/run-views";
import type { RunRecord } from "../shared/runs";
import { normalizeProjectKey } from "../shared/scoped-settings";
import { projectKey } from "../shared/settings";
import { redactSecrets } from "./quota-signal";

/**
 * Read-only projections of the run records the plugin already holds. They never read conversations, files or Git, and
 * the listing carries no prompt, result, error, handoff or history text. Secrets are redacted at write time; every
 * text that leaves is redacted again and then cut to its bound.
 */

/** Redacts and then cuts, so a secret split by the cut cannot survive. Never leaves half of a surrogate pair. */
function bounded(value: string, size: number): { text: string; truncated: boolean } {
  const safe = redactSecrets(value);
  if (safe.length <= size) return { text: safe, truncated: false };
  const cut = safe.slice(0, size);
  const last = cut.charCodeAt(cut.length - 1);
  return { text: last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut, truncated: true };
}
const clipped = (value: string, size: number) => bounded(value, size).text;

/** Updated most recently first, then by id (code-unit order, so it never depends on the locale). */
const newestFirst = (a: RunRecord, b: RunRecord) => b.updatedAt - a.updatedAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

function keyOf(run: RunRecord): string | null {
  const key = run.projectKey ?? normalizeProjectKey(run.cwd);
  return projectKey.safeParse(key).success ? key : null;
}

/** The resolution of exactly this delivery, with the commit of the last independent approval, if there was one. */
function resolutionOf(run: RunRecord, found: Resolution | undefined): Pick<RunSummary, "resolution"> {
  // The key is absent, not null, on every run that has none.
  if (!found || found.publishedSha !== run.delivery?.sha || found.prUrl !== run.delivery.prUrl) return {};
  const reviewedSha = run.reviews?.filter(entry => entry.independent && entry.verdict === "approved").at(-1)?.sha ?? null;
  return { resolution: { prUrl: found.prUrl, publishedSha: found.publishedSha, mergedHeadSha: found.mergedHeadSha, mergeSha: found.mergeSha,
    relation: found.relation, at: found.at, reviewedSha } };
}

/** The mark for the current incident, or the offer to make one. A mark for an earlier incident says nothing. */
function acknowledgementOf(run: RunRecord, seen: Acknowledgement | undefined): Pick<RunSummary, "acknowledgement" | "acknowledgeable"> {
  const incident = incidentOf(run);
  if (seen?.incident === incident) return { acknowledgement: { at: seen.at } };
  return acknowledgeable(run) ? { acknowledgeable: incident } : {};
}

export function summarizeRun(run: RunRecord, found?: Resolution, seen?: Acknowledgement): RunSummary {
  const history: Record<string, number> = {};
  for (const item of run.history) history[item.kind] = (history[item.kind] ?? 0) + 1;
  const delivery = run.delivery;
  return {
    id: run.id,
    parentRunId: run.parentRunId,
    title: run.title ? clipped(run.title, runViewLimits.title) : null,
    role: run.role,
    capability: run.capability,
    status: run.status,
    attention: run.attention,
    stalled: run.stall !== undefined,
    outcome: run.outcome
      ? { state: run.outcome.state, notes: run.outcome.notes.slice(0, runViewLimits.notes).map(note => clipped(note, runViewLimits.note)) }
      : null,
    delivery: delivery
      ? {
        state: delivery.state,
        reason: delivery.reason ? clipped(delivery.reason, 200) : null,
        sha: delivery.sha ?? null,
        prUrl: delivery.prUrl ?? null,
        iteration: delivery.iteration ?? null,
        fix: delivery.fix
          ? { attempts: delivery.fix.attempts, since: delivery.fix.since, previousSha: delivery.fix.previousSha ?? null, checks: delivery.fix.checks ?? [] }
          : null,
        approval: delivery.approval ? { expiresAt: delivery.approval.expiresAt } : null,
      }
      : null,
    ...resolutionOf(run, found),
    ...acknowledgementOf(run, seen),
    current: run.current ? { provider: run.current.provider, model: run.current.model, agentId: run.current.agentId } : null,
    local: run.local
      ? { id: run.local.id, state: run.local.state, target: run.local.target, operations: run.local.operations,
        budgetMs: run.local.budgetMs, localOnly: run.local.localOnly, expiresAt: run.local.expiresAt,
        decidedBy: run.local.decidedBy ?? null, policyId: run.local.policyId ?? null }
      : null,
    attempts: run.attempts,
    effective: run.effective ?? null,
    projectKey: keyOf(run),
    createdAt: run.createdAt,
    updatedAt: run.updatedAt,
    resumeAt: run.resumeAt,
    history,
  };
}

/** The cursor only says where the previous page ended. It selects nothing but a position in the ordering. */
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const encodeCursor = (run: RunRecord) => Buffer.from(JSON.stringify({ updatedAt: run.updatedAt, id: run.id })).toString("base64url");

function decodeCursor(cursor: string): { updatedAt: number; id: string } {
  const invalid = () => new ZelqioError("invalid_input", "The cursor is not valid.");
  if (!BASE64URL.test(cursor)) throw invalid();
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
    const keys = value && typeof value === "object" ? Object.keys(value) : [];
    const { updatedAt, id } = value as { updatedAt?: unknown; id?: unknown };
    if (keys.length !== 2 || !Number.isSafeInteger(updatedAt) || (updatedAt as number) < 0 || typeof id !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(id)) throw invalid();
    // Only the exact encoding this server produces is accepted, so a hand-made variant of a valid cursor is refused.
    const decoded = { updatedAt: updatedAt as number, id };
    if (Buffer.from(JSON.stringify(decoded)).toString("base64url") !== cursor) throw invalid();
    return decoded;
  } catch {
    throw invalid();
  }
}

export interface RunPageQuery {
  cursor?: string;
  limit?: number;
  status?: RunRecord["status"];
  projectKey?: string;
  provider?: string;
  parentRunId?: string | null;
}

type Resolutions = ReadonlyMap<string, Resolution>;
type Acknowledgements = ReadonlyMap<string, Acknowledgement>;

export function buildRunPage(runs: RunRecord[], query: RunPageQuery, clock: () => number, resolutions?: Resolutions, seen?: Acknowledgements): RunPageData {
  const after = query.cursor === undefined ? undefined : decodeCursor(query.cursor);
  const limit = Math.min(query.limit ?? runViewLimits.page.default, runViewLimits.page.max);
  const matching = runs
    .filter(run => query.status === undefined || run.status === query.status)
    .filter(run => query.projectKey === undefined || keyOf(run) === query.projectKey)
    .filter(run => query.provider === undefined || run.current?.provider === query.provider)
    .filter(run => query.parentRunId === undefined || run.parentRunId === query.parentRunId)
    .sort(newestFirst);
  // Keyset position: later pages do not shift when runs are added or change before the cursor.
  const rest = after ? matching.filter(run => run.updatedAt < after.updatedAt || (run.updatedAt === after.updatedAt && run.id > after.id)) : matching;
  const page = rest.slice(0, limit);
  return {
    items: page.map(run => summarizeRun(run, resolutions?.get(run.id), seen?.get(run.id))),
    nextCursor: rest.length > limit ? encodeCursor(page[page.length - 1]!) : null,
    total: matching.length,
    generatedAt: clock(),
  };
}

export function buildRunDetail(runs: RunRecord[], id: string, clock: () => number, resolutions?: Resolutions, seen?: Acknowledgements): RunDetailData {
  const run = runs.find(item => item.id === id);
  if (!run) throw new ZelqioError("not_found", "The run does not exist.");
  const optional = (value: string | null, size: number) => (value ? bounded(value, size) : null);
  const summary = summarizeRun(run, resolutions?.get(run.id), seen?.get(run.id));
  return {
    ...summary,
    ...(run.overrides ? { requested: run.overrides } : {}),
    git: run.gitPlan
      ? { branch: clipped(run.gitPlan.branch, 300), baseRef: clipped(run.gitPlan.baseRef, 300), baseSha: run.gitPlan.baseSha }
      : null,
    local: run.local && summary.local
      ? { ...summary.local, objective: clipped(run.local.objective, 300), acceptance: clipped(run.local.acceptance, 500),
        files: (run.local.files ?? []).map(file => clipped(file, 200)) }
      : null,
    prompt: bounded(run.prompt, runViewLimits.prompt),
    result: optional(run.result, runViewLimits.result),
    error: optional(run.error, runViewLimits.error),
    events: run.history.map(item => ({
      kind: item.kind,
      at: item.at,
      provider: item.provider ?? null,
      model: item.model ?? null,
      agentId: item.agentId ?? null,
      note: item.note ? clipped(item.note, runViewLimits.historyNote) : null,
    })),
    childRunIds: runs.filter(item => item.parentRunId === run.id).sort(newestFirst).map(item => item.id),
    generatedAt: clock(),
  };
}
