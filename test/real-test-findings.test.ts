import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AttemptJournal } from "../server/attempt-journal";
import type { GitDelivery } from "../server/git-delivery";
import { RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput } from "../server/run-manager";
import { VersionedStore } from "../server/store";
import type { ProviderCatalogData } from "../shared/providers";
import { runsState, type RunGitPlan } from "../shared/runs";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";

const WORK = "/work/repo";
const SHA = "a".repeat(40);
const catalog: ProviderCatalogData = {
  generatedAt: "2026-11-28T12:00:00.000Z",
  providers: [{ id: "alpha", label: "alpha", status: "ready", enabled: true, source: "builtin", modes: [], models: [{ id: "alpha-model", label: "alpha", isDefault: true, selectable: true, thinkingOptions: [] }] }],
};

class Port implements AgentPort {
  created: CreateAgentInput[] = [];
  worktrees = 0;
  status: AgentSnapshot["status"] = "running";
  failed: string[] = [];
  usedCoordinationTools: boolean | null = true;
  async create(input: CreateAgentInput) { this.created.push(input); return { id: `agent-${this.created.length}` }; }
  async snapshot(id: string): Promise<AgentSnapshot> {
    return { id, provider: "alpha", model: "alpha-model", sessionId: `session-${id}`, status: this.status, lastError: null, pendingPermissions: 0, archived: false, restorable: false, lastUserMessageAt: null };
  }
  async send() {}
  async stop() {}
  async lastReply() { return "finished"; }
  async recentActivity() { return ""; }
  async firstUserMessage() { return null; }
  async failedTools() { return this.failed; }
  async usedTools() { return this.usedCoordinationTools; }
  async createWorktree() { this.worktrees++; return { cwd: "/wt/run", workspaceId: "ws-1" }; }
}

