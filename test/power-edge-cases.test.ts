import { describe, expect, it } from "vitest";
import { evaluatePowerPolicy } from "../server/power-policy";
import {
  platformPowerAdapter,
  PowerManager,
  windowsPowerShellPath,
  type PowerAdapter,
  type PowerHold,
} from "../server/power-manager";

function createMockAdapter(options: {
  supported?: boolean;
  acquireError?: Error;
  releaseError?: Error;
  acquireDelayMs?: number;
} = {}) {
  const state = {
    acquireCalls: 0,
    releaseCalls: 0,
  };

  const adapter: PowerAdapter = {
    supported: options.supported ?? true,
    async acquire(): Promise<PowerHold> {
      state.acquireCalls++;
      if (options.acquireDelayMs) {
        await new Promise(resolve => setTimeout(resolve, options.acquireDelayMs));
      }
      if (options.acquireError) {
        throw options.acquireError;
      }
      return {
        async release() {
          state.releaseCalls++;
          if (options.releaseError) {
            throw options.releaseError;
          }
        },
      };
    },
  };

  return { adapter, state };
}

const baseSnapshot = {
  project: "zelqio-flow",
  execution: "run-edge-1",
  now: 1000,
  executionState: "working" as const,
  holdActive: false,
  holdEnabled: true,
  temporaryHoldSupported: true,
  suspendSupported: true,
  protectedActivity: {
    projects: "idle" as const,
    agents: "idle" as const,
    userProcesses: "idle" as const,
  },
};

const baseGrant = {
  project: "zelqio-flow",
  execution: "run-edge-1",
  cancelled: false,
  expiresAt: 2000,
};

