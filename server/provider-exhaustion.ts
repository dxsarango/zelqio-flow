import { z } from "zod";
import { VersionedStore } from "./store";

const time = z.number().int().nonnegative();
const record = z.strictObject({ providerId: z.string().min(1).max(200), observedAt: time, resetsAt: time.optional() });
const state = z.strictObject({ records: z.array(record).max(200) });
export type ProviderExhaustionState = z.infer<typeof state>;

/** How long a provider stays excluded when it did not say when its limit ends. */
export const UNKNOWN_RESET_MS = 6 * 3_600_000;
/** An absurd reset hint is capped here. */
export const MAX_EXHAUSTION_MS = 30 * 86_400_000;

/** The record is over: its reset passed, or (with no known reset) the default wait did. */
const expiresAt = (item: ProviderExhaustionState["records"][number]) => item.resetsAt ?? item.observedAt + UNKNOWN_RESET_MS;

/**
 * Providers that returned a usage limit, remembered across runs on this machine so a new run does not start on a
 * provider that is known to be exhausted. It holds only a provider id and two times. Paseo's own quota reports, when it
 * has them, take precedence (see `RunManager`).
 */
export class ProviderExhaustion {
  private readonly store: VersionedStore<ProviderExhaustionState>;

  constructor(directory: string, private readonly clock: () => number = Date.now) {
    this.store = new VersionedStore({ dir: directory, name: "provider-exhaustion", version: 1, schema: state, defaults: () => ({ records: [] }) });
  }

  /** Providers still exhausted now, with the time it was observed. Expired records are dropped from the file. */
  active(): Promise<Record<string, number>> {
    return this.store.update(current => {
      const live = current.records.filter(item => expiresAt(item) > this.clock());
      const result = Object.fromEntries(live.map(item => [item.providerId, item.observedAt]));
      return live.length === current.records.length ? { result } : { result, next: { records: live } };
    });
  }

  /** The same reading without dropping anything from the file, for a caller that must only read. */
  async peek(): Promise<Record<string, number>> {
    const current = await this.store.snapshot();
    return Object.fromEntries(current.records.filter(item => expiresAt(item) > this.clock()).map(item => [item.providerId, item.observedAt]));
  }

  /** Remembers (or refreshes) a limit. `resetsAt` is epoch ms, when the provider said so. */
  remember(providerId: string, resetsAt?: number): Promise<void> {
    const now = this.clock();
    const capped = resetsAt !== undefined && Number.isFinite(resetsAt) && resetsAt > now ? Math.round(Math.min(resetsAt, now + MAX_EXHAUSTION_MS)) : undefined;
    return this.store.update(current => ({
      result: undefined,
      next: {
        records: [
          ...current.records.filter(item => item.providerId !== providerId && expiresAt(item) > now),
          { providerId, observedAt: now, ...(capped !== undefined ? { resetsAt: capped } : {}) },
        ],
      },
    }));
  }

  /** Forgets a provider, for example when Paseo reports fresh quota newer than the record. */
  clear(providerIds: readonly string[]): Promise<void> {
    return this.store.update(current => {
      const records = current.records.filter(item => !providerIds.includes(item.providerId));
      return records.length === current.records.length ? { result: undefined } : { result: undefined, next: { records } };
    });
  }
}
