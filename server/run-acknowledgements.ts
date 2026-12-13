import { createHash } from "node:crypto";
import { z } from "zod";
import type { RunRecord } from "../shared/runs";
import { ZelqioError } from "../shared/errors";
import type { Unrest } from "./run-resolutions";
import { VersionedStore } from "./store";

const acknowledgement = z.strictObject({ run: z.string().min(1), incident: z.string().min(1).max(64), at: z.number().int().nonnegative() });
export type Acknowledgement = z.infer<typeof acknowledgement>;
const state = z.strictObject({ acknowledged: z.array(acknowledgement) });

/** Identifies what a person saw of a run that needs a look: when any of it changes, or something new happens, it is another incident. */
export function incidentOf(run: RunRecord): string {
  const delivery = run.delivery;
  const last = run.history.findLast(event => ["stalled", "failed", "waiting", "exhausted"].includes(event.kind));
  return createHash("sha256").update(JSON.stringify([
    run.status, run.attention, run.attempts, run.error, run.outcome?.state, run.outcome?.notes, run.local?.state,
    delivery?.state, delivery?.reason, delivery?.sha, delivery?.prUrl, delivery?.iteration, last?.kind, last?.at,
  ])).digest("hex").slice(0, 32);
}

/** Reasons recorded only after the pull request was seen holding the published commit. */
const HELD_BY_PULL = ["checks_failed", "checks_unverified", "merge_not_authorized", "human_approval_required", "integration_unverified",
  "protections_unverified", "github_changes_requested", "github_approval_stale", "awaiting_github_review", "merge_queue_required",
  "pull_request_closed", "rejected_by_owner"];
const STOPS = ["blocked", "manual", "remote_denied", "review"];
/** Reasons that name something still open: it must stay in sight. */
const OPEN_REASONS = ["operation_pending", "operation_uncertain", "integration_worktree_dirty", "worktree_changed"];

/**
 * Whether the record alone allows acknowledging the run: it has finished and nothing is waiting on a decision or a
 * scheduled look, and a commit of a stopped delivery is one its pull request was seen holding. Git and the agent are
 * checked when the person asks, and again while the mark stands.
 */
export function acknowledgeable(run: RunRecord): boolean {
  if (run.status !== "delivered" && run.status !== "failed" && run.status !== "cancelled") return false;
  if (run.pending || run.handoff || run.local?.state === "proposed" || run.local?.state === "postponed") return false;
  const delivery = run.delivery;
  if (!delivery) return true;
  return !(delivery.state === "pending" && run.status === "delivered") && delivery.nextAt === undefined && !delivery.approval &&
    !OPEN_REASONS.includes(delivery.reason ?? "") && !(delivery.retained && delivery.state === "blocked") &&
    !(delivery.sha && STOPS.includes(delivery.state) && !(delivery.prUrl && HELD_BY_PULL.includes(delivery.reason ?? "")));
}

/**
 * The incidents a person marked as seen. It authorizes, resolves and changes nothing: the run keeps its record, and another
 * incident needs attention again. Kept apart from the run records; forgotten with its run and with the local data.
 */
export class RunAcknowledgements {
  private readonly store;
  constructor(directory: string) {
    this.store = new VersionedStore({ dir: directory, name: "run-acknowledgements", version: 1, schema: state, defaults: () => ({ acknowledged: [] }) });
  }

  /** By run id. An unreadable file means nothing was acknowledged: a withdrawn mark must not come back from the backup. */
  async read(): Promise<Map<string, Acknowledgement>> {
    const data = await this.store.snapshot({ primaryOnly: true }).catch(() => ({ acknowledged: [] as Acknowledgement[] }));
    return new Map(data.acknowledged.map(entry => [entry.run, entry]));
  }

  async record(entry: Acknowledgement): Promise<void> {
    await this.store.update(current => ({ result: null, next: { acknowledged: [...current.acknowledged.filter(item => item.run !== entry.run), entry] } }));
  }

