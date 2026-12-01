import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server";
import {
  runsActivity,
  stubSuspendAdapter,
  SUSPEND_CANCEL_WINDOW_MS,
  SUSPEND_GRACE_MS,
  SuspendPlanner,
  type SuspendAdapter,
  type SuspendObservation,
} from "../server/power-suspend";
import { VersionedStore } from "../server/store";
import { powerCancelSuspendRpc, powerStateRpc } from "../shared/power";
import { runRecord, runsListRpc, runsState, type RunRecord } from "../shared/runs";
import { zelqioSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

const QUIET: SuspendObservation = { optionEnabled: true, runs: "idle", holdActive: false, agents: "idle", userProcesses: "idle" };
const BUSY: SuspendObservation = { ...QUIET, runs: "active" };

function setup(options: { supported?: boolean; suspendError?: Error } = {}) {
  const state = { now: 1_000_000, obs: { ...QUIET } as SuspendObservation, calls: 0, failObserve: false };
  const adapter: SuspendAdapter = {
    supported: options.supported ?? true,
    suspend: async () => {
      state.calls++;
      if (options.suspendError) throw options.suspendError;
    },
  };
  const planner = new SuspendPlanner({
    adapter, clock: () => state.now,
    observe: async () => {
      if (state.failObserve) throw new Error("unreadable");
      return state.obs;
    },
  });
  /** Work is seen, then it finishes: the moment a request may be planned. */
  const finish = async () => {
    state.obs = { ...BUSY };
    await planner.sync();
    state.obs = { ...QUIET };
    await planner.sync();
  };
  const toDeadline = () => { state.now += SUSPEND_CANCEL_WINDOW_MS; };
  return { state, planner, finish, toDeadline };
}

describe("SuspendPlanner", () => {
  it("never plans with the option off", async () => {
    const { state, planner, toDeadline } = setup();
    state.obs = { ...BUSY, optionEnabled: false };
    await planner.sync();
    state.obs = { ...QUIET, optionEnabled: false };
    await planner.sync();
    toDeadline();
    await planner.sync();
    expect(planner.current).toBeNull();
    expect(state.calls).toBe(0);
    expect(planner.current).toBeNull();
  });

  it("plans a pending request with the cancel window once work finished, and not before any work was seen", async () => {
    const { state, planner, finish } = setup();
    await planner.sync();
    expect(planner.current).toBeNull();
    await finish();
    expect(planner.current).toEqual({ state: "pending", requestedAt: 1_000_000, deadline: 1_000_000 + SUSPEND_CANCEL_WINDOW_MS });
    expect(SUSPEND_CANCEL_WINDOW_MS).toBe(120_000);
    expect(state.calls).toBe(0);
  });

  it("does not suspend before the window ends", async () => {
    const { state, planner, finish } = setup();
    await finish();
    state.now += SUSPEND_CANCEL_WINDOW_MS - 1;
    await planner.sync();
    expect(planner.current?.state).toBe("pending");
    expect(state.calls).toBe(0);
  });

  it("the user can cancel, and a cancelled request is not planned again without new work", async () => {
    const { state, planner, finish, toDeadline } = setup();
    expect(planner.cancel()).toBe(false);
    await finish();
    expect(planner.cancel()).toBe(true);
    expect(planner.current).toMatchObject({ state: "cancelled", reason: "user" });
    expect(planner.cancel()).toBe(false);
    toDeadline();
    await planner.sync();
    await planner.sync();
    expect(planner.current).toMatchObject({ state: "cancelled", reason: "user" });
    expect(state.calls).toBe(0);
    await finish();
    expect(planner.current?.state).toBe("pending");
  });

  it("new activity during the window cancels it, in any project, agent or user process", async () => {
    for (const change of [{ runs: "active" }, { agents: "active" }, { userProcesses: "active" }] as const) {
      const { state, planner, finish, toDeadline } = setup();
      await finish();
      state.obs = { ...QUIET, ...change };
      await planner.sync();
      expect(planner.current, JSON.stringify(change)).toMatchObject({ state: "cancelled", reason: "activity" });
      state.obs = { ...QUIET };
      toDeadline();
      await planner.sync();
      expect(state.calls).toBe(0);
    }
  });

  it("an unknown signal or an unreadable source cancels it as unverifiable", async () => {
    for (const change of [{ runs: "unknown" }, { agents: "unknown" }, { userProcesses: "unknown" }] as const) {
      const { state, planner, finish } = setup();
      await finish();
      state.obs = { ...QUIET, ...change };
      await planner.sync();
      expect(planner.current, JSON.stringify(change)).toMatchObject({ state: "cancelled", reason: "unverifiable" });
      expect(state.calls).toBe(0);
    }
    const { state, planner, finish, toDeadline } = setup();
    await finish();
    state.failObserve = true;
    toDeadline();
    await planner.sync();
    expect(planner.current).toMatchObject({ state: "cancelled", reason: "unverifiable" });
    expect(state.calls).toBe(0);
  });

  it("does not plan while a signal is unknown, and cancels when the option is turned off or a hold appears", async () => {
    const unknown = setup();
    unknown.state.obs = { ...BUSY };
    await unknown.planner.sync();
    unknown.state.obs = { ...QUIET, userProcesses: "unknown" };
    await unknown.planner.sync();
    expect(unknown.planner.current).toBeNull();

    const off = setup();
    await off.finish();
    off.state.obs = { ...QUIET, optionEnabled: false };
    await off.planner.sync();
    expect(off.planner.current).toMatchObject({ state: "cancelled", reason: "option_off" });

    const hold = setup();
    await hold.finish();
    hold.state.obs = { ...QUIET, holdActive: true };
    await hold.planner.sync();
    expect(hold.planner.current).toMatchObject({ state: "cancelled", reason: "hold_active" });
  });

  it("at the end of the window it re-verifies and calls the adapter exactly once", async () => {
    const { state, planner, finish, toDeadline } = setup();
    await finish();
    toDeadline();
    await Promise.all([planner.sync(), planner.sync(), planner.sync()]);
    expect(state.calls).toBe(1);
    expect(planner.current).toMatchObject({ state: "done" });
    state.now += 10 * SUSPEND_CANCEL_WINDOW_MS;
    await planner.sync();
    await planner.sync();
    expect(state.calls).toBe(1);
    expect(planner.current?.state).toBe("done");
  });

  it("re-verification at the deadline wins over a quiet window", async () => {
    const { state, planner, finish, toDeadline } = setup();
    await finish();
    toDeadline();
    state.obs = { ...QUIET, agents: "unknown" };
    await planner.sync();
    expect(state.calls).toBe(0);
    expect(planner.current).toMatchObject({ state: "cancelled", reason: "unverifiable" });
  });

  it("a request first looked at long after its deadline expires without suspending", async () => {
    const { state, planner, finish } = setup();
    await finish();
    state.now += SUSPEND_CANCEL_WINDOW_MS + SUSPEND_GRACE_MS;
    await planner.sync();
    expect(planner.current?.state).toBe("expired");
    expect(state.calls).toBe(0);
  });

  it("a failing adapter is called once and its request is not retried", async () => {
    const { state, planner, finish, toDeadline } = setup({ suspendError: new Error("boom") });
    await finish();
    toDeadline();
    await planner.sync();
    await planner.sync();
    expect(state.calls).toBe(1);
    expect(planner.current).toMatchObject({ state: "cancelled", reason: "failed" });
  });

  it("a restart drops the request: a new planner has nothing pending and plans nothing on its own", async () => {
    const first = setup();
    await first.finish();
    expect(first.planner.current?.state).toBe("pending");
    const restarted = new SuspendPlanner({ adapter: { supported: true, suspend: async () => { first.state.calls++; } }, observe: async () => first.state.obs, clock: () => first.state.now });
    expect(restarted.current).toBeNull();
    first.toDeadline();
    await restarted.sync();
    expect(restarted.current).toBeNull();
    expect(first.state.calls).toBe(0);
  });

  it("two projects finishing at different times do not suspend while one is still working", async () => {
    const { state, planner, toDeadline } = setup();
    const observe = (projects: Record<string, string[]>) => runsActivity(Object.values(projects).flat());
    state.obs = { ...QUIET, runs: observe({ a: ["running"], b: ["running"] }) };
    await planner.sync();
    state.obs = { ...QUIET, runs: observe({ a: ["delivered"], b: ["running"] }) };
    await planner.sync();
    expect(planner.current).toBeNull();
    toDeadline();
    await planner.sync();
    expect(state.calls).toBe(0);
    state.obs = { ...QUIET, runs: observe({ a: ["delivered"], b: ["delivered"] }) };
    await planner.sync();
    expect(planner.current?.state).toBe("pending");
    expect(state.calls).toBe(0);
    // The second project starts again during the window.
    state.obs = { ...QUIET, runs: observe({ a: ["queued"], b: ["delivered"] }) };
    await planner.sync();
    expect(planner.current).toMatchObject({ state: "cancelled", reason: "activity" });
    toDeadline();
    await planner.sync();
    expect(state.calls).toBe(0);
  });

  it("counts queued, running and waiting runs as activity", () => {
    expect(runsActivity([])).toBe("idle");
    expect(runsActivity(["delivered", "failed", "cancelled"])).toBe("idle");
    for (const status of ["queued", "running", "waiting_quota"]) expect(runsActivity(["delivered", status])).toBe("active");
  });

  it("never plans with an unsupported adapter, and the stub cannot suspend", async () => {
    const { state, planner, finish, toDeadline } = setup({ supported: false });
    await finish();
    toDeadline();
    await planner.sync();
    expect(planner.current).toBeNull();
    expect(state.calls).toBe(0);
    const stub = stubSuspendAdapter();
    expect(stub.supported).toBe(false);
    await expect(stub.suspend()).rejects.toThrow("not implemented");
  });
});

const NOW = 1_800_000_000_000;
const run = (id: string, status: RunRecord["status"]) => runRecord.parse({
  id, prompt: "p", role: "developer", capability: "implement", complexity: null, cwd: "/work/repo", status,
  current: null, attempts: 1, suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: 42,
  attention: false, result: null, error: null, history: [], createdAt: NOW - 5000, updatedAt: NOW - 1000,
});

describe("power.state and power.cancelSuspend", () => {
  let directory: string;
  let cleanup: (() => void) | undefined;
  let previous: string | undefined;

  const start = (power: Record<string, boolean> = {}) => {
    const values = zelqioSettings.parse({ power: { preventSleep: false, ...power } });
    const paseo = { workspaces: { list: async () => ({ entries: [] }) } } as never;
    const mock = createMockServer({ paseo }, id => (id === "general" ? { status: "ready", revision: "1", values } : { status: "invalid", revision: "0", error: "mock" }));
    cleanup = contribute(mock.server) as () => void;
    return mock;
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-power-"));
    previous = process.env.ZELQIO_FLOW_HOME;
    process.env.ZELQIO_FLOW_HOME = directory;
  });
  afterEach(async () => {
    cleanup?.();
    cleanup = undefined;
    if (previous === undefined) delete process.env.ZELQIO_FLOW_HOME;
    else process.env.ZELQIO_FLOW_HOME = previous;
    await rm(directory, { recursive: true, force: true });
  });

  it("old stored settings parse and the option defaults to off", () => {
    expect(zelqioSettings.parse({ power: { preventSleep: true } }).power.suspendOnFinish).toBeUndefined();
    expect(zelqioSettings.parse({}).power).toEqual({ preventSleep: false, suspendOnFinish: false });
    expect(zelqioSettings.safeParse({ power: { suspendOnFinish: "yes" } }).success).toBe(false);
  });

  it("reports the option and no support, with strict inputs", async () => {
    const mock = start({ suspendOnFinish: true });
    expect(powerStateRpc.input.safeParse({ x: 1 }).success).toBe(false);
    expect(await mock.call(powerStateRpc, {})).toEqual({
      ok: true,
      data: { preventSleep: false, suspendOnFinish: true, holdRequested: false, holdActive: false, suspendSupported: false, request: null },
    });
  });

  it("with the stub adapter nothing is planned even with the option on and finished work", async () => {
    const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
    await store.save({ runs: [run("a", "running")] });
    const mock = start({ suspendOnFinish: true, preventSleep: true });
    expect(await mock.call(powerStateRpc, {})).toMatchObject({ ok: true, data: { holdRequested: true, suspendSupported: false, request: null } });
    await mock.call(runsListRpc, {});
    await store.save({ runs: [run("a", "delivered")] });
    const result = await mock.call(powerStateRpc, {});
    expect(result).toMatchObject({ ok: true, data: { holdRequested: false, request: null } });
  });

  it("cancelling with nothing pending is not an error", async () => {
    const mock = start();
    expect(await mock.call(powerCancelSuspendRpc, {})).toMatchObject({ ok: true, data: { cancelled: false, state: { request: null, suspendSupported: false } } });
  });
});
