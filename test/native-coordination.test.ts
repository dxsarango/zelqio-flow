import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderCatalogData } from "../shared/providers";
import { runsState, type RunRecord } from "../shared/runs";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";
import { AttemptJournal } from "../server/attempt-journal";
import { coordinationToolsAvailable, daemonToolsView, type DaemonToolsView } from "../server/coordination-tools";
import { planRetention } from "../server/retention";
import { coordinationChildren, RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput } from "../server/run-manager";
import { VersionedStore } from "../server/store";

const START = Date.parse("2026-12-05T12:00:00Z");
const provider = (id: string) => ({
  id, label: id, status: "ready" as const, enabled: true, source: "builtin" as const, modes: [],
  models: [{ id: `${id}-model`, label: id, isDefault: true, selectable: true, thinkingOptions: [] }],
});
type Fake = AgentSnapshot & { sent: string[]; turnReplies: Map<string, string>; turnRequests: Map<string, string>; knownTurns: Set<string> };

class FakePaseo implements AgentPort {
  agents = new Map<string, Fake>();
  created: CreateAgentInput[] = [];
  async create(input: CreateAgentInput) {
    const id = `agent-${this.agents.size + 1}`;
    this.created.push(input);
    this.add(id, { provider: input.provider, model: input.model });
    return { id };
  }
  add(id: string, extra: Partial<Fake> = {}) {
    this.agents.set(id, {
      id, provider: "alpha", model: "alpha-model", sessionId: `session-${id}`, status: "running", lastError: null, pendingPermissions: 0,
      archived: false, restorable: true, lastUserMessageAt: null, activeTurnId: null, sent: [], turnReplies: new Map(), turnRequests: new Map(), knownTurns: new Set(), ...extra,
    });
  }
  async snapshot(id: string) { return this.agents.get(id) ?? null; }
  async send(id: string, text: string) { this.agents.get(id)!.sent.push(text); this.agents.get(id)!.status = "running"; }
  async stop(id: string) { this.agents.get(id)!.status = "idle"; }
  async lastReply(id: string, turnId?: string) {
    const agent = this.agents.get(id)!;
    return turnId ? agent.turnReplies.get(turnId) ?? null : [...agent.turnReplies.values()].at(-1) ?? null;
  }
  async readTurn(id: string, turnId: string) {
    const agent = this.agents.get(id)!;
    const known = agent.knownTurns.has(turnId) || agent.activeTurnId === turnId || agent.turnReplies.has(turnId);
    return { known, request: known ? agent.turnRequests.get(turnId) ?? null : null, reply: known ? agent.turnReplies.get(turnId) ?? null : null };
  }
  async recentActivity() { return ""; }
  firstMessages = "Coordinate the work";
  async firstUserMessage() { return this.firstMessages; }
  startTurn(id: string, turnId: string, request?: string) {
    const agent = this.agents.get(id)!;
    agent.knownTurns.add(turnId);
    if (request) agent.turnRequests.set(turnId, request);
    Object.assign(agent, { status: "running", activeTurnId: turnId });
  }
  endTurn(id: string, turnId: string, reply: string) {
    const agent = this.agents.get(id)!;
    agent.turnReplies.set(turnId, reply);
    Object.assign(agent, { status: "idle", activeTurnId: null });
  }
}

