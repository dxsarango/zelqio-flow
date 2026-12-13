import { z } from "zod";
import { mergedPull, type MergedPull } from "../shared/run-resolution";
import type { RunRecord } from "../shared/runs";
import { VersionedStore } from "./store";

const resolution = mergedPull.extend({ run: z.string().min(1), at: z.number().int().nonnegative() });
export type Resolution = z.infer<typeof resolution>;
const state = z.strictObject({ resolved: z.array(resolution) });

/**
 * What was found out about a finished run after it ended. Kept apart from the run records, which stay as history; an older
 * version ignores the file. Forgotten with its run (retention) and with the local data.
 */
export class RunResolutions {
  private readonly store;
  constructor(directory: string) {
    this.store = new VersionedStore({ dir: directory, name: "run-resolutions", version: 1, schema: state, defaults: () => ({ resolved: [] }) });
  }

  /** By run id. An unreadable file means nothing is known, never that something was resolved. */
  async read(): Promise<Map<string, Resolution>> {
    const data = await this.store.snapshot().catch(() => ({ resolved: [] as Resolution[] }));
    return new Map(data.resolved.map(entry => [entry.run, entry]));
  }

  async record(entry: Resolution): Promise<void> {
    await this.store.update(current => ({ result: null, next: { resolved: [...current.resolved.filter(item => item.run !== entry.run), entry] } }));
  }

  async forget(alive: (run: string) => boolean): Promise<void> {
    await this.store.update(current => {
      const resolved = current.resolved.filter(entry => alive(entry.run));
      return resolved.length === current.resolved.length ? { result: null } : { result: null, next: { resolved } };
    });
    await this.store.refreshBackup((backup, current) => {
      const runs = new Set(current.resolved.map(entry => entry.run));
      return backup.resolved.some(entry => !runs.has(entry.run));
    });
  }
}

/** A finished run whose published pull request Zelqio Flow stopped following, or still shows as not merged. */
function unsettled(run: RunRecord, known: ReadonlyMap<string, Resolution>): boolean {
  const delivery = run.delivery;
  return (run.status === "delivered" || run.status === "failed" || run.status === "cancelled") && !!run.gitPlan &&
    !!delivery?.prUrl && !!delivery.sha && ["blocked", "review", "checks"].includes(delivery.state) &&
    // A delivery with a scheduled look is still followed by the delivery itself.
    delivery.nextAt === undefined && known.get(run.id)?.publishedSha !== delivery.sha;
}

/** An agent that works, waits or asks for permission may still change the run's checkout; so does work left open in it. */
export async function atRest(run: RunRecord, found: MergedPull, deps: {
  snapshot(agentId: string): Promise<{ status: string; waiting?: boolean; pendingPermissions: number } | null>;
  openWork(run: RunRecord, expected: string): Promise<unknown>;
}): Promise<boolean> {
  const agent = run.current ? await deps.snapshot(run.current.agentId) : null;
  if (agent && (agent.status === "running" || agent.status === "initializing" || agent.waiting || agent.pendingPermissions)) return false;
  return !await deps.openWork(run, found.publishedSha);
}

export interface ReconcileDeps {
  runs(): Promise<readonly RunRecord[]>;
  resolutions: RunResolutions;
  /** Read-only. Null when nothing is provable. */
  observe(run: RunRecord): Promise<MergedPull | null>;
  /** Asked right before writing: the run's agent is at rest and nothing of the run is open. */
  quiet(run: RunRecord, found: MergedPull): Promise<boolean>;
  /** Runs the write between the manager's own mutations, so a removed run is never written about. */
  exclusive<T>(work: () => Promise<T>): Promise<T>;
  clock(): number;
}

const FIRST_WAIT = 10 * 60_000;
const LONGEST_WAIT = 6 * 60 * 60_000;
const PER_SWEEP = 3;

/**
 * Looks for merges that happened outside Zelqio Flow. It only reads: no run, branch, pull request or approval changes. A
 * few runs per sweep, and each one less often while nothing changes. The waits live in memory and restart with the plugin.
 */
export function mergeReconciler(deps: ReconcileDeps): () => Promise<void> {
  const next = new Map<string, { at: number; wait: number }>();
  let running = false;
  return async () => {
    if (running) return;
    running = true;
    try {
      const known = await deps.resolutions.read();
      const now = deps.clock();
      // Longest waiting first: a run never looked at has waited since it last changed, so newer ones cannot starve it.
      const since = (run: RunRecord) => next.get(run.id)?.at ?? run.updatedAt;
      const due = (await deps.runs()).filter(run => unsettled(run, known) && (next.get(run.id)?.at ?? 0) <= now)
        .sort((a, b) => since(a) - since(b)).slice(0, PER_SWEEP);
      for (const run of due) {
        const wait = Math.min((next.get(run.id)?.wait ?? FIRST_WAIT / 2) * 2, LONGEST_WAIT);
        next.set(run.id, { at: now + wait, wait });
        const found = await deps.observe(run).catch(() => null);
        if (!found) continue;
        await deps.exclusive(async () => {
          // What was proven is of the delivery as it was read: a run that was removed or changed since is left alone.
          const current = (await deps.runs()).find(entry => entry.id === run.id);
          if (!current || JSON.stringify(current.delivery) !== JSON.stringify(run.delivery)) return;
          if (await deps.quiet(current, found).catch(() => false)) await deps.resolutions.record({ ...found, run: run.id, at: deps.clock() });
        });
      }
    } finally {
      running = false;
    }
  };
}
