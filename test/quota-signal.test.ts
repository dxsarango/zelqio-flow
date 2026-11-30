import { describe, expect, it } from "vitest";
import { classifyFailure } from "../server/quota-signal";

const NOW = Date.parse("2026-11-30T12:00:00Z");
const DAY = 86_400_000;

describe("reset hints in a limit message", () => {
  it("reads a duration written with hours, minutes and seconds together", () => {
    const signal = classifyFailure("Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 159h47m13s.", NOW);
    expect(signal).toEqual({ kind: "quota", resetsAt: NOW + (159 * 3600 + 47 * 60 + 13) * 1000 });
  });

  it("reads days and spaced words, and caps an absurd value at 30 days", () => {
    expect(classifyFailure("Usage limit reached. Resets in 2 days 3 hours", NOW).resetsAt).toBe(NOW + 2 * DAY + 3 * 3_600_000);
    expect(classifyFailure("Usage limit reached. Resets in 900h", NOW).resetsAt).toBe(NOW + 30 * DAY);
  });
});