describe("native coordination across turns", () => {
  let directory: string;
  let now: number;
  let paseo: FakePaseo;
  let settings: ZelqioSettings;
  let catalog: ProviderCatalogData;
  let tools: DaemonToolsView | null | undefined;
  let usage: import("../shared/usage").UsageSnapshot | null = null;
  const freshAlpha = () => { usage = { status: "available", reports: [{ sourceId: "alpha", status: "available", fetchedAt: new Date(now).toISOString(), windows: [{ id: "five_hour", status: "fresh", remainingPct: 80, resetsAt: null, durationSeconds: 18000 }] }] } as never; };
  let store: VersionedStore<ReturnType<typeof runsState.parse>>;
  let attempts: AttemptJournal;

  const build = () => new RunManager({
    port: paseo, store, attempts,
    readCatalog: async () => catalog, readUsage: async () => usage, readSettings: async () => settings,
    ...(tools === undefined ? {} : { readTools: async () => tools ?? null }),
    clock: () => now, maxConcurrent: 6, recheckMs: 60_000,
  });
  const runs = async () => (await store.snapshot()).runs;
  const adopt = async (manager: RunManager, agentId = "agent-n") => {
    paseo.add(agentId);
    const run = await manager.adopt({ agentId, provider: "alpha", model: "alpha-model", cwd: "/work/repo" });
    await manager.reconcileRoot(agentId);
    return run;
  };
  /** A native turn starts and its event is admitted: the identity under which the coordinator's tools may then change things. */
  const turn = async (manager: RunManager, agentId: string, turnId: string, request?: string) => {
    paseo.startTurn(agentId, turnId, request);
    await manager.admitTurn({ agentId, turnId });
    return { turnId };
  };
  /** A finished turn delivers the run (children have been reported or there are none). */
  const finishTurn = async (manager: RunManager, agentId: string, turnId: string, reply: string) => {
    paseo.endTurn(agentId, turnId, reply);
    await manager.tick();
  };

  beforeEach(async () => {
    usage = null;
    directory = await mkdtemp(join(tmpdir(), "zelqio-native-"));
    now = START;
    paseo = new FakePaseo();
    tools = undefined;
    catalog = { providers: [provider("alpha"), provider("beta")], generatedAt: new Date(START).toISOString() };
    settings = { ...defaultSettings(), providers: { alpha: { use: "primary", funding: "subscription" } } };
    store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
    attempts = new AttemptJournal(directory, () => now);
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  describe("adoption", () => {
    it("records the coordination role and capability the session was routed with, and a logical identity", async () => {
      const run = await adopt(build());
      expect(run).toMatchObject({ role: "orchestrator", capability: "coordinate", coordinationId: run.id, attempts: 1, lease: { epoch: 1 } });
    });

    it("leaves no attempt reservation behind when the run cannot be recorded", async () => {
      const manager = build();
      paseo.add("agent-n");
      vi.spyOn(manager as unknown as { insertRoot(): Promise<boolean> }, "insertRoot").mockRejectedValueOnce(new Error("disk full"));
      await expect(manager.adopt({ agentId: "agent-n", provider: "alpha", model: "alpha-model", cwd: "/work/repo" })).rejects.toThrow("disk full");
      const entries = (await attempts.read()).entries;
      expect(entries.filter(entry => entry.status === "reserved" || entry.status === "running")).toEqual([]);
      expect(entries).toEqual([expect.objectContaining({ status: "settled", outcome: "failed", evidenceRef: "adoption-failed" })]);
      expect(await runs()).toEqual([]);
    });

    it("admits an agent once, from its creation, and never again for the same agent", async () => {
      const manager = build();
      const first = await adopt(manager);
      expect((await manager.adopt({ agentId: "agent-n", provider: "alpha", model: "alpha-model", cwd: "/work/repo" })).id).toBe(first.id);
      expect(await runs()).toHaveLength(1);
    });
  });

  describe("admitting a native turn", () => {
    it("joins the live run, so tasks keep running across turns, and admits each turn id once", async () => {
      const manager = build();
      const run = await adopt(manager);
      paseo.startTurn("agent-n", "t1");
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "t1" })).toMatchObject({ result: "attached" });
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "t1" })).toEqual({ result: "duplicate" });
      paseo.startTurn("agent-n", "t2");
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "t2" })).toMatchObject({ result: "attached" });
      const [stored] = await runs();
      expect(stored).toMatchObject({ id: run.id, status: "running", turns: ["t1", "t2"] });
    });

    it("continues the same coordination as a new run after the previous one was delivered, never reopening it", async () => {
      const manager = build();
      const first = await adopt(manager);
      paseo.startTurn("agent-n", "t1");
      await manager.admitTurn({ agentId: "agent-n", turnId: "t1" });
      await finishTurn(manager, "agent-n", "t1", "First answer");
      expect((await runs())[0]).toMatchObject({ id: first.id, status: "delivered", result: "First answer" });

      paseo.startTurn("agent-n", "t2");
      const next = await manager.admitTurn({ agentId: "agent-n", turnId: "t2" });
      expect(next).toMatchObject({ result: "created", run: { coordinationId: first.id, attempts: 1, lease: { epoch: 1 }, turns: ["t2"], role: "orchestrator", capability: "coordinate" } });
      expect(next.run!.id).not.toBe(first.id);
      const stored = await runs();
      expect(stored.find(run => run.id === first.id)).toMatchObject({ status: "delivered", result: "First answer" });
      // A late repeat of an earlier turn event changes nothing.
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "t1" })).toEqual({ result: "duplicate" });
      expect(await runs()).toHaveLength(2);
    });

    it("takes the result from the turn the run admitted, never from an earlier one", async () => {
      const manager = build();
      await adopt(manager);
      paseo.startTurn("agent-n", "t1");
      await manager.admitTurn({ agentId: "agent-n", turnId: "t1" });
      paseo.agents.get("agent-n")!.turnReplies.set("t0", "An answer of an earlier turn");
      await finishTurn(manager, "agent-n", "t1", "The answer of this turn");
      expect((await runs())[0].result).toBe("The answer of this turn");
    });

    it("refuses without a turn id, for an unverified agent and for a turn that is not the one in progress", async () => {
      const manager = build();
      await adopt(manager);
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: null })).toMatchObject({ result: "refused", reason: "no_turn_id" });
      // Nothing in progress and nothing in Paseo's timeline for it: the event cannot be attributed.
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "ghost" })).toMatchObject({ result: "refused", reason: "turn_unverified" });
      // Another turn is in progress: this event is late, and that turn's own event admits it.
      paseo.startTurn("agent-n", "live");
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "old" })).toMatchObject({ result: "refused", reason: "stale_turn" });
      paseo.endTurn("agent-n", "live", "x");
      paseo.startTurn("agent-n", "t9");
      paseo.agents.get("agent-n")!.provider = undefined;
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "t9" })).toMatchObject({ result: "refused", reason: "agent_unverified" });
      expect(await manager.admitTurn({ agentId: "unknown", turnId: "t9" })).toMatchObject({ result: "refused", reason: "not_a_native_coordinator" });
    });

    it("never gives authority to a coordinator that was replaced, archived, cancelled or failed", async () => {
      const manager = build();
      const run = await adopt(manager);
      await finishTurn(manager, "agent-n", "t1", "done");
      const before = JSON.stringify(await runs());
      // Replaced: the run now belongs to another agent. The old one starting a turn gets nothing.
      await store.update(state => ({ result: undefined, next: runsState.parse({ runs: state.runs.map(entry => entry.id === run.id ? { ...entry, current: { ...entry.current!, agentId: "agent-other" } } : entry) }) }));
      const replaced = JSON.stringify(await runs());
      paseo.startTurn("agent-n", "t2");
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "t2" })).toMatchObject({ result: "refused" });
      expect(JSON.stringify(await runs())).toBe(replaced);
      expect(before).not.toBe(replaced);

      const second = build();
      const other = await adopt(second, "agent-c");
      await second.cancel(other.id);
      paseo.startTurn("agent-c", "t1");
      expect(await second.admitTurn({ agentId: "agent-c", turnId: "t1" })).toMatchObject({ result: "refused", reason: "run_cancelled" });
      const archived = await adopt(second, "agent-a");
      await finishTurn(second, "agent-a", "t1", "done");
      Object.assign(paseo.agents.get("agent-a")!, { archived: true, status: "running", activeTurnId: "t2" });
      expect(await second.admitTurn({ agentId: "agent-a", turnId: "t2" })).toMatchObject({ result: "refused", reason: "agent_unverified" });
      expect((await runs()).filter(entry => entry.coordinationId === archived.id)).toHaveLength(1);
    });

    it("writes nothing when it refuses", async () => {
      const manager = build();
      await adopt(manager);
      const before = JSON.stringify(await runs());
      await manager.admitTurn({ agentId: "agent-n", turnId: "ghost" });
      await manager.admitTurn({ agentId: "agent-n", turnId: null });
      expect(JSON.stringify(await runs())).toBe(before);
    });
  });

  describe("tasks and results across turns", () => {
    it("keeps the delegated tasks, their results and dependencies readable and referable from the next run", async () => {
      const manager = build();
      const first = await adopt(manager);
      const c1 = await turn(manager, "agent-n", "t1");
      const taskA = await manager.delegate("agent-n", { title: "A", prompt: "Do A", role: "reviewer", capability: "review" }, c1);
      paseo.agents.get(taskA.current!.agentId)!.turnReplies.set("x", "A done");
      paseo.endTurn(taskA.current!.agentId, "x", "A done");
      await manager.tick();
      expect((await manager.children("agent-n")).map(child => child.status)).toEqual(["delivered"]);
      // The coordinator takes its reporting turn, then the run is delivered.
      paseo.endTurn("agent-n", "t1", "Coordinated");
      await manager.tick();
      paseo.endTurn("agent-n", "t1", "Coordinated");
      await manager.tick();
      expect((await runs()).find(run => run.id === first.id)?.status).toBe("delivered");

      paseo.startTurn("agent-n", "t2");
      const created = await manager.admitTurn({ agentId: "agent-n", turnId: "t2" });
      const c2 = { turnId: "t2" };
      expect(created.result).toBe("created");
      await manager.reconcileRoot("agent-n");
      // Results of the earlier run are still the coordinator's to read, and a new task can depend on them.
      expect((await manager.children("agent-n")).map(child => child.id)).toEqual([taskA.id]);
      const taskB = await manager.delegate("agent-n", { title: "B", prompt: "Do B after A", role: "reviewer", capability: "review", dependsOn: [taskA.id] }, c2);
      expect(taskB).toMatchObject({ parentRunId: created.run!.id, dependsOn: [taskA.id] });
      expect(coordinationChildren(await runs(), created.run!).map(child => child.title)).toEqual(["A", "B"]);
      // A task of another coordination stays out of reach.
      await expect(manager.delegate("agent-n", { title: "C", prompt: "C", dependsOn: ["run-elsewhere"] }, c2)).rejects.toThrow(/Unknown task/);
    });

    it("runs independent tasks in parallel without waiting for earlier ones to finish", async () => {
      const manager = build();
      await adopt(manager);
      const caller = await turn(manager, "agent-n", "t1");
      const one = await manager.delegate("agent-n", { title: "one", prompt: "1", role: "reviewer", capability: "review" }, caller);
      const two = await manager.delegate("agent-n", { title: "two", prompt: "2", role: "reviewer", capability: "review" }, caller);
      expect([one.status, two.status]).toEqual(["running", "running"]);
    });
  });

  describe("read-only queries", () => {
    it("authority, session state and children never write, adopt, reconcile or grant authority", async () => {
      const manager = build();
      paseo.add("agent-n");
      const run = await manager.adopt({ agentId: "agent-n", provider: "alpha", model: "alpha-model", cwd: "/work/repo" });
      const stateBefore = JSON.stringify(await runs());
      const journalBefore = JSON.stringify(await attempts.read());
      // Not bound yet: the query reports it and does not bind.
      expect((await manager.authority("agent-n")).verdict).toMatchObject({ status: "unverified", reason: "no_session_binding" });
      expect((await manager.sessionState(run.id)).status).toBe("linked");
      await manager.children("agent-n");
      expect(await manager.authority("agent-unknown")).toMatchObject({ verdict: { status: "unverified", reason: "no_lease" }, run: null });
      expect(JSON.stringify(await runs())).toBe(stateBefore);
      expect(JSON.stringify(await attempts.read())).toBe(journalBefore);
      expect(paseo.created).toEqual([]);
    });

    it("a delivered run's coordinator that starts nothing stays unverified however often it asks", async () => {
      const manager = build();
      await adopt(manager);
      await finishTurn(manager, "agent-n", "t1", "done");
      for (let index = 0; index < 3; index++) {
        expect((await manager.authority("agent-n")).verdict).toMatchObject({ status: "unverified", reason: "lease_expired" });
      }
      expect(await runs()).toHaveLength(1);
    });
  });

  describe("the owner's tool policy", () => {
    const view = (extra: Parameters<typeof daemonToolsView>[0] = {}) => daemonToolsView({ mcp: { injectIntoAgents: true }, ...extra });

    it("is revalidated every time authority is read or used", async () => {
      tools = view();
      const manager = build();
      await adopt(manager);
      const caller = await turn(manager, "agent-n", "t1");
      expect((await manager.authority("agent-n")).verdict.status).toBe("authoritative");
      tools = view({ providers: { alpha: { paseoTools: { enabled: false } } } });
      expect((await manager.authority("agent-n")).verdict).toMatchObject({ status: "unverified", reason: "coordination_tools_unavailable" });
      await expect(manager.delegate("agent-n", { title: "x", prompt: "y" }, caller)).rejects.toThrow(/coordination_tools_unavailable/);
      expect(paseo.created).toEqual([]);
      tools = view();
      expect((await manager.authority("agent-n")).verdict.status).toBe("authoritative");
    });

    it("confirms nothing when the policy cannot be read", async () => {
      tools = null;
      const manager = build();
      const run = await adopt(manager);
      const caller = await turn(manager, "agent-n", "t1");
      expect((await manager.authority("agent-n")).verdict).toMatchObject({ status: "unverified", reason: "coordination_tools_unverified" });
      expect((await manager.sessionState(run.id))).toMatchObject({ status: "linked", authority: "unverified" });
      await expect(manager.delegate("agent-n", { title: "x", prompt: "y" }, caller)).rejects.toThrow(/coordination_tools_unverified/);
    });

    it("selects a root coordinator only where the tools are confirmed, and keeps the rest eligible as workers", async () => {
      settings = { ...settings, providers: { alpha: { use: "primary", funding: "subscription" }, beta: { use: "auxiliary", funding: "subscription" } } };
      tools = view({ providers: { alpha: { paseoTools: { enabled: false } } } });
      const manager = build();
      const root = await manager.submit({ prompt: "Coordinate", cwd: "/work/repo", role: "orchestrator", capability: "coordinate" });
      // alpha is the primary provider but cannot coordinate.
      expect(root.current).toMatchObject({ provider: "beta" });
      paseo.agents.get(root.current!.agentId)!.sessionId = "s-root";
      await manager.reconcileRoot(root.current!.agentId);
      const worker = await manager.delegate(root.current!.agentId, { title: "w", prompt: "work", role: "developer" });
      // A provider without the coordination tools still takes ordinary work.
      expect(worker.current).toMatchObject({ provider: "alpha" });
    });

    it("fails a root rather than starting it where the policy is unavailable or unreadable", async () => {
      tools = view({ providers: { alpha: { paseoTools: { enabled: false } } } });
      const unavailable = await build().submit({ prompt: "Coordinate", cwd: "/work/repo", role: "orchestrator", capability: "coordinate" });
      expect(unavailable).toMatchObject({ status: "failed" });
      expect(unavailable.error).toMatch(/coordination_unavailable/);
      tools = null;
      const unreadable = await build().submit({ prompt: "Coordinate again", cwd: "/work/repo", role: "orchestrator", capability: "coordinate" });
      expect(unreadable.error).toMatch(/coordination_unverified/);
      expect(paseo.created).toEqual([]);
    });
  });

  describe("native permissions", () => {
    it("never hand a native session to another provider on a limit, and says why", async () => {
      settings = { ...settings, providers: { alpha: { use: "primary", funding: "subscription" }, beta: { use: "auxiliary", funding: "subscription" } } };
      const manager = build();
      await adopt(manager);
      Object.assign(paseo.agents.get("agent-n")!, { status: "error", lastError: "Usage limit reached. Try again in 3 hours." });
      await manager.tick();
      const [run] = await runs();
      expect(run).toMatchObject({ status: "waiting_quota", current: { agentId: "agent-n" } });
      expect(run.history.at(-1)?.note).toMatch(/permissions of a native session cannot be reproduced/);
      expect(paseo.created).toEqual([]);
    });

    it("does not replace a lost native agent with one under other permissions", async () => {
      const manager = build();
      await adopt(manager);
      Object.assign(paseo.agents.get("agent-n")!, { status: "closed", restorable: false });
      await manager.tick();
      const [run] = await runs();
      expect(run).toMatchObject({ status: "failed", attention: true });
      expect(run.error).toMatch(/permissions cannot be reproduced/);
      expect(paseo.created).toEqual([]);
    });
  });

  describe("permissions on every path that could start another agent", () => {
    const withBeta = () => { settings = { ...settings, providers: { alpha: { use: "primary", funding: "subscription" }, beta: { use: "auxiliary", funding: "subscription" } } }; };
    const seed = async (change: (run: RunRecord) => RunRecord) => {
      await store.update(state => ({ result: undefined, next: runsState.parse({ runs: state.runs.map(change) }) }));
    };

    it("does not hand a native session to another provider when its wait ends and the provider is not verified back", async () => {
      withBeta();
      const manager = build();
      await adopt(manager);
      Object.assign(paseo.agents.get("agent-n")!, { status: "error", lastError: "Usage limit reached. Try again in 3 hours." });
      await manager.tick();
      expect((await runs())[0].status).toBe("waiting_quota");
      now += 4 * 60 * 60_000;
      Object.assign(paseo.agents.get("agent-n")!, { status: "idle", lastError: null });
      await manager.tick();
      const [run] = await runs();
      expect(run).toMatchObject({ status: "waiting_quota", current: { agentId: "agent-n" } });
      expect(paseo.created).toEqual([]);
      expect(run.handoff).toBeUndefined();
    });

    it("drops a handoff target persisted before this rule, even for a record without coordinationId, and keeps the agent", async () => {
      withBeta();
      const manager = build();
      const first = await adopt(manager);
      // An older record: no coordination id, no flag; only its history says it was adopted. A handoff to beta was recorded.
      await seed(run => {
        const { coordinationId: _id, native: _native, ...legacy } = run;
        void _id; void _native;
        return { ...legacy, attempts: 1, handoff: { key: `${first.id}-a2`, reason: "quota", fromAgentId: "agent-n", fromEpoch: 1, target: { provider: "beta", model: "beta-model" }, prompt: "continue" } } as RunRecord;
      });
      await build().recoverAfterRestart();
      await build().tick();
      const [run] = await runs();
      expect(paseo.created).toEqual([]);
      expect(run.handoff).toBeUndefined();
      expect(run).toMatchObject({ status: "waiting_quota", current: { agentId: "agent-n" }, native: true });
      expect(run.history.at(-1)?.note).toMatch(/handoff withheld/);
    });

    it("ends a native run whose agent is lost, settles its attempt and creates nothing", async () => {
      withBeta();
      const manager = build();
      const first = await adopt(manager);
      Object.assign(paseo.agents.get("agent-n")!, { status: "closed", restorable: false });
      await manager.tick();
      expect((await runs())[0]).toMatchObject({ status: "failed", attention: true });
      expect(paseo.created).toEqual([]);
      expect((await attempts.read()).entries.find(entry => entry.key === `${first.id}-a1`)).toMatchObject({ status: "settled" });
    });

    it("resumes the same agent when its identity, session, policy and authorization still hold", async () => {
      tools = daemonToolsView({ mcp: { injectIntoAgents: true } });
      const manager = build();
      await adopt(manager);
      Object.assign(paseo.agents.get("agent-n")!, { status: "error", lastError: "Usage limit reached. Try again in 1 hours." });
      await manager.tick();
      now += 2 * 60 * 60_000;
      freshAlpha();
      Object.assign(paseo.agents.get("agent-n")!, { status: "idle", lastError: null });
      await manager.tick();
      expect(paseo.agents.get("agent-n")!.sent).toEqual([expect.stringMatching(/usage limit was restored/)]);
      expect((await runs())[0].status).toBe("running");
    });

    it.each([
      ["another session", { sessionId: "other-session" }],
      ["another model", { model: "alpha-model-2" }],
    ])("does not resume an agent that now runs under %s", async (_name, change) => {
      const manager = build();
      await adopt(manager);
      Object.assign(paseo.agents.get("agent-n")!, { status: "error", lastError: "Usage limit reached. Try again in 1 hours." });
      await manager.tick();
      now += 2 * 60 * 60_000;
      freshAlpha();
      Object.assign(paseo.agents.get("agent-n")!, { status: "idle", lastError: null, ...change });
      await manager.tick();
      expect(paseo.agents.get("agent-n")!.sent).toEqual([]);
      expect((await runs())[0]).toMatchObject({ status: "waiting_quota", attention: true });
    });

    it("does not resume a coordinator whose tools the owner withdrew while it waited, and resumes it when they return", async () => {
      tools = daemonToolsView({ mcp: { injectIntoAgents: true } });
      const manager = build();
      await adopt(manager);
      Object.assign(paseo.agents.get("agent-n")!, { status: "error", lastError: "Usage limit reached. Try again in 1 hours." });
      await manager.tick();
      now += 2 * 60 * 60_000;
      freshAlpha();
      Object.assign(paseo.agents.get("agent-n")!, { status: "idle", lastError: null });
      tools = daemonToolsView({ mcp: { injectIntoAgents: true }, providers: { alpha: { paseoTools: { enabled: false } } } });
      await manager.tick();
      expect(paseo.agents.get("agent-n")!.sent).toEqual([]);
      expect((await runs())[0]).toMatchObject({ status: "waiting_quota", current: { agentId: "agent-n" } });
      expect(paseo.created).toEqual([]);
      tools = daemonToolsView({ mcp: { injectIntoAgents: true } });
      now += 10 * 60_000;
      freshAlpha();
      await manager.tick();
      expect(paseo.agents.get("agent-n")!.sent).toHaveLength(1);
    });
  });

  describe("queries are read-only", () => {
    it("lists a coordinator's tasks without writing anything, even for an agent that is not one", async () => {
      const manager = build();
      await adopt(manager);
      await turn(manager, "agent-n", "t1");
      await manager.delegate("agent-n", { title: "x", prompt: "y", role: "reviewer", capability: "review" }, { turnId: "t1" });
      const before = JSON.stringify(await store.snapshot());
      const update = vi.spyOn(store, "update");
      expect(await manager.children("agent-n")).toHaveLength(1);
      expect(await manager.children("agent-unknown")).toEqual([]);
      expect(update).not.toHaveBeenCalled();
      expect(JSON.stringify(await store.snapshot())).toBe(before);
    });
  });

  describe("turn identity", () => {
    it("ignores the failure of a turn that is not the run's last, however late its close arrives", async () => {
      const manager = build();
      await adopt(manager);
      await turn(manager, "agent-n", "t1");
      await turn(manager, "agent-n", "t2");
      await manager.onAgentUpdate("agent-n", { error: { message: "boom from the first turn" } }, "t1");
      await manager.onAgentUpdate("agent-n", { error: { message: "boom without a turn" } }, null);
      expect((await runs())[0]).toMatchObject({ status: "running", turns: ["t1", "t2"] });
      await manager.onAgentUpdate("agent-n", { error: { message: "boom from the admitted turn" } }, "t2");
      Object.assign(paseo.agents.get("agent-n")!, { status: "error", lastError: "boom from the admitted turn" });
      await manager.onAgentUpdate("agent-n", { error: { message: "boom from the admitted turn" } }, "t2");
      expect((await runs())[0].status).toBe("failed");
    });

    it("refuses a mutation that cannot be attributed to the admitted turn, and accepts the admitted one", async () => {
      const manager = build();
      await adopt(manager);
      await turn(manager, "agent-n", "t1");
      const task = { title: "x", prompt: "y", role: "reviewer", capability: "review" as const };
      await expect(manager.delegate("agent-n", task)).rejects.toThrow(/cannot be attributed/);
      await expect(manager.delegate("agent-n", task, { turnId: null })).rejects.toThrow(/cannot be attributed/);
      await expect(manager.delegate("agent-n", task, { turnId: "t0" })).rejects.toThrow(/cannot be attributed/);
      // A call that arrived in t1 and acts after t2 began is not t2's.
      await turn(manager, "agent-n", "t2");
      await expect(manager.delegate("agent-n", task, { turnId: "t1" })).rejects.toThrow(/cannot be attributed/);
      // A turn that is over cannot act either.
      paseo.endTurn("agent-n", "t2", "done");
      await expect(manager.delegate("agent-n", task, { turnId: "t2" })).rejects.toThrow(/cannot be attributed/);
      expect(await manager.children("agent-n")).toEqual([]);
      paseo.startTurn("agent-n", "t3");
      await manager.admitTurn({ agentId: "agent-n", turnId: "t3" });
      await expect(manager.delegate("agent-n", task, { turnId: "t3" })).resolves.toMatchObject({ title: "x" });
    });

    it("does not let a revoked coordinator act, even in a turn it admitted", async () => {
      const manager = build();
      await adopt(manager);
      const caller = await turn(manager, "agent-n", "t1");
      await store.update(state => ({ result: undefined, next: runsState.parse({ runs: state.runs.map(run => ({ ...run, current: { ...run.current!, agentId: "agent-other" } })) }) }));
      await expect(manager.delegate("agent-n", { title: "x", prompt: "y" }, caller)).rejects.toThrow();
      expect(paseo.created).toEqual([]);
    });
  });

  describe("unique admission", () => {
    it("admits one turn once even when the same event arrives twice at the same time, from two managers", async () => {
      const one = build();
      const two = build();
      const first = await adopt(one);
      await finishTurn(one, "agent-n", "t1", "done");
      paseo.startTurn("agent-n", "t2");
      const results = await Promise.all([one.admitTurn({ agentId: "agent-n", turnId: "t2" }), two.admitTurn({ agentId: "agent-n", turnId: "t2" })]);
      expect(results.map(entry => entry.result).sort()).toEqual(["created", "duplicate"]);
      const chain = (await runs()).filter(run => run.coordinationId === first.id);
      expect(chain).toHaveLength(2);
      expect(chain.filter(run => run.status === "running")).toHaveLength(1);
    });

    it("never records two live coordinators for one agent", async () => {
      const one = build();
      const two = build();
      paseo.add("agent-n");
      const input = { agentId: "agent-n", provider: "alpha", model: "alpha-model", cwd: "/work/repo" };
      const [a, b] = await Promise.all([one.adopt(input), two.adopt(input)]);
      expect(a.id).toBe(b.id);
      expect(await runs()).toHaveLength(1);
      expect((await attempts.read()).entries.filter(entry => entry.status === "reserved" || entry.status === "running")).toHaveLength(1);
    });

    it("admits nothing without a valid reservation, and leaves nothing behind", async () => {
      const manager = build();
      paseo.add("agent-n");
      vi.spyOn(attempts, "reserve").mockResolvedValueOnce({ status: "blocked", reason: "no_slot" });
      await expect(manager.adopt({ agentId: "agent-n", provider: "alpha", model: "alpha-model", cwd: "/work/repo" })).rejects.toThrow(/could not be reserved/);
      expect(await runs()).toEqual([]);
      expect((await attempts.read()).entries).toEqual([]);
    });
  });

  describe("request and result of the admitted turn", () => {
    it("gives the next run its own request and its own reply, never the previous turn's", async () => {
      const manager = build();
      paseo.add("agent-n");
      paseo.firstMessages = "First request";
      await manager.adopt({ agentId: "agent-n", provider: "alpha", model: "alpha-model", cwd: "/work/repo" });
      await manager.reconcileRoot("agent-n");
      await turn(manager, "agent-n", "t1", "First request");
      await finishTurn(manager, "agent-n", "t1", "First answer");
      await turn(manager, "agent-n", "t2", "Second request");
      await manager.tick();
      const [first, second] = await runs();
      expect(first).toMatchObject({ prompt: "First request", result: "First answer" });
      expect(second.prompt).toBe("Second request");
      await finishTurn(manager, "agent-n", "t2", "Second answer");
      expect((await runs())[1]).toMatchObject({ prompt: "Second request", result: "Second answer", status: "delivered" });
    });

    it("keeps a result it cannot attribute unverified and never reads a usage limit into it", async () => {
      const manager = build();
      await adopt(manager);
      await turn(manager, "agent-n", "t1");
      // The timeline holds a limit message, but under another turn id: it is not this turn's reply.
      const agent = paseo.agents.get("agent-n")!;
      agent.turnReplies.set("other", "Usage limit reached. Try again in 3 hours.");
      agent.knownTurns.delete("t1");
      Object.assign(agent, { status: "idle", activeTurnId: null });
      await manager.tick();
      const [run] = await runs();
      expect(run.status).toBe("delivered");
      expect(run.result).toMatch(/could not be attributed/);
      expect(run.history.some(event => event.kind === "exhausted")).toBe(false);
    });

    it("admits a short turn that ended before its event was processed, with its own request and reply", async () => {
      const manager = build();
      await adopt(manager);
      await finishTurn(manager, "agent-n", "t1", "done");
      const agent = paseo.agents.get("agent-n")!;
      agent.knownTurns.add("t2");
      agent.turnRequests.set("t2", "A short request");
      agent.turnReplies.set("t2", "A short answer");
      expect((await manager.admitTurn({ agentId: "agent-n", turnId: "t2" })).result).toBe("created");
      await manager.tick();
      expect((await runs())[1]).toMatchObject({ prompt: "A short request", result: "A short answer", status: "delivered" });
    });
  });

  describe("review independence across coordinators", () => {
    const sha = "a".repeat(40);
    const review = (parent: string, provider: string): RunRecord => ({
      id: `review-${provider}`, prompt: `Review ${sha}`, role: "reviewer", capability: "review", complexity: null, cwd: "/work/repo", status: "delivered",
      current: { agentId: `agent-r-${provider}`, provider, model: `${provider}-model`, startedAt: START }, attempts: 1, suspended: {}, resumeAt: null, pending: null,
      handledError: null, userBaseline: null, title: "review", parentRunId: parent, dependsOn: [], reported: true, outcome: null, attention: false, result: "ok", error: null,
      history: [{ at: START, kind: "started", provider, model: `${provider}-model`, agentId: `agent-r-${provider}` }], createdAt: START, updatedAt: START,
    } as RunRecord);
    const record = async (manager: RunManager, reviewer: string, parent: string, caller: { turnId: string }) => {
      await store.update(state => ({ result: undefined, next: runsState.parse({ runs: [...state.runs, review(parent, reviewer)] }) }));
      return manager.recordReview("agent-n", { reviewTask: `review-${reviewer}`, sha, verdict: "approved" }, caller);
    };

    it("counts a review of another provider as independent when every coordinator of the coordination was different", async () => {
      const manager = build();
      await adopt(manager);
      const caller = await turn(manager, "agent-n", "t1");
      const parent = (await runs())[0].id;
      expect(await record(manager, "beta", parent, caller)).toMatchObject({ independent: true });
    });

    it("never counts a review as independent of a provider that coordinated an earlier run of the same coordination", async () => {
      const manager = build();
      paseo.add("agent-n");
      // The first run was adopted on beta; the agent now runs on alpha. The candidate may come from either.
      await manager.adopt({ agentId: "agent-n", provider: "beta", model: "beta-model", cwd: "/work/repo" });
      await manager.reconcileRoot("agent-n");
      await finishTurn(manager, "agent-n", "t1", "done");
      paseo.startTurn("agent-n", "t2");
      await manager.admitTurn({ agentId: "agent-n", turnId: "t2" });
      const live = (await runs()).find(run => run.status === "running")!;
      expect(live.current?.provider).toBe("alpha");
      expect(await record(manager, "beta", live.id, { turnId: "t2" })).toMatchObject({ independent: false });
    });

    it("leaves independence unverified when a worker's or coordinator's provenance is missing", async () => {
      const manager = build();
      await adopt(manager);
      const caller = await turn(manager, "agent-n", "t1");
      const parent = (await runs())[0].id;
      await store.update(state => ({ result: undefined, next: runsState.parse({ runs: [...state.runs, {
        ...review(parent, "alpha"), id: "writer-unknown", capability: "implement", role: "developer", current: null, history: [{ at: START, kind: "queued" }],
      } as RunRecord] }) }));
      expect(await record(manager, "beta", parent, caller)).toMatchObject({ independent: false });
    });
  });

  describe("worker dependencies under a native root", () => {
    const sha = "b".repeat(40);
    const plan = { repository: "/work/repo", source: "/work/repo", baseRef: "refs/heads/main", baseSha: sha, branch: "feat/x", cwd: "/work/wt" };
    const task = (id: string, parent: string, extra: Partial<RunRecord>): RunRecord => ({
      id, prompt: "task", role: "developer", capability: "implement", complexity: null, cwd: "/work/repo", status: "queued", current: null, attempts: 0, suspended: {},
      resumeAt: null, pending: null, handledError: null, userBaseline: null, title: id, parentRunId: parent, dependsOn: [], reported: false, outcome: null,
      attention: false, result: null, error: null, history: [{ at: START, kind: "queued" }], createdAt: START, updatedAt: START, ...extra,
    } as RunRecord);

    it("integrates a worker's local delivery into a native root that has no plan yet, so its dependents are not blocked until the coordinator ends", async () => {
      const calls: string[] = [];
      const git = {
        baseline: async () => null, inspectCheckout: async () => ({ head: sha, ref: "refs/heads/main", dirty: [] }),
        adopt: async () => { calls.push("adopt"); return { plan, delivery: { state: "pending" as const } }; },
        integrate: async () => { calls.push("integrate"); return { state: "integrated" as const, sha }; },
      };
      const manager = new RunManager({
        port: paseo, store, attempts, readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings,
        git: git as never, clock: () => now, maxConcurrent: 6, recheckMs: 60_000,
      });
      const root = await adopt(manager);
      await store.update(state => ({ result: undefined, next: runsState.parse({ runs: [
        ...state.runs.map(run => (run.id === root.id ? { ...run, adopted: { repository: "/work/repo", head: sha, ref: "refs/heads/main", dirty: [] } } : run)),
        task("writer", root.id, { status: "delivered", gitPlan: plan, delivery: { state: "local", sha }, reported: true, result: "done" }),
        task("after", root.id, { dependsOn: ["writer"] }),
      ] }) }));
      await manager.tick();
      expect(calls).toEqual(["adopt", "integrate"]);
      const after = await runs();
      expect(after.find(run => run.id === "writer")?.delivery?.state).toBe("integrated");
      expect(after.find(run => run.id === root.id)?.gitPlan).toMatchObject({ branch: "feat/x" });
      expect(after.find(run => run.id === root.id)?.status).toBe("running");
    });
  });

  describe("an active coordination keeps what it still needs", () => {
    it("retains the earlier runs and their tasks while a later run of the coordination is active", () => {
      const base = { suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: null, dependsOn: [], reported: true, outcome: null, attention: false, error: null, history: [], capability: "coordinate", role: "orchestrator", complexity: null, prompt: "p", cwd: "/w", title: null, attempts: 1 } as const;
      const old = START - 40 * 86_400_000;
      const run = (id: string, extra: Partial<RunRecord>) => ({ ...base, id, createdAt: old, updatedAt: old, result: "r", parentRunId: null, current: null, ...extra }) as RunRecord;
      const earlier = run("run-1", { status: "delivered", coordinationId: "run-1" });
      const task = run("task-a", { status: "delivered", parentRunId: "run-1", capability: "implement" });
      const later = run("run-2", { status: "running", coordinationId: "run-1", updatedAt: START, createdAt: START });
      const plan = planRetention({ runs: [earlier, task, later], unsettledTasks: new Set(), policy: { finishedDays: 1, resultDays: 1, maxFinishedRuns: 0 } as never, now: START });
      expect(plan.remove).toEqual([]);
      expect(plan.clear).not.toContain("run-1");
      expect(plan.clear).not.toContain("task-a");
      // Once nothing of the coordination is active, they age out like any finished run.
      const done = planRetention({ runs: [earlier, task, { ...later, status: "delivered", updatedAt: old }], unsettledTasks: new Set(), policy: { finishedDays: 1, resultDays: 1, maxFinishedRuns: 0 } as never, now: START });
      expect(done.remove.sort()).toEqual(["run-1", "run-2", "task-a"]);
    });
  });

  it("reads the coordination tool policy from the daemon's own switches", () => {
    const configured = daemonToolsView({
      mcp: { injectIntoAgents: true },
      providers: { opencode: { paseoTools: { enabled: false } }, grok: { paseoTools: { disabledTools: ["zelqio_delegate"] } }, codex: { paseoTools: { disabledTools: ["kill_agent"] } } },
    });
    expect(["opencode", "grok", "claude", "codex"].map(id => coordinationToolsAvailable(configured, id))).toEqual([false, false, true, true]);
    expect(coordinationToolsAvailable(daemonToolsView({ tools: { enabled: false } }), "claude")).toBe(false);
    expect(coordinationToolsAvailable(daemonToolsView({ mcp: { injectIntoAgents: false } }), "claude")).toBe(false);
  });

  it("keeps the type of a stored run", async () => {
    const run = await adopt(build());
    const stored: RunRecord = (await runs())[0];
    expect(stored.id).toBe(run.id);
  });
});
