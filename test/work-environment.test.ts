import { describe, expect, it } from "vitest";
import { validateWorkEnvironment, type CheckoutObservation } from "../server/work-environment";

const base = "11d5381";
const ready: CheckoutObservation = {
  path: "w", isGitCheckout: true, entryCount: 12, head: base, baseReachable: true, registered: true, dirtyEntries: 0, claimedByOther: false,
};

describe("work environment validation", () => {
  it("accepts a registered, populated, clean checkout at the expected base", () => {
    expect(validateWorkEnvironment(ready, base)).toEqual({ status: "ready", recoverable: 0 });
  });

  it("blocks the empty non-Git directory a provider switch left behind", () => {
    expect(validateWorkEnvironment({ ...ready, isGitCheckout: false, entryCount: 0, head: null, registered: false, baseReachable: false }, base))
      .toEqual({ status: "blocked", problems: ["not_a_git_checkout"] });
  });

  it("reports every problem of a Git checkout", () => {
    expect(validateWorkEnvironment({ ...ready, entryCount: 0, registered: false, baseReachable: false, dirtyEntries: 2, claimedByOther: true }, base))
      .toEqual({ status: "blocked", problems: ["empty_checkout", "unregistered_worktree", "wrong_base", "dirty", "claimed_by_other"] });
  });

  it("requires a known head and a usable base only when one is expected", () => {
    expect(validateWorkEnvironment({ ...ready, head: null }, base)).toEqual({ status: "blocked", problems: ["wrong_base"] });
    expect(validateWorkEnvironment(ready, " ")).toEqual({ status: "blocked", problems: ["wrong_base"] });
    expect(validateWorkEnvironment({ ...ready, baseReachable: false }, null)).toEqual({ status: "ready", recoverable: 0 });
  });

  it("keeps the task's own uncommitted changes recoverable instead of blocking", () => {
    const own = { ...ready, dirtyEntries: 3 };
    expect(validateWorkEnvironment(own, base, true)).toEqual({ status: "ready", recoverable: 3 });
    expect(validateWorkEnvironment(own, base)).toEqual({ status: "blocked", problems: ["dirty"] });
    expect(validateWorkEnvironment({ ...own, claimedByOther: true }, base, true)).toEqual({ status: "blocked", problems: ["claimed_by_other"] });
  });
});
