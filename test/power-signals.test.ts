import { describe, expect, it } from "vitest";
import { agentsSignal, userProcessesSignal } from "../server/power-signals";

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

  it("reads the user's processes only from a complete list, by protected name", () => {
    expect(userProcessesSignal(null, ["code"])).toBe("unknown");
    expect(userProcessesSignal([{ name: "Code" }, { name: "node" }], ["code"])).toBe("active");
    expect(userProcessesSignal([{ name: "node" }], ["code"])).toBe("idle");
    expect(userProcessesSignal([], [])).toBe("idle");
  });
});