describe("findings from the first real tests", () => {
  let directory: string;
  let port: Port;
  let manager: RunManager;
  let planned: number;
  let baselines: number;
  const plan: RunGitPlan = { repository: "r", source: WORK, baseRef: "refs/heads/main", baseSha: SHA, branch: "zelqio/run" };
  const git = {
    plan: async () => { planned++; return plan; },
    inspectCheckout: async (cwd: string) => ({ path: cwd, isGitCheckout: true, entryCount: 1, head: SHA, baseReachable: true, registered: true, dirtyEntries: 0, claimedByOther: false }),
    baseline: async () => { baselines++; return { repository: "r", head: SHA, ref: "refs/heads/main", dirty: [] }; },
    requireBase: async () => undefined,
    attach: async (value: RunGitPlan, cwd: string, workspaceId: string) => ({ ...value, cwd, workspaceId }),
    deliver: async () => ({ state: "local" as const, sha: SHA }),
    retire: async () => false,
    adopt: async () => ({ plan: undefined, delivery: { state: "no_changes" as const, sha: SHA } }),
  } as unknown as GitDelivery;
  let settings: ZelqioSettings = { ...defaultSettings(), providers: { alpha: { use: "primary", funding: "subscription" } } };
  const withModes = (...ids: string[]) => { catalog.providers[0].modes = ids.map(id => ({ id, label: id })); };
  const asProvider = (id: string, ...modes: string[]) => {
    catalog.providers[0].id = id;
    settings = { ...settings, providers: { [id]: { use: "primary", funding: "subscription" } } };
    withModes(...modes);
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-findings-"));
    port = new Port();
    catalog.providers[0].id = "alpha";
    withModes();
    settings = { ...defaultSettings(), providers: { alpha: { use: "primary", funding: "subscription" } } };
    planned = 0;
    baselines = 0;
    manager = new RunManager({
      port,
      store: new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(directory),
      git,
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings,
    });
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it("does not create a worktree for a trivial request: it runs in place with a baseline", async () => {
    const run = await manager.submit({ prompt: "Reply with exactly the words: ok.", cwd: WORK });
    expect(planned).toBe(0);
    expect(port.worktrees).toBe(0);
    expect(baselines).toBe(1);
    expect(port.created[0].cwd).toBe(WORK);
    expect(run.adopted).toBeDefined();
    expect(run.gitPlan).toBeUndefined();
  });

  it("still isolates a substantial writing request in its own worktree", async () => {
    await manager.submit({ prompt: "Refactor the module and update the tests.\n".repeat(8), cwd: WORK, complexity: "high" });
    expect(planned).toBe(1);
    expect(port.worktrees).toBe(1);
    expect(port.created[0].cwd).toBe("/wt/run");
  });

  it("does not isolate a request that cannot write", async () => {
    await manager.submit({ prompt: "Review the diff.\n".repeat(30), cwd: WORK, role: "reviewer", capability: "review", complexity: "high" });
    expect(planned).toBe(0);
    expect(port.worktrees).toBe(0);
  });

  it("tells finishing a session apart from meeting its goal", async () => {
    const run = await manager.submit({ prompt: "Reply with exactly the words: ok.", cwd: WORK });
    port.status = "idle";
    await manager.tick();
    expect((await manager.list()).find(entry => entry.id === run.id)).toMatchObject({ status: "delivered", outcome: { state: "ok", notes: [] } });
  });

  it("flags a delivered run when one of its Zelqio tools failed in the last turn", async () => {
    const run = await manager.submit({ prompt: "Reply with exactly the words: ok.", cwd: WORK });
    port.failed = ["zelqio_delegate"];
    port.status = "idle";
    await manager.tick();
    const done = (await manager.list()).find(entry => entry.id === run.id)!;
    expect(done.status).toBe("delivered");
    expect(done.outcome?.state).toBe("needs_review");
    expect(done.outcome?.notes[0]).toMatch(/zelqio_delegate failed/);
  });

  describe("a coordinator that never used the coordination tools", () => {
    const coordinate = () => manager.submit({ prompt: "Coordinate the work.", cwd: WORK, role: "orchestrator", capability: "coordinate" });
    const finish = async (id: string) => {
      port.status = "idle";
      await manager.tick();
      return (await manager.list()).find(entry => entry.id === id)!;
    };

    it("flags the delivery for review without failing or stopping it", async () => {
      port.usedCoordinationTools = false;
      const run = await coordinate();
      const done = await finish(run.id);
      expect(done.status).toBe("delivered");
      expect(done.outcome?.state).toBe("needs_review");
      expect(done.outcome?.notes.join(" ")).toMatch(/never used .*coordination tools/i);
    });

    it("says nothing when the tools were used, or when the runtime cannot tell", async () => {
      for (const used of [true, null]) {
        port.usedCoordinationTools = used;
        const done = await finish((await coordinate()).id);
        expect(done.outcome).toMatchObject({ state: "ok", notes: [] });
      }
    });

    it("does not ask a run that does not coordinate", async () => {
      port.usedCoordinationTools = false;
      const run = await manager.submit({ prompt: "Reply with exactly the words: ok.", cwd: WORK });
      expect((await finish(run.id)).outcome).toMatchObject({ state: "ok", notes: [] });
    });
  });

  it("flags a coordinator whose delegated task failed", async () => {
    const run = await manager.submit({ prompt: "Coordinate the work.\n".repeat(20), cwd: WORK, complexity: "high" });
    const child = await manager.delegate(run.current!.agentId, { title: "Write tests", prompt: "Write the tests", role: "reviewer", capability: "review" });
    await manager.cancelChild(run.current!.agentId, child.id);
    for (let pass = 0; pass < 6; pass++) {
      port.status = "idle";
      await manager.tick();
    }
    const root = (await manager.list()).find(entry => entry.id === run.id)!;
    expect(root.status).toBe("delivered");
    expect(root.outcome?.state).toBe("needs_review");
    expect(root.outcome?.notes.join(" ")).toMatch(/delegated task was stopped/);
  });

  describe("native permission review", () => {
    const substantial = { prompt: "Refactor the module and update the tests.\n".repeat(8), cwd: WORK, complexity: "high" as const };

    it.each([
      ["claude", ["default", "auto", "bypassPermissions"], "auto"],
      ["codex", ["auto", "auto-review", "full-access"], "auto-review"],
      // Without the automatic review Codex stays supervised, never on a mode that stops asking.
      ["codex", ["auto", "full-access"], "auto"],
      ["codex", ["full-access"], undefined],
      // The same id in another provider may mean something else.
      ["other", ["auto", "auto-review"], undefined],
    ])("starts a %s writer offering %j with %s", async (id, modes, expected) => {
      asProvider(id, ...modes);
      await manager.submit(substantial);
      expect(port.created[0].modeId).toBe(expected);
    });

    it("never selects a mode that skips permission prompts", async () => {
      asProvider("claude", "default", "bypassPermissions", "full-access");
      await manager.submit(substantial);
      expect(port.created[0].modeId).toBeUndefined();
    });

    it("leaves the mode alone when the setting is off, in the user's checkout, and for readers", async () => {
      asProvider("codex", "auto", "auto-review");
      settings = { ...settings, nativePermissionReview: false };
      await manager.submit(substantial);
      settings = { ...settings, nativePermissionReview: true };
      await manager.submit({ prompt: "Reply with exactly the words: ok.", cwd: WORK });
      await manager.submit({ ...substantial, role: "reviewer", capability: "review" });
      expect(port.created.map(entry => entry.modeId)).toEqual([undefined, undefined, undefined]);
    });
  });
});
