import { describe, expect, it } from "vitest";
import { routeNote } from "../server/run-manager";

describe("routeNote", () => {
  it("records strategy, ranked count and exclusion reasons by count", () => {
    const note = routeNote({ ranked: [{}, {}], strategy: "balanced", excluded: [{ reason: "quota_exhausted" }, { reason: "funding_unknown" }, { reason: "quota_exhausted" }] });
    expect(note).toBe("route: strategy=balanced; ranked=2; excluded=funding_unknown:1,quota_exhausted:2");
  });
  it("does not invent a reason when the target was not routed", () => {
    expect(routeNote({ selected: {} })).toBe("route: not recorded");
    expect(routeNote({ selected: {} }, { provider: "x" })).toBe("route: owner-approved target");
  });
  it("stays within the history note limit", () => {
    const excluded = Array.from({ length: 50 }, (_, i) => ({ reason: `reason_${i}` }));
    expect(routeNote({ ranked: [], excluded, strategy: "balanced" })!.length).toBeLessThanOrEqual(300);
  });
});
