import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProviderCatalogData } from "../shared/providers";
import { runsState, type RunRecord } from "../shared/runs";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";
import { AttemptJournal } from "../server/attempt-journal";
import { coordinationToolsAvailable, daemonToolsView, type DaemonToolsView } from "../server/coordination-tools";
import { coordinationChildren, RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput } from "../server/run-manager";
import { VersionedStore } from "../server/store";

const START = Date.parse("2026-12-05T12:00:00Z");
const provider = (id: string) => ({
  id, label: id, status: "ready" as const, enabled: true, source: "builtin" as const, modes: [],
  models: [{ id: `${id}-model`, label: id, isDefault: true, selectable: true, thinkingOptions: [] }],
});
type Fake = AgentSnapshot & { sent: string[]; turnReplies: Map<string, string> };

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
      archived: false, restorable: true, lastUserMessageAt: null, activeTurnId: null, sent: [], turnReplies: new Map(), ...extra,
    });
  }
  async snapshot(id: string) { return this.agents.get(id) ?? null; }
  async send(id: string, text: string) { this.agents.get(id)!.sent.push(text); this.agents.get(id)!.status = "running"; }
  async stop(id: string) { this.agents.get(id)!.status = "idle"; }
  async lastReply(id: string, turnId?: string) {
    const agent = this.agents.get(id)!;
    return turnId ? agent.turnReplies.get(turnId) ?? null : [...agent.turnReplies.values()].at(-1) ?? null;
  }
  async recentActivity() { return ""; }
  async firstUserMessage() { return "Coordinate the work"; }
  startTurn(id: string, turnId: string) { Object.assign(this.agents.get(id)!, { status: "running", activeTurnId: turnId }); }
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
  let store: VersionedStore<ReturnType<typeof runsState.parse>>;
  let attempts: AttemptJournal;

  const build = () => new RunManager({
    port: paseo, store, attempts,
    readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings,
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
  /** A finished turn delivers the run (children have been reported or there are none). */
  const finishTurn = async (manager: RunManager, agentId: string, turnId: string, reply: string) => {
    paseo.endTurn(agentId, turnId, reply);
    await manager.tick();
  };

  beforeEach(async () => {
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
      vi.spyOn(manager as unknown as { save(): Promise<void> }, "save").mockRejectedValueOnce(new Error("disk full"));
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
      expect(await manager.admitTurn({ agentId: "agent-n", turnId: "ghost" })).toMatchObject({ result: "refused", reason: "stale_turn" });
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
      paseo.startTurn("agent-n", "t1");
      await manager.admitTurn({ agentId: "agent-n", turnId: "t1" });
      const taskA = await manager.delegate("agent-n", { title: "A", prompt: "Do A", role: "reviewer", capability: "review" });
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
      expect(created.result).toBe("created");
      await manager.reconcileRoot("agent-n");
      // Results of the earlier run are still the coordinator's to read, and a new task can depend on them.
      expect((await manager.children("agent-n")).map(child => child.id)).toEqual([taskA.id]);
      const taskB = await manager.delegate("agent-n", { title: "B", prompt: "Do B after A", role: "reviewer", capability: "review", dependsOn: [taskA.id] });
      expect(taskB).toMatchObject({ parentRunId: created.run!.id, dependsOn: [taskA.id] });
      expect(coordinationChildren(await runs(), created.run!).map(child => child.title)).toEqual(["A", "B"]);
      // A task of another coordination stays out of reach.
      await expect(manager.delegate("agent-n", { title: "C", prompt: "C", dependsOn: ["run-elsewhere"] })).rejects.toThrow(/Unknown task/);
    });

    it("runs independent tasks in parallel without waiting for earlier ones to finish", async () => {
      const manager = build();
      await adopt(manager);
      const one = await manager.delegate("agent-n", { title: "one", prompt: "1", role: "reviewer", capability: "review" });
      const two = await manager.delegate("agent-n", { title: "two", prompt: "2", role: "reviewer", capability: "review" });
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
      expect((await manager.authority("agent-n")).verdict.status).toBe("authoritative");
      tools = view({ providers: { alpha: { paseoTools: { enabled: false } } } });
      expect((await manager.authority("agent-n")).verdict).toMatchObject({ status: "unverified", reason: "coordination_tools_unavailable" });
      await expect(manager.delegate("agent-n", { title: "x", prompt: "y" })).rejects.toThrow(/coordination_tools_unavailable/);
      expect(paseo.created).toEqual([]);
      tools = view();
      expect((await manager.authority("agent-n")).verdict.status).toBe("authoritative");
    });

    it("confirms nothing when the policy cannot be read", async () => {
      tools = null;
      const manager = build();
      const run = await adopt(manager);
      expect((await manager.authority("agent-n")).verdict).toMatchObject({ status: "unverified", reason: "coordination_tools_unverified" });
      expect((await manager.sessionState(run.id))).toMatchObject({ status: "linked", authority: "unverified" });
      await expect(manager.delegate("agent-n", { title: "x", prompt: "y" })).rejects.toThrow(/coordination_tools_unverified/);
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
