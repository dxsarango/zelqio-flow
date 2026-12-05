import type { ActivityData } from "../shared/activity";

type ActivityRun = ActivityData["runs"][number];
type ActivityProvider = ActivityData["providers"][number];

/** Flags of one run for the Agents view, in a fixed order. Only ids and states: no text from the conversation. */
export function runActivityFlags(run: ActivityRun | undefined): { flags: Array<"stalled" | "attention" | "retried">; lastEvent: ActivityRun["lastEvent"] } {
  if (!run) return { flags: [], lastEvent: null };
  const flags: Array<"stalled" | "attention" | "retried"> = [];
  if (run.stalled) flags.push("stalled");
  if (run.attention) flags.push("attention");
  if (run.attempts > 1) flags.push("retried");
  return { flags, lastEvent: run.lastEvent };
}

export const indexActivity = (data: ActivityData | undefined): Map<string, ActivityRun> =>
  new Map((data?.runs ?? []).map(run => [run.id, run]));

/** Providers worth showing: any that is not simply inactive with unknown quota and nothing blocking. */
export const notableProviders = (data: ActivityData | undefined): ActivityProvider[] =>
  (data?.providers ?? []).filter(provider => provider.activity.state !== "inactive" || provider.blockers.length > 0 || provider.quota.state !== "unknown");
