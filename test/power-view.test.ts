import { describe, expect, it } from "vitest";
import { powerVerdict, suspendRequestKey } from "../client/power-view";
import type { PowerState } from "../shared/power";

const base: PowerState = { preventSleep: false, suspendOnFinish: false, holdRequested: false, holdActive: false, suspendSupported: false, request: null };

describe("powerVerdict", () => {
  it("never reports protection when the state could not be read", () => {
    expect(powerVerdict(undefined)).toBe("unknown");
  });
  it("is active only when the hold is actually held and the option is on", () => {
    expect(powerVerdict({ ...base, preventSleep: true, holdRequested: true, holdActive: true })).toBe("active");
  });
  it("reports a hold that is still held after the option was turned off as releasing", () => {
    expect(powerVerdict({ ...base, holdActive: true })).toBe("releasing");
  });
  it("reports a requested hold that is not active as unverified, not protected", () => {
    expect(powerVerdict({ ...base, preventSleep: true, holdRequested: true })).toBe("unverified");
  });
  it("separates an enabled option without work from a disabled option", () => {
    expect(powerVerdict({ ...base, preventSleep: true })).toBe("idle");
    expect(powerVerdict(base)).toBe("off");
  });
});

describe("suspendRequestKey", () => {
  it("is none without a request and otherwise the request state", () => {
    expect(suspendRequestKey(base)).toBe("none");
    expect(suspendRequestKey({ ...base, request: { state: "expired", requestedAt: 1, deadline: 2, reason: "unsupported" } })).toBe("expired");
  });
});
