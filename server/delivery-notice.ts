import type { PluginNotificationSendInput } from "@getpaseo/plugin/server";
import { z } from "zod";
import type { RunRecord } from "../shared/runs";
import { VersionedStore } from "./store";

const toldState = z.strictObject({ keys: z.array(z.string().max(128)) });

/**
 * Sends each notice once, when a delivery goes back and forth or the plugin restarts. Remembered apart from the run
 * records: their bounded history is evidence for delivery decisions, and an older version ignores this file.
 */
export function notifyOnce(directory: string, send: (notice: PluginNotificationSendInput) => Promise<unknown>) {
  const told = new VersionedStore({ dir: directory, name: "delivery-notices", version: 1, schema: toldState, defaults: () => ({ keys: [] }) });
  return async (notice: PluginNotificationSendInput): Promise<void> => {
    const key = notice.key!;
    const first = await told.update(state => state.keys.includes(key) ? { result: false }
      : { result: true, next: { keys: [...state.keys, key].slice(-1000) } });
    // Not awaited: the caller runs inside the manager's queue, and a notification with no answer must not stall it.
    if (first) void send(notice).catch(() => undefined);
  };
}

/** The delivery fact worth telling a person about, if any. Moving between waiting states of one pull request is not news. */
function deliveryFact(run: RunRecord): string | undefined {
  const delivery = run.delivery;
  switch (delivery?.state) {
    case "review": case "checks": return delivery.prUrl ? "published" : undefined;
    case "merged": case "direct": case "local": case "manual": case "remote_denied": return delivery.state;
    // A block that will be looked at again (a failed read, an unconfirmed outcome) is not yet news.
    case "blocked": return delivery.nextAt === undefined ? `blocked:${delivery.reason ?? ""}` : undefined;
    default: return undefined;
  }
}

// The daemon does not know the language of the device that receives this, so the title carries both.
const TITLES: Record<string, [string, string]> = {
  published: ["published", "publicada"], merged: ["merged", "fusionada"], direct: ["Delivered to the branch", "Entregado en la rama"],
  local: ["Local commit ready", "Commit local listo"], manual: ["Delivery needs you", "La entrega te necesita"],
  remote_denied: ["Remote delivery not authorized", "Entrega remota no autorizada"], blocked: ["Delivery blocked", "Entrega bloqueada"],
};

/**
 * The notification for a delivery that just changed, built only from persisted delivery data. It carries no request text:
 * a push notification leaves the machine. Sending it never touches the delivery, and nothing is sent to the model.
 */
export function deliveryNotice(before: RunRecord, run: RunRecord, tasks: readonly RunRecord[]): PluginNotificationSendInput | null {
  const now = deliveryFact(run);
  if (!now || now === deliveryFact(before) || !run.delivery) return null;
  const { sha, prUrl, reason } = run.delivery;
  const kind = now.split(":", 1)[0]!;
  const [en, es] = TITLES[kind]!;
  const pull = prUrl?.match(/\/pull\/(\d+)$/)?.[1];
  const title = kind === "published" || kind === "merged" ? `PR${pull ? ` #${pull}` : ""} ${en} · ${es}` : `${en} · ${es}`;
  const review = run.reviews?.filter(entry => entry.independent && entry.sha === sha).at(-1)?.verdict;
  const qa = tasks.filter(task => task.parentRunId === run.id && task.capability === "test");
  const body = [
    sha?.slice(0, 7),
    review === "approved" ? "review ✓" : review === "changes_requested" ? "review ✗" : undefined,
    // A finished test task is not a passed one: only its failure or completion is known here.
    qa.some(task => task.status === "failed") ? "QA ✗" : qa.some(task => task.status === "delivered") ? "QA finished · terminado" : undefined,
    reason,
  ].filter(Boolean).join(" · ");
  return {
    title, body: body || "Zelqio Flow", // Paseo refuses keys over 128 characters; the fact goes first so that truncating never merges two of them.
    key: `zelqio:${now}:${run.id}`.slice(0, 128),
    open: run.current ? { type: "agent", agentId: run.current.agentId } : { type: "screen", screenId: "status" },
  };
}
