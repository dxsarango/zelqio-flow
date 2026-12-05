import { activityLimit, type ActivityData } from "../shared/activity";
import type { RunRecord } from "../shared/runs";
import { MAX_USAGE_AGE_MS } from "../shared/usage";
import { projectActivity } from "./activity-projection";

/**
 * Code-unit comparison for run and provider ids, so the order is stable across locales.
 */
function codeUnitCompare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Projects the activity of the runs the plugin already holds. Read-only and local: it never reads conversations,
 * calls GitHub or runs commands, and the output carries no prompt, title, result or error text.
 *
 * Limits of what a run record holds: it has no usage reports, so `projectActivity` receives an empty, unavailable
 * snapshot and every provider's quota is reported as "unknown" (never "verified"). A provider's activity comes from
 * the run it currently serves (`active` at the run's last update) or from a suspension recorded in `suspended`
 * (`inactive`); the record has no finer provider-level observation.
 */
export function buildActivityView(runs: RunRecord[], limit: number | undefined, clock: () => number): ActivityData {
  const now = clock();
  const providers = new Map<string, { activity?: { state: "active" | "inactive"; observedAt: number }; suspendedSince?: number }>();
  const entry = (id: string) => providers.get(id) ?? providers.set(id, {}).get(id)!;

  for (const run of runs) {
    for (const [id, at] of Object.entries(run.suspended)) {
      const item = entry(id);
      item.suspendedSince = Math.max(item.suspendedSince ?? 0, at);
      if (!item.activity) item.activity = { state: "inactive", observedAt: at };
    }
  }
  for (const run of runs) {
    if (run.status !== "running" || !run.current) continue;
    const item = entry(run.current.provider);
    if (item.activity?.state !== "active" || item.activity.observedAt < run.updatedAt) {
      item.activity = { state: "active", observedAt: Math.min(run.updatedAt, now) };
    }
  }

  const children = new Map<string, string[]>();
  for (const run of runs) {
    if (run.parentRunId) children.set(run.parentRunId, [...(children.get(run.parentRunId) ?? []), run.id]);
  }
  const cap = Math.min(limit ?? activityLimit.default, activityLimit.max);
  const ordered = [...runs].sort((a, b) => b.updatedAt - a.updatedAt || codeUnitCompare(a.id, b.id));

  return {
    generatedAt: now,
    totalRuns: runs.length,
    truncated: ordered.length > cap,
    providers: projectActivity(
      { providers: [...providers].map(([providerId, value]) => ({ providerId, ...value })).sort((a, b) => codeUnitCompare(a.providerId, b.providerId)), maxActivityAgeMs: MAX_USAGE_AGE_MS },
      { status: "unavailable", reports: [] },
      () => now,
    ),
    runs: ordered.slice(0, cap).map(run => {
      const last = run.history.at(-1);
      const history: Record<string, number> = {};
      for (const item of run.history) history[item.kind] = (history[item.kind] ?? 0) + 1;
      return {
        id: run.id,
        parentRunId: run.parentRunId,
        childRunIds: children.get(run.id) ?? [],
        dependsOn: run.dependsOn,
        role: run.role,
        status: run.status,
        attention: run.attention,
        stalled: run.stall !== undefined,
        deliveryState: run.delivery?.state ?? null,
        outcome: run.status === "delivered" ? run.outcome?.state ?? null : null,
        attempts: run.attempts,
        provider: run.current?.provider ?? null,
        lastEvent: last ? { kind: last.kind, at: last.at } : null,
        history,
        createdAt: run.createdAt,
        updatedAt: run.updatedAt,
      };
    }),
  };
}
