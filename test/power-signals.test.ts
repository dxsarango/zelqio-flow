import { describe, expect, it } from "vitest";
import { agentsSignal, readAgentsSignal, userProcessesSignal } from "../server/power-signals";

const entry = (status: string, archivedAt?: string) => ({ agent: { status, archivedAt: archivedAt ?? null } });

describe("power signals", () => {
  it("reads other agents as active, idle or unknown, and never idle from an unreadable or partial listing", () => {
    expect(agentsSignal(null)).toBe("unknown");
    expect(agentsSignal({ entries: [entry("running")], pageInfo: { hasMore: false } })).toBe("active");
    expect(agentsSignal({ entries: [entry("initializing")], pageInfo: { hasMore: true } })).toBe("active");
    expect(agentsSignal({ entries: [entry("idle"), entry("closed")], pageInfo: { hasMore: false } })).toBe("idle");
    expect(agentsSignal({ entries: [], pageInfo: { hasMore: false } })).toBe("idle");
    expect(agentsSignal({ entries: [{ agent: { status: "idle", waitingOn: 1 } }], pageInfo: { hasMore: false } })).toBe("active");
    expect(agentsSignal({ entries: [entry("idle")], pageInfo: { hasMore: true } })).toBe("unknown");
    expect(agentsSignal({ entries: [entry("running", "2026-12-05T00:00:00Z")], pageInfo: { hasMore: false } })).toBe("idle");
  });

  it("follows the pages of the listing until it finds activity or has read them all", async () => {
    const pages = (last: string) => async (cursor?: string) => cursor
      ? { entries: [entry(last)], pageInfo: { hasMore: false } }
      : { entries: [entry("idle")], pageInfo: { hasMore: true, nextCursor: "next" } };
    expect(await readAgentsSignal(pages("idle"))).toBe("idle");
    expect(await readAgentsSignal(pages("running"))).toBe("active");
    expect(await readAgentsSignal(async () => ({ entries: [], pageInfo: { hasMore: true } }))).toBe("unknown");
    expect(await readAgentsSignal(async () => { throw new Error("offline"); })).toBe("unknown");
  });

  it("reads the user's processes only from a complete list, by protected name", () => {
    expect(userProcessesSignal(null, ["code"])).toBe("unknown");
    expect(userProcessesSignal([{ name: "Code" }, { name: "node" }], ["code"])).toBe("active");
    expect(userProcessesSignal([{ name: "node" }], ["code"])).toBe("idle");
    expect(userProcessesSignal([], [])).toBe("idle");
  });
});
