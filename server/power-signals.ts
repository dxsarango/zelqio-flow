export type Signal = "active" | "idle" | "unknown";

/** The part of an agent listing the power policy reads. Structural, so the real SDK result fits it. */
export interface AgentListing {
  entries: ReadonlyArray<{ agent: { status: string; archivedAt?: string | null; waitingOn?: number } }>;
  pageInfo: { hasMore: boolean; nextCursor?: string | null };
}

/**
 * Whether any native agent, from any source, is still working. A running, starting or waiting agent is "active"; a listing that is
 * incomplete or unreadable cannot show that nothing runs, so it is "unknown" and never allows a suspension.
 */
export function agentsSignal(listing: AgentListing | null): Signal {
  if (!listing) return "unknown";
  if (listing.entries.some(({ agent }) => !agent.archivedAt && (agent.status === "running" || agent.status === "initializing" || Boolean(agent.waitingOn)))) return "active";
  return listing.pageInfo.hasMore ? "unknown" : "idle";
}

/** Reads page after page until activity is found or the listing is complete. */
export async function readAgentsSignal(read: (cursor?: string) => Promise<AgentListing>): Promise<Signal> {
  let cursor: string | undefined;
  for (;;) {
    const listing = await read(cursor).catch(() => null);
    const signal = agentsSignal(listing);
    const next = listing?.pageInfo.nextCursor;
    if (signal !== "unknown" || !next || next === cursor) return signal;
    cursor = next;
  }
}

/** One process of the user's session as reported by an adapter: only a name and whether it belongs to a protected set. */
export interface UserProcess { name: string }

/**
 * The user's own work (editors, builds, games) cannot be judged from outside, so the signal is "idle" only when a platform
 * adapter read the whole process list and none of the protected names is in it. Any failure is "unknown".
 */
export function userProcessesSignal(processes: readonly UserProcess[] | null, protectedNames: readonly string[]): Signal {
  if (!processes) return "unknown";
  const names = new Set(protectedNames.map(name => name.toLowerCase()));
  return processes.some(process => names.has(process.name.toLowerCase())) ? "active" : "idle";
}
