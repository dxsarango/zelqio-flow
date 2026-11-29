import { afterEach, describe, expect, it, vi } from "vitest";
import { dateFormatter, groupRunsUnderParents, ownerDecisionInput } from "../client/format";

describe("date formatting on engines with partial Intl support", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("formats with the full options when the engine supports them", () => {
    expect(dateFormatter("en", "short").format(new Date("2026-11-28T10:30:00Z"))).toMatch(/2026|26/);
  });

  it("falls back to explicit fields when dateStyle is not supported, and to ISO text when nothing works", () => {
    const calls: unknown[] = [];
    class Limited {
      constructor(_locale: unknown, options: Record<string, unknown>) {
        calls.push(options);
        if ("dateStyle" in options) throw new RangeError("dateStyle is not supported");
      }
      format() { return "fallback"; }
    }
    vi.stubGlobal("Intl", { DateTimeFormat: Limited });
    expect(dateFormatter("es", "medium").format(new Date(0))).toBe("fallback");
    expect(calls).toHaveLength(2);

    class Broken { constructor() { throw new RangeError("no Intl"); } }
    vi.stubGlobal("Intl", { DateTimeFormat: Broken });
    expect(dateFormatter("es", "short").format(new Date("2026-11-28T10:30:00Z"))).toBe("2026-11-28 10:30");
  });
});

describe("grouping delegated runs under their coordinator", () => {
  const run = (id: string, parentRunId: string | null = null) => ({ id, parentRunId });
  const order = (runs: ReturnType<typeof run>[]) => groupRunsUnderParents(runs).map(({ run: r, depth }) => `${depth}:${r.id}`);

  it("keeps the order when no run has a parent", () => {
    expect(order([run("c"), run("a"), run("b")])).toEqual(["0:c", "0:a", "0:b"]);
  });

  it("places children directly under their parent, keeping sibling order", () => {
    expect(order([run("k2", "p"), run("x"), run("p"), run("k1", "p")])).toEqual(["0:x", "0:p", "1:k2", "1:k1"]);
  });

  it("shows children whose parent is absent from the list", () => {
    expect(order([run("a"), run("orphan", "gone")])).toEqual(["0:a", "0:orphan"]);
  });

  it("indents nested levels and never drops or repeats a run, even with a cycle", () => {
    expect(order([run("g", "c"), run("c", "p"), run("p")])).toEqual(["0:p", "1:c", "2:g"]);
    expect(order([run("a", "b"), run("b", "a")]).sort()).toEqual(["0:a", "1:b"].sort());
  });
});

describe("ownerDecisionInput", () => {
  const sha = "a".repeat(40);
  const waiting = { id: "run-1", delivery: { state: "review", reason: "human_approval_required", sha, approval: { id: "ap-1", policyRevision: "rev-1" } } };
  it("builds the RPC input from the run's delivery", () => {
    expect(ownerDecisionInput(waiting, "rejected")).toEqual({ runId: "run-1", outcome: "rejected", candidateSha: sha, policyRevision: "rev-1", approvalId: "ap-1" });
  });
  it("offers nothing for other states or incomplete deliveries", () => {
    expect(ownerDecisionInput({ id: "r" }, "approved")).toBeNull();
    expect(ownerDecisionInput({ id: "r", delivery: { ...waiting.delivery, state: "checks" } }, "approved")).toBeNull();
    expect(ownerDecisionInput({ id: "r", delivery: { ...waiting.delivery, reason: "review_deferred" } }, "approved")).toBeNull();
    expect(ownerDecisionInput({ id: "r", delivery: { state: "review", reason: "human_approval_required", sha } }, "approved")).toBeNull();
    expect(ownerDecisionInput({ id: "r", delivery: { ...waiting.delivery, sha: undefined } }, "approved")).toBeNull();
  });
});
