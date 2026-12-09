import { z } from "zod";
import { MAX_USAGE_AGE_MS, type UsageSnapshot, type UsageStatus } from "../shared/usage";

const READ_INTERVAL_MS = 30_000;
const MAX_BACKOFF_MS = 2 * 60_000;

const sdkUsage = z.object({
  fetchedAt: z.string().nullish(),
  providers: z.array(z.object({
    providerId: z.string(),
    status: z.enum(["available", "unavailable", "error"]),
    fetchedAt: z.string().nullish(),
    windows: z.array(z.object({
      id: z.string(),
      remainingPct: z.number().nullish(),
      usedPct: z.number().nullish(),
      resetsAt: z.string().nullish(),
      durationSeconds: z.number().nullish(),
    })).nullish(),
  })),
});
type SdkUsage = z.infer<typeof sdkUsage>;

function timestamp(value: string | null | undefined): number | null {
  const time = value == null ? NaN : Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function reportTime(value: number | null): string | null {
  return value === null ? null : new Date(value).toISOString();
}

const percent = (value: number | null | undefined): number | null => value != null && value >= 0 && value <= 100 ? value : null;

/**
 * Only a remaining percentage decides the state routing reads; a used percentage is shown, never converted. A past reset
 * withdraws the percentage whatever its observation time, so an unknown age never lifts the exclusion a reset imposes.
 */
function classifyWindow(remaining: number | null, observed: number | null, resets: number | null, now: number, available: boolean): UsageStatus {
  if (remaining === null || (observed !== null && observed > now)) return "unknown";
  if (resets !== null && resets <= now) return "reset";
  if (observed === null) return "unknown";
  if (!available || now - observed >= MAX_USAGE_AGE_MS) return "stale";
  return remaining === 0 ? "exhausted" : "fresh";
}

/**
 * Since Paseo 0.20 the provider list is a compatibility projection of the usage reports: a report carries no time of its
 * own and the top-level time is the oldest of all reports. A single report owns that time. With several, it only bounds
 * each report from below: recent enough, every report is recent; otherwise the age of each report is unknown.
 */
function observation(own: number | null, oldest: number | null, reports: number, now: number): { at: number | null; exact: boolean } {
  if (own !== null) return { at: own, exact: true };
  if (oldest === null) return { at: null, exact: false };
  if (reports === 1) return { at: oldest, exact: true };
  return oldest <= now && now - oldest < MAX_USAGE_AGE_MS ? { at: oldest, exact: false } : { at: null, exact: false };
}

function present(snapshot: SdkUsage | undefined, now: number, available: boolean): UsageSnapshot {
  return {
    status: available ? "available" : "unavailable",
    // In Paseo 0.17.4 providerId identifies the source. Preserve duplicates without assigning them to accounts.
    reports: snapshot?.providers.map((report) => {
      const { at: observed, exact } = observation(timestamp(report.fetchedAt), timestamp(snapshot.fetchedAt), snapshot.providers.length, now);
      return {
        sourceId: report.providerId,
        status: report.status,
        fetchedAt: reportTime(observed),
        fetchedAtExact: exact,
        windows: (report.windows ?? []).map((window) => {
          const resets = timestamp(window.resetsAt);
          const remaining = report.status === "available" ? percent(window.remainingPct) : null;
          const used = report.status === "available" ? percent(window.usedPct) : null;
          return {
            id: window.id,
            status: classifyWindow(remaining, observed, resets, now, available),
            remainingPct: remaining,
            usedPct: used,
            resetsAt: reportTime(resets),
            durationSeconds: window.durationSeconds != null && window.durationSeconds > 0 ? window.durationSeconds : null,
          };
        }),
      };
    }) ?? [],
  };
}

/** Cache the public usage projection per plugin instance. A read never initiates a provider refresh. */
export class UsageCache {
  private snapshot: SdkUsage | undefined;
  private available = false;
  private nextReadAt = -Infinity;
  private delay = READ_INTERVAL_MS;
  private pending: Promise<void> | undefined;

  constructor(private readonly now: () => number = Date.now) {}

  async read(fetch: () => Promise<unknown>): Promise<UsageSnapshot> {
    if (!this.pending && this.now() >= this.nextReadAt) {
      this.pending = this.refresh(fetch).finally(() => { this.pending = undefined; });
    }
    await this.pending;
    return present(this.snapshot, this.now(), this.available);
  }

  private async refresh(fetch: () => Promise<unknown>): Promise<void> {
    try {
      this.snapshot = sdkUsage.parse(await fetch());
      this.available = true;
      this.delay = READ_INTERVAL_MS;
      this.nextReadAt = this.now() + READ_INTERVAL_MS;
    } catch {
      this.available = false;
      this.nextReadAt = this.now() + this.delay;
      this.delay = Math.min(this.delay * 2, MAX_BACKOFF_MS);
    }
  }
}
