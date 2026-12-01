import { isProbeUrl } from "../shared/settings";

export type Availability = "available" | "unavailable";
/**
 * What the answer says, beyond reachable or not: "ready" (a success answer), "answering" (the server answers with another
 * status), "auth_rejected" (401 or 403: the server is up and the probe, which sends no credentials, was refused), "not_ready"
 * (a server error such as a model still loading) and "no_answer" (refused, reset or timed out).
 */
export type AvailabilityDetail = "ready" | "answering" | "auth_rejected" | "not_ready" | "no_answer";

export interface AvailabilityEntry {
  provider: string;
  model: string;
  availability: Availability;
  detail: AvailabilityDetail;
  /** When the answer was observed, in epoch milliseconds. */
  checkedAt: number;
  /** Since when the model has had this availability. */
  since: number;
}

export interface AvailabilityEvent {
  provider: string;
  model: string;
  from: Availability | "unknown";
  to: Availability;
  at: number;
}

export interface ModelAvailabilityOptions {
  fetch?: typeof fetch;
  now?: () => number;
  timeoutMs?: number;
  ttlMs?: number;
  maxInFlight?: number;
}

interface Observed {
  state: Availability;
  detail: AvailabilityDetail;
  at: number;
}

const MAX_EVENTS = 20;

/** The redirect rejection of `redirect: "error"` still means the server answered. */
const isRedirect = (error: unknown): boolean => {
  for (let current: unknown = error, depth = 0; current instanceof Error && depth < 4; current = current.cause, depth++) {
    if (/redirect/i.test(current.message)) return true;
  }
  return false;
};

/**
 * Tells whether the server of a local model answers, with one bounded GET to a loopback URL: no headers beyond the defaults,
 * no body read, redirects never followed, never a POST or an inference. Any HTTP response counts as an answer; a refused or
 * reset connection and a timeout do not. It never throws, never starts or stops anything and keeps its state in memory only.
 */
export class ModelAvailability {
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly timeoutMs: number;
  private readonly ttlMs: number;
  private readonly maxInFlight: number;
  private readonly cache = new Map<string, Observed>();
  private readonly inflight = new Map<string, Promise<Observed>>();
  private readonly queue: Array<() => void> = [];
  private running = 0;
  private readonly known = new Map<string, AvailabilityEntry>();
  private readonly ring: AvailabilityEvent[] = [];

  constructor(options: ModelAvailabilityOptions = {}) {
    this.fetchImpl = options.fetch ?? fetch;
    this.now = options.now ?? Date.now;
    this.timeoutMs = options.timeoutMs ?? 2_000;
    this.ttlMs = options.ttlMs ?? 15_000;
    this.maxInFlight = options.maxInFlight ?? 4;
  }

  async probe(url: string): Promise<Availability> {
    return (await this.lookup(url)).state;
  }

  /** Probes (honoring the cache) and records the model's state, noting a transition when it changed. */
  async check(provider: string, model: string, url: string): Promise<AvailabilityEntry> {
    const { state, detail, at } = await this.lookup(url);
    const key = `${provider}\u0000${model}`;
    const previous = this.known.get(key);
    if (previous?.availability !== state) {
      this.ring.push({ provider, model, from: previous?.availability ?? "unknown", to: state, at });
      if (this.ring.length > MAX_EVENTS) this.ring.shift();
    }
    const entry: AvailabilityEntry = { provider, model, availability: state, detail, checkedAt: at, since: previous?.availability === state ? previous.since : at };
    this.known.set(key, entry);
    return entry;
  }

  /** The last transitions, oldest first. */
  events(): AvailabilityEvent[] {
    return this.ring.map(event => ({ ...event }));
  }

  private lookup(url: string): Promise<Observed> {
    const cached = this.cache.get(url);
    if (cached && this.now() - cached.at < this.ttlMs) return Promise.resolve(cached);
    const shared = this.inflight.get(url);
    if (shared) return shared;
    const started = this.observe(url).then(result => {
      this.cache.set(url, result);
      return result;
    }).finally(() => this.inflight.delete(url));
    this.inflight.set(url, started);
    return started;
  }

  private async observe(url: string): Promise<Observed> {
    let observed: { state: Availability; detail: AvailabilityDetail } = { state: "unavailable", detail: "no_answer" };
    if (isProbeUrl(url)) {
      await this.acquire();
      try {
        observed = await this.request(url);
      } catch {
        // Never throws: any failure to answer is "unavailable".
      } finally {
        this.release();
      }
    }
    return { ...observed, at: this.now() };
  }

  private async request(url: string): Promise<{ state: Availability; detail: AvailabilityDetail }> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("timeout"));
      }, this.timeoutMs);
    });
    try {
      const response = await Promise.race([this.fetchImpl(url, { method: "GET", redirect: "error", signal: controller.signal }), timeout]);
      await response.body?.cancel().catch(() => undefined);
      // A server error means the server is up but cannot serve yet (for example a model that is still loading).
      if (response.status >= 500) return { state: "unavailable", detail: "not_ready" };
      // 401 and 403: the server is up; the probe sends no credentials on purpose, so this says nothing about the agent's own key.
      if (response.status === 401 || response.status === 403) return { state: "available", detail: "auth_rejected" };
      return { state: "available", detail: response.ok ? "ready" : "answering" };
    } catch (error) {
      return isRedirect(error) ? { state: "available", detail: "answering" } : { state: "unavailable", detail: "no_answer" };
    } finally {
      clearTimeout(timer);
    }
  }

  private async acquire(): Promise<void> {
    if (this.running < this.maxInFlight) {
      this.running++;
      return;
    }
    await new Promise<void>(resolve => this.queue.push(resolve)); // The slot is handed over by release().
  }

  private release(): void {
    const next = this.queue.shift();
    if (next) next();
    else this.running--;
  }
}