describe("power edge cases", () => {
  describe("hold released when work ends", () => {
    it("releases the active hold when work transitions from working to finished", async () => {
      const { adapter, state } = createMockAdapter();
      const power = new PowerManager({ adapter, enabled: async () => true });

      expect(await power.sync(true)).toBe("acquired");
      expect(power.holding).toBe(true);
      expect(state.acquireCalls).toBe(1);
      expect(state.releaseCalls).toBe(0);

      // Work ends
      expect(await power.sync(false)).toBe("released");
      expect(power.holding).toBe(false);
      expect(state.releaseCalls).toBe(1);

      // Staying finished afterwards returns none without duplicate release
      expect(await power.sync(false)).toBe("none");
      expect(state.releaseCalls).toBe(1);
    });

    it("evaluates to release_hold when hold is active across finished, blocked, and unknown states", () => {
      for (const executionState of ["finished", "blocked", "unknown"] as const) {
        const decision = evaluatePowerPolicy({
          ...baseSnapshot,
          holdActive: true,
          executionState,
        });
        expect(decision).toEqual({ action: "release_hold" });
      }
    });

    it("releases an active hold if project or execution scope is missing when evaluating policy", () => {
      expect(
        evaluatePowerPolicy({ ...baseSnapshot, holdActive: true, project: "" }),
      ).toEqual({ action: "release_hold" });

      expect(
        evaluatePowerPolicy({ ...baseSnapshot, holdActive: true, execution: "" }),
      ).toEqual({ action: "release_hold" });

      expect(
        evaluatePowerPolicy({ ...baseSnapshot, holdActive: true, now: Number.NaN }),
      ).toEqual({ action: "release_hold" });
    });
  });

  describe("when the option is switched off", () => {
    it("releases an active hold immediately when enabled becomes false during work", async () => {
      const { adapter, state } = createMockAdapter();
      let enabled = true;
      const power = new PowerManager({ adapter, enabled: async () => enabled });

      expect(await power.sync(true)).toBe("acquired");
      expect(power.holding).toBe(true);

      // Option is switched off while work is ongoing
      enabled = false;
      expect(await power.sync(true)).toBe("disabled");
      expect(power.holding).toBe(false);
      expect(state.releaseCalls).toBe(1);

      // Subsequent sync while disabled does not touch adapter
      expect(await power.sync(true)).toBe("disabled");
      expect(state.acquireCalls).toBe(1);
      expect(state.releaseCalls).toBe(1);
    });

    it("releases hold and reports disabled when enabled query rejects while hold is active", async () => {
      const { adapter, state } = createMockAdapter();
      let throwOnEnabled = false;
      const power = new PowerManager({
        adapter,
        enabled: async () => {
          if (throwOnEnabled) throw new Error("settings read failure");
          return true;
        },
      });

      expect(await power.sync(true)).toBe("acquired");
      expect(power.holding).toBe(true);

      // Settings reading fails (treated as disabled)
      throwOnEnabled = true;
      expect(await power.sync(true)).toBe("disabled");
      expect(power.holding).toBe(false);
      expect(state.releaseCalls).toBe(1);
    });

    it("evaluates to release_hold when hold is active but holdEnabled is false", () => {
      const decision = evaluatePowerPolicy({
        ...baseSnapshot,
        holdActive: true,
        holdEnabled: false,
      });
      expect(decision).toEqual({ action: "release_hold" });
    });

    it("evaluates to none when hold is not active and holdEnabled is false", () => {
      const decision = evaluatePowerPolicy({
        ...baseSnapshot,
        holdActive: false,
        holdEnabled: false,
      });
      expect(decision).toEqual({ action: "none" });
    });
  });

  describe("when the hold cannot be verified", () => {
    it("marks power manager as broken when adapter acquire rejects, preventing retry spam", async () => {
      const { adapter, state } = createMockAdapter({
        acquireError: new Error("unverifiable hold: permission denied"),
      });
      const power = new PowerManager({ adapter, enabled: async () => true });

      // First attempt fails and returns unavailable
      expect(await power.sync(true)).toBe("unavailable");
      expect(power.holding).toBe(false);
      expect(state.acquireCalls).toBe(1);

      // Subsequent syncs return none and do not retry acquire
      expect(await power.sync(true)).toBe("none");
      expect(await power.sync(true)).toBe("none");
      expect(state.acquireCalls).toBe(1);

      // Work ending while broken still returns none without error
      expect(await power.sync(false)).toBe("none");
      expect(state.releaseCalls).toBe(0);
    });

    it("releases active hold if adapter support is lost or temporaryHoldSupported becomes false", () => {
      const decision = evaluatePowerPolicy({
        ...baseSnapshot,
        holdActive: true,
        temporaryHoldSupported: false,
      });
      expect(decision).toEqual({ action: "release_hold" });
    });

    it("releases active hold when dynamic adapter support is revoked", async () => {
      let supported = true;
      const state = { acquired: 0, released: 0 };
      const dynamicAdapter: PowerAdapter = {
        get supported() {
          return supported;
        },
        async acquire() {
          state.acquired++;
          return {
            async release() {
              state.released++;
            },
          };
        },
      };

      const power = new PowerManager({ adapter: dynamicAdapter, enabled: async () => true });
      expect(await power.sync(true)).toBe("acquired");
      expect(power.holding).toBe(true);

      // Adapter support cannot be verified / is lost
      supported = false;
      expect(await power.sync(true)).toBe("released");
      expect(power.holding).toBe(false);
      expect(state.released).toBe(1);
    });
  });

  describe("double acquire and double release", () => {
    it("does not acquire a second hold when sync(true) is invoked while already holding", async () => {
      const { adapter, state } = createMockAdapter();
      const power = new PowerManager({ adapter, enabled: async () => true });

      expect(await power.sync(true)).toBe("acquired");
      expect(state.acquireCalls).toBe(1);

      // Consecutive sync calls while working
      expect(await power.sync(true)).toBe("none");
      expect(await power.sync(true)).toBe("none");
      expect(state.acquireCalls).toBe(1);
      expect(power.holding).toBe(true);
    });

    it("evaluates policy to none on progressing execution when hold is already active", () => {
      expect(
        evaluatePowerPolicy({
          ...baseSnapshot,
          holdActive: true,
          executionState: "working",
        }),
      ).toEqual({ action: "none" });

      expect(
        evaluatePowerPolicy({
          ...baseSnapshot,
          holdActive: true,
          executionState: "recoverable",
        }),
      ).toEqual({ action: "none" });
    });

    it("handles multiple calls to release() idempotently without duplicate adapter calls", async () => {
      const { adapter, state } = createMockAdapter();
      const power = new PowerManager({ adapter, enabled: async () => true });

      await power.sync(true);
      expect(power.holding).toBe(true);

      await power.release();
      expect(power.holding).toBe(false);
      expect(state.releaseCalls).toBe(1);

      // Repeated explicit releases
      await power.release();
      await power.release();
      expect(state.releaseCalls).toBe(1);

      // sync(false) after explicit release returns none
      expect(await power.sync(false)).toBe("none");
      expect(state.releaseCalls).toBe(1);
    });

    it("handles sync(false) followed by power.release() without duplicate release", async () => {
      const { adapter, state } = createMockAdapter();
      const power = new PowerManager({ adapter, enabled: async () => true });

      await power.sync(true);
      expect(await power.sync(false)).toBe("released");
      expect(state.releaseCalls).toBe(1);

      await power.release();
      expect(state.releaseCalls).toBe(1);
    });
  });

  describe("adapter failure on acquire and on release", () => {
    it("safely handles synchronous or asynchronous exceptions in adapter.acquire()", async () => {
      const throwingAdapter: PowerAdapter = {
        supported: true,
        acquire() {
          throw new Error("synchronous acquire crash");
        },
      };

      const power = new PowerManager({ adapter: throwingAdapter, enabled: async () => true });
      expect(await power.sync(true)).toBe("unavailable");
      expect(power.holding).toBe(false);

      // Next pass returns none because it is marked broken
      expect(await power.sync(true)).toBe("none");
    });

    it("swallows release failures so power.release() and sync(false) complete cleanly", async () => {
      const { adapter, state } = createMockAdapter({
        releaseError: new Error("kill failed: process not found"),
      });
      const power = new PowerManager({ adapter, enabled: async () => true });

      expect(await power.sync(true)).toBe("acquired");
      expect(power.holding).toBe(true);

      // release failure does not throw
      await expect(power.sync(false)).resolves.toBe("released");
      expect(power.holding).toBe(false);
      expect(state.releaseCalls).toBe(1);

      // Release failure does not mark adapter as broken for future acquisitions
      expect(await power.sync(true)).toBe("acquired");
      expect(power.holding).toBe(true);
      expect(state.acquireCalls).toBe(2);

      await expect(power.release()).resolves.toBeUndefined();
      expect(power.holding).toBe(false);
    });
  });

  describe("platform without support", () => {
    it("reports supported: false and rejects acquire() on unsupported platforms", async () => {
      const platforms = ["freebsd", "openbsd", "sunos", "aix", "android"] as const;

      for (const platform of platforms) {
        const adapter = platformPowerAdapter(platform as unknown as NodeJS.Platform, 99999);
        expect(adapter.supported).toBe(false);
        await expect(adapter.acquire()).rejects.toThrow("unsupported platform");
      }
    });

    it("does not attempt acquire on an unsupported platform and stays inactive", async () => {
      const adapter = platformPowerAdapter("freebsd" as unknown as NodeJS.Platform);
      const power = new PowerManager({ adapter, enabled: async () => true });

      expect(await power.sync(true)).toBe("none");
      expect(power.holding).toBe(false);
      expect(await power.sync(false)).toBe("none");
      await expect(power.release()).resolves.toBeUndefined();
    });

    it("returns disabled when option is off on an unsupported platform", async () => {
      const adapter = platformPowerAdapter("freebsd" as unknown as NodeJS.Platform);
      const power = new PowerManager({ adapter, enabled: async () => false });

      expect(await power.sync(true)).toBe("disabled");
      expect(power.holding).toBe(false);
    });

    it("validates windowsPowerShellPath throws for invalid, relative, or empty system directories", () => {
      expect(() => windowsPowerShellPath("")).toThrow(/system directory/);
      expect(() => windowsPowerShellPath("relative/path")).toThrow(/system directory/);
      expect(() => windowsPowerShellPath(String.raw`.\Windows`)).toThrow(/system directory/);
    });
  });

  describe("suspension is never requested without explicit opt-in", () => {
    it("PowerManager never requests or triggers suspension across any sync calls", async () => {
      const { adapter } = createMockAdapter();
      const power = new PowerManager({ adapter, enabled: async () => true });

      // PowerManager hardcodes suspendSupported: false and never passes authorization
      const resultWorking = await power.sync(true);
      expect(resultWorking).toBe("acquired");

      const resultHoldActive = await power.sync(true);
      expect(resultHoldActive).toBe("none");

      const resultFinished = await power.sync(false);
      expect(resultFinished).toBe("released");

      const resultPostRelease = await power.sync(false);
      expect(resultPostRelease).toBe("none");
    });

    it("evaluatePowerPolicy never returns suspend_candidate without explicit authorization", () => {
      const finishedSnapshot = {
        ...baseSnapshot,
        executionState: "finished" as const,
        holdActive: false,
        suspendSupported: true,
      };

      // No authorization provided
      expect(evaluatePowerPolicy(finishedSnapshot)).toEqual({ action: "none" });
      expect(evaluatePowerPolicy(finishedSnapshot, undefined)).toEqual({ action: "none" });
    });

    it("evaluatePowerPolicy never returns suspend_candidate if suspendSupported is false", () => {
      const finishedSnapshot = {
        ...baseSnapshot,
        executionState: "finished" as const,
        holdActive: false,
        suspendSupported: false,
      };

      expect(evaluatePowerPolicy(finishedSnapshot, baseGrant)).toEqual({ action: "none" });
    });

    it("evaluatePowerPolicy never returns suspend_candidate if authorization project or execution mismatches", () => {
      const finishedSnapshot = {
        ...baseSnapshot,
        executionState: "finished" as const,
        holdActive: false,
        suspendSupported: true,
      };

      expect(
        evaluatePowerPolicy(finishedSnapshot, { ...baseGrant, project: "different-project" }),
      ).toEqual({ action: "none" });

      expect(
        evaluatePowerPolicy(finishedSnapshot, { ...baseGrant, execution: "different-execution" }),
      ).toEqual({ action: "none" });
    });

    it("evaluatePowerPolicy never returns suspend_candidate if authorization is cancelled or expired", () => {
      const finishedSnapshot = {
        ...baseSnapshot,
        executionState: "finished" as const,
        holdActive: false,
        suspendSupported: true,
      };

      // Cancelled
      expect(
        evaluatePowerPolicy(finishedSnapshot, { ...baseGrant, cancelled: true }),
      ).toEqual({ action: "none" });

      // Expired: now == expiresAt
      expect(
        evaluatePowerPolicy(finishedSnapshot, { ...baseGrant, expiresAt: finishedSnapshot.now }),
      ).toEqual({ action: "none" });

      // Expired: now > expiresAt
      expect(
        evaluatePowerPolicy(finishedSnapshot, { ...baseGrant, expiresAt: finishedSnapshot.now - 1 }),
      ).toEqual({ action: "none" });

      // Non-finite expiresAt
      expect(
        evaluatePowerPolicy(finishedSnapshot, { ...baseGrant, expiresAt: Number.NaN }),
      ).toEqual({ action: "none" });

      expect(
        evaluatePowerPolicy(finishedSnapshot, { ...baseGrant, expiresAt: Number.POSITIVE_INFINITY }),
      ).toEqual({ action: "none" });
    });

    it("evaluatePowerPolicy never returns suspend_candidate if snapshot scope or timestamp is non-finite", () => {
      const finishedSnapshot = {
        ...baseSnapshot,
        executionState: "finished" as const,
        holdActive: false,
        suspendSupported: true,
      };

      expect(
        evaluatePowerPolicy({ ...finishedSnapshot, now: Number.NaN }, baseGrant),
      ).toEqual({ action: "none" });

      expect(
        evaluatePowerPolicy({ ...finishedSnapshot, now: Number.POSITIVE_INFINITY }, baseGrant),
      ).toEqual({ action: "none" });

      expect(
        evaluatePowerPolicy({ ...finishedSnapshot, project: "" }, baseGrant),
      ).toEqual({ action: "none" });

      expect(
        evaluatePowerPolicy({ ...finishedSnapshot, execution: "" }, baseGrant),
      ).toEqual({ action: "none" });
    });

    it("evaluatePowerPolicy never returns suspend_candidate if execution is not finished or hold is still active", () => {
      // Non-finished states
      for (const executionState of ["working", "recoverable", "blocked", "unknown"] as const) {
        expect(
          evaluatePowerPolicy(
            { ...baseSnapshot, executionState, holdActive: false, suspendSupported: true },
            baseGrant,
          ).action,
        ).not.toBe("suspend_candidate");
      }

      // Hold still active on finished execution
      expect(
        evaluatePowerPolicy(
          { ...baseSnapshot, executionState: "finished", holdActive: true, suspendSupported: true },
          baseGrant,
        ),
      ).toEqual({ action: "release_hold" });
    });

    it("evaluatePowerPolicy never returns suspend_candidate if any protected activity is not confirmed idle", () => {
      const finishedSnapshot = {
        ...baseSnapshot,
        executionState: "finished" as const,
        holdActive: false,
        suspendSupported: true,
      };

      const nonIdleStates = ["active", "unknown"] as const;

      for (const activity of nonIdleStates) {
        expect(
          evaluatePowerPolicy(
            { ...finishedSnapshot, protectedActivity: { ...finishedSnapshot.protectedActivity, projects: activity } },
            baseGrant,
          ),
        ).toEqual({ action: "none" });

        expect(
          evaluatePowerPolicy(
            { ...finishedSnapshot, protectedActivity: { ...finishedSnapshot.protectedActivity, agents: activity } },
            baseGrant,
          ),
        ).toEqual({ action: "none" });

        expect(
          evaluatePowerPolicy(
            { ...finishedSnapshot, protectedActivity: { ...finishedSnapshot.protectedActivity, userProcesses: activity } },
            baseGrant,
          ),
        ).toEqual({ action: "none" });
      }
    });

    it("returns suspend_candidate only when explicit authorization and all idle checks match", () => {
      const finishedSnapshot = {
        ...baseSnapshot,
        executionState: "finished" as const,
        holdActive: false,
        suspendSupported: true,
        protectedActivity: {
          projects: "idle" as const,
          agents: "idle" as const,
          userProcesses: "idle" as const,
        },
      };

      expect(evaluatePowerPolicy(finishedSnapshot, baseGrant)).toEqual({
        action: "suspend_candidate",
      });
    });
  });
});