  async forget(alive: (run: string) => boolean): Promise<void> {
    await this.store.update(current => {
      const acknowledged = current.acknowledged.filter(entry => alive(entry.run));
      return acknowledged.length === current.acknowledged.length ? { result: null } : { result: null, next: { acknowledged } };
    });
    await this.store.refreshBackup((backup, current) => {
      const runs = new Set(current.acknowledged.map(entry => entry.run));
      return backup.acknowledged.some(entry => !runs.has(entry.run));
    });
  }
}

export interface AcknowledgeDeps {
  runs(): Promise<readonly RunRecord[]>;
  acknowledgements: RunAcknowledgements;
  /** Changes nothing of the run. */
  open(run: RunRecord): Promise<Unrest | null>;
  clock(): number;
}

const REFUSALS: Record<Unrest, string> = {
  operation_pending: "A Git operation of this run is still pending, so it stays in Attention.",
  unpublished_work: "Its checkout or branch holds work that is not published, or it cannot be checked, so it stays in Attention.",
  agent_active: "Its agent is still active, or cannot be read, so it stays in Attention.",
};

/** Call it between the manager's own mutations. Refused unless the person saw the current incident and nothing is left open. */
export async function acknowledgeRun(deps: AcknowledgeDeps, input: { id: string; incident: string }): Promise<void> {
  const run = (await deps.runs()).find(entry => entry.id === input.id);
  if (!run) throw new ZelqioError("not_found", "The run does not exist.");
  if (incidentOf(run) !== input.incident) throw new ZelqioError("invalid_input", "The run changed since you read it. Review it again.");
  if (!acknowledgeable(run)) throw new ZelqioError("invalid_input", "This run is still waiting on something and stays in Attention.");
  const open = await deps.open(run).catch(() => "unpublished_work" as const);
  if (open) throw new ZelqioError("invalid_input", REFUSALS[open]);
  await deps.acknowledgements.record({ run: run.id, incident: input.incident, at: deps.clock() });
}

/** Call it between the manager's own mutations: new activity of an agent makes its run need a look again. */
export async function withdrawForAgent(deps: Pick<AcknowledgeDeps, "runs" | "acknowledgements">, agentId: string): Promise<void> {
  const marked = await deps.acknowledgements.read();
  if (!marked.size) return;
  const gone = new Set((await deps.runs()).filter(run => run.current?.agentId === agentId && marked.has(run.id)).map(run => run.id));
  if (gone.size) await deps.acknowledgements.forget(id => !gone.has(id));
}

const LOOK_AGAIN = 5 * 60_000;
const PER_SWEEP = 10;

/**
 * Looks again at what was marked, longest waiting first, and withdraws the mark of a run that is no longer as it was
 * when marked: another incident, work left open or an active agent. The waits live in memory and restart with the plugin.
 */
export function acknowledgementReviewer(deps: Omit<AcknowledgeDeps, "clock"> & {
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  clock(): number;
}): () => Promise<void> {
  const checked = new Map<string, number>();
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      const now = deps.clock();
      const due = [...(await deps.acknowledgements.read()).values()]
        .filter(entry => (checked.get(entry.run) ?? -LOOK_AGAIN) + LOOK_AGAIN <= now)
        .sort((a, b) => (checked.get(a.run) ?? 0) - (checked.get(b.run) ?? 0)).slice(0, PER_SWEEP);
      for (const mark of due) {
        checked.set(mark.run, now);
        await deps.exclusive(async () => {
          const run = (await deps.runs()).find(entry => entry.id === mark.run);
          if (!run) return;
          if (incidentOf(run) === mark.incident && acknowledgeable(run) && !await deps.open(run).catch(() => "unpublished_work" as const)) return;
          await deps.acknowledgements.forget(id => id !== mark.run);
        });
      }
    } finally {
      running = false;
    }
  };
}
