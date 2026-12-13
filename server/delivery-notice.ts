import type { PluginNotificationSendInput } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { RunRecord } from "../shared/runs";
import { reviewEvidence } from "./independent-review";
import { VersionedStore } from "./store";

/** One thing to tell about a run's delivery: `fact` is what makes it new, `input` is what Paseo receives. */
export interface DeliveryNotice {
  run: string;
  fact: string;
  input: PluginNotificationSendInput;
}

const toldState = z.strictObject({ told: z.array(z.strictObject({ run: z.string().min(1), fact: z.string().max(300) })) });
/** Bounds one run's memory. It never pushes out what was told about another run. */
const PER_RUN = 50;

/**
 * Sends each notice once per run: when a delivery goes back and forth, after a restart or a plugin reload. Remembered
 * apart from the run records, whose bounded history is evidence for delivery decisions; an older version ignores the
 * file. It is forgotten with its run (retention) and with the local data.
 */
export class DeliveryNotices {
  private readonly store;
  constructor(directory: string, private readonly send: (notice: PluginNotificationSendInput) => Promise<unknown>) {
    this.store = new VersionedStore({ dir: directory, name: "delivery-notices", version: 1, schema: toldState, defaults: () => ({ told: [] }) });
  }

  /** At most once: the fact is stored before sending, so a lost notification is not repeated. */
  announce = async ({ run, fact, input }: DeliveryNotice): Promise<void> => {
    const first = await this.store.update(state => {
      if (state.told.some(entry => entry.run === run && entry.fact === fact)) return { result: false };
      const mine = [...state.told.filter(entry => entry.run === run), { run, fact }].slice(-PER_RUN);
      return { result: true, next: { told: [...state.told.filter(entry => entry.run !== run), ...mine] } };
    });
    // Not awaited: the caller runs inside the manager's queue, and a notification with no answer must not stall it.
    if (first) void this.send(input).catch(() => undefined);
  };

  /** Drops what was told about runs that no longer exist, from the file and from its previous copy. */
  async forget(alive: (run: string) => boolean): Promise<void> {
    await this.store.update(state => {
      const told = state.told.filter(entry => alive(entry.run));
      return told.length === state.told.length ? { result: null } : { result: null, next: { told } };
    });
    await this.store.refreshBackup((backup, current) => {
      const runs = new Set(current.told.map(entry => entry.run));
      return backup.told.some(entry => !runs.has(entry.run));
    });
  }
}

const NEEDS_PERSON = new Set(["remote_access_denied", "delivery_settings_changed", "approval_invalidated"]);
/**
 * The facts that prove the commit left the machine, all backed by a pull request: only their notices identify it or what
 * was found about it. A direct delivery can target a repository on this machine, so it proves nothing of the sort.
 */
const PUBLISHED = new Set(["published", "checks_failed", "merged"]);

/** The delivery fact worth telling a person about, if any. Moving between waiting states of one pull request is not news. */
function deliveryFact(run: RunRecord): string | undefined {
  const delivery = run.delivery;
  switch (delivery?.state) {
    // Publication, and CI that failed on it. A later commit on the same pull request is a new publication.
    case "review": case "checks":
      // These reasons leave open whether the pull request holds this commit, so no publication is claimed.
      if (!delivery.prUrl || delivery.reason === "awaiting_pull_request_head") return undefined;
      if (NEEDS_PERSON.has(delivery.reason ?? "")) return `manual:${delivery.reason}`;
      return `${delivery.reason === "checks_failed" ? "checks_failed" : "published"}:${delivery.sha ?? ""}`;
    case "merged": case "direct": case "local": case "manual": case "remote_denied": return delivery.state;
    // A block that will be looked at again (a failed read, an unconfirmed outcome) is not yet news.
    case "blocked": return delivery.nextAt === undefined ? `blocked:${delivery.reason ?? ""}` : undefined;
    default: return undefined;
  }
}

// The daemon does not know the language of the device that receives this, so the title carries both.
const TITLES: Record<string, [string, string]> = {
  published: ["published", "publicada"], checks_failed: ["checks failed", "checks fallidos"], merged: ["merged", "fusionada"], direct: ["Delivered to the branch", "Entregado en la rama"],
  local: ["Local commit ready", "Commit local listo"], manual: ["Delivery needs you", "La entrega te necesita"],
  remote_denied: ["Remote delivery not authorized", "Entrega remota no autorizada"], blocked: ["Delivery blocked", "Entrega bloqueada"],
};

/**
 * The notification for a delivery that just changed, built only from persisted delivery data. It carries no request text:
 * a push notification leaves the machine. Sending it never touches the delivery, and nothing is sent to the model.
 */
export function deliveryNotice(before: RunRecord, run: RunRecord, tasks: readonly RunRecord[]): DeliveryNotice | null {
  const now = deliveryFact(run);
  if (!now || now === deliveryFact(before) || !run.delivery) return null;
  const { sha, prUrl, reason } = run.delivery;
  const kind = now.split(":", 1)[0]!;
  const [en, es] = TITLES[kind]!;
  const pull = prUrl?.match(/\/pull\/(\d+)$/)?.[1];
  const title = kind === "published" || kind === "merged" || kind === "checks_failed" ? `PR${pull ? ` #${pull}` : ""} ${en} · ${es}` : `${en} · ${es}`;
  // A push notification leaves the machine: nothing about a commit that stayed on it goes along.
  const published = PUBLISHED.has(kind);
  const review = published && sha ? reviewEvidence(run.reviews, sha) : "unknown";
  const qa = published ? tasks.filter(task => task.parentRunId === run.id && task.capability === "test") : [];
  const body = [
    published ? sha?.slice(0, 7) : undefined,
    review === "passed" ? "review ✓" : review === "failed" ? "review ✗" : undefined,
    // A finished test task is not a passed one: only its failure or completion is known here.
    qa.some(task => task.status === "failed") ? "QA ✗" : qa.some(task => task.status === "delivered") ? "QA finished · terminado" : undefined,
    // CI is not summarized: a delivery waiting for checks may already have them and be waiting for something else.
    reason,
  ].filter(Boolean).join(" · ");
  return {
    run: run.id, fact: now,
    input: {
      title, body: body || "Zelqio Flow",
      // Paseo refuses keys over 128 characters; the fact goes first so that truncating never merges two of them.
      key: `zelqio:${now}:${run.id}`.slice(0, 128),
      open: run.current ? { type: "agent", agentId: run.current.agentId } : { type: "screen", screenId: "status" },
    },
  };
}
