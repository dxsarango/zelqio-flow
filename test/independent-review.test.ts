import { describe, expect, it } from "vitest";
import { assessIndependence, countsAsIndependent, preferIndependent, selectReviewer } from "../server/independent-review";

const claude = { provider: "claude", model: "opus" };
const claudeOther = { provider: "claude", model: "sonnet" };
const codex = { provider: "codex", model: "gpt" };
const free = { provider: "opencode", model: "free" };

describe("independent review", () => {
  it("reports how independent a reviewer is", () => {
    expect(assessIndependence(claude, codex)).toBe("cross_provider");
    expect(assessIndependence(claude, claudeOther)).toBe("same_provider");
    expect(assessIndependence(claude, claude)).toBe("same_model");
    expect(countsAsIndependent(claude, codex)).toBe(true);
    expect(countsAsIndependent(claude, claudeOther)).toBe(false);
  });

  it("prefers a cross-provider reviewer even when it ranks after a same-provider one", () => {
    expect(selectReviewer(claude, [claudeOther, codex, free], { requireCrossProvider: false }))
      .toEqual({ status: "selected", target: codex, independence: "cross_provider" });
  });

  it("falls back to the same provider only when the candidate does not need independent verification", () => {
    expect(selectReviewer(claude, [claude, claudeOther], { requireCrossProvider: false }))
      .toEqual({ status: "selected", target: claudeOther, independence: "same_provider" });
    expect(selectReviewer(claude, [claude, claudeOther], { requireCrossProvider: true }))
      .toEqual({ status: "blocked", reason: "no_cross_provider_reviewer" });
  });

  it("never uses the author as its own reviewer and blocks when nothing else is authorized", () => {
    expect(selectReviewer(claude, [claude], { requireCrossProvider: false })).toEqual({ status: "blocked", reason: "no_reviewer" });
    expect(selectReviewer(claude, [], { requireCrossProvider: true })).toEqual({ status: "blocked", reason: "no_reviewer" });
  });

  it("chooses only from the authorized candidates", () => {
    const result = selectReviewer(claude, [free], { requireCrossProvider: true });
    expect(result).toEqual({ status: "selected", target: free, independence: "cross_provider" });
  });

  it("only reorders: another provider first, then the same provider, then the very same model, keeping the given order inside each", () => {
    const candidates = [claude, claudeOther, free, codex];
    expect(preferIndependent([claude], candidates)).toEqual([free, codex, claudeOther, claude]);
    expect(preferIndependent([], candidates)).toEqual(candidates);
    expect(preferIndependent([claude, codex], [claude, codex, free])).toEqual([free, claude, codex]);
    expect(preferIndependent([claude], [claude])).toEqual([claude]);
    expect(preferIndependent([claude], [])).toEqual([]);
  });
});
