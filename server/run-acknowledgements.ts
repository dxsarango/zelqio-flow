import { createHash } from "node:crypto";
import { z } from "zod";
import type { RunRecord } from "../shared/runs";
import { ZelqioError } from "../shared/errors";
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

/** Reasons that name something still open: it must stay in sight. */
const OPEN_REASONS = ["operation_pending", "operation_uncertain", "integration_worktree_dirty", "worktree_changed"];

/**
 * Whether the record alone allows acknowledging the run: it has finished and nothing is waiting on a decision, a scheduled
 * look or an unpublished commit. Git is checked again when the person asks.
 */
export function acknowledgeable(run: RunRecord): boolean {
  if (run.status !== "delivered" && run.status !== "failed" && run.status !== "cancelled") return false;
  if (run.pending || run.handoff || run.local?.state === "proposed" || run.local?.state === "postponed") return false;
  const delivery = run.delivery;
  if (!delivery) return true;
  return !(delivery.state === "pending" && run.status === "delivered") && delivery.nextAt === undefined && !delivery.approval &&
    !OPEN_REASONS.includes(delivery.reason ?? "") && !(delivery.retained && delivery.state === "blocked") &&
    !(delivery.sha && !delivery.prUrl && ["blocked", "manual", "remote_denied", "review"].includes(delivery.state));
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

  /** By run id. An unreadable file means nothing was acknowledged. */
  async read(): Promise<Map<string, Acknowledgement>> {
    const data = await this.store.snapshot().catch(() => ({ acknowledged: [] as Acknowledgement[] }));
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
  /** Read-only. */
  openWork(run: RunRecord): Promise<"operation_pending" | "unpublished_work" | null>;
  clock(): number;
}

/** Call it between the manager's own mutations. Refused unless the person saw the current incident and nothing is left open. */
export async function acknowledgeRun(deps: AcknowledgeDeps, input: { id: string; incident: string }): Promise<void> {
  const run = (await deps.runs()).find(entry => entry.id === input.id);
  if (!run) throw new ZelqioError("not_found", "The run does not exist.");
  if (incidentOf(run) !== input.incident) throw new ZelqioError("invalid_input", "The run changed since you read it. Review it again.");
  if (!acknowledgeable(run)) throw new ZelqioError("invalid_input", "This run is still waiting on something and stays in Attention.");
  const open = await deps.openWork(run).catch(() => "unpublished_work" as const);
  if (open === "operation_pending") throw new ZelqioError("invalid_input", "A Git operation of this run is still pending, so it stays in Attention.");
  if (open) throw new ZelqioError("invalid_input", "Its checkout or branch holds work that is not published, or it cannot be checked, so it stays in Attention.");
  await deps.acknowledgements.record({ run: run.id, incident: input.incident, at: deps.clock() });
}
