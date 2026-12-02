import { describe, expect, it } from "vitest";
import { limitFromReply } from "../server/quota-signal";

const NOW = Date.parse("2026-11-30T12:00:00Z");

describe("limitFromReply", () => {
  it("reads a short notice with limit wording as an inferred quota", () => {
    const signal = limitFromReply("Individual quota reached. Resets in 2h", NOW);
    expect(signal).toEqual({ kind: "quota", resetsAt: NOW + 2 * 3_600_000, heuristic: true });
  });

  it("returns null for an ordinary answer", () => {
    expect(limitFromReply("Sure, here is the summary you asked for.", NOW)).toBeNull();
  });

  it("returns null for an empty reply", () => {
    expect(limitFromReply("", NOW)).toBeNull();
    expect(limitFromReply("   ", NOW)).toBeNull();
  });

  it("returns null for a null reply", () => {
    expect(limitFromReply(null, NOW)).toBeNull();
    expect(limitFromReply(undefined, NOW)).toBeNull();
  });

  it("returns null for a reply over 400 characters", () => {
    const long = "Here is a very long answer that keeps going on and on about the details of the request and the reasoning behind each part of it.".repeat(5);
    expect(long.length).toBeGreaterThan(400);
    expect(limitFromReply(long, NOW)).toBeNull();
  });

  it("returns null for a long reply that does contain limit wording, so only its length rules it out", () => {
    const long = "Quota reached. " + "x".repeat(400);
    expect(limitFromReply("Quota reached.", NOW)).not.toBeNull();
    expect(limitFromReply(long, NOW)).toBeNull();
  });

  it("returns null for a reply containing a code fence", () => {
    expect(limitFromReply("```javascript\nconst x = 1;\n```\nQuota reached, but here is the code.", NOW)).toBeNull();
  });

  it("returns null for a reply containing an authentication notice", () => {
    expect(limitFromReply("Authentication failed. Please check your credentials and try again.", NOW)).toBeNull();
  });
});
