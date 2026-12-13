import type { PluginNotificationSendInput } from "@getpaseo/plugin/server";
import type { RunRecord } from "../shared/runs";

/** The delivery fact worth telling a person about, if any. Moving between waiting states of one pull request is not news. */
function fact(run: RunRecord): string | undefined {
  const delivery = run.delivery;
  switch (delivery?.state) {
    case "review": case "checks": return delivery.prUrl ? "published" : undefined;
    case "merged": case "direct": case "local": case "manual": case "remote_denied": return delivery.state;
    case "blocked": return `blocked:${delivery.reason ?? ""}`;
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
  const now = fact(run);
  if (!now || now === fact(before) || !run.delivery) return null;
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
    title, body: body || "Zelqio Flow", key: `zelqio-delivery:${run.id}:${now}`.slice(0, 200),
    open: run.current ? { type: "agent", agentId: run.current.agentId } : { type: "screen", screenId: "status" },
  };
}
