import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttemptJournal } from "../server/attempt-journal";
import type { GitDelivery } from "../server/git-delivery";
import type { ProviderExhaustion } from "../server/provider-exhaustion";
import { RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput, type RunManagerDeps } from "../server/run-manager";
import { VersionedStore } from "../server/store";
import { coordinatorPreview } from "../shared/coordination";
import { normalizeProjectKey } from "../shared/project-key";
import type { ProviderCatalogData } from "../shared/providers";
import { runRecord, runsState, type RunGitPlan } from "../shared/runs";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";

const WORK = "/work/repo";
const SHA = "a".repeat(40);
const provider = (id: string, modes: string[] = []): ProviderCatalogData["providers"][number] => ({
  id, label: id, status: "ready", enabled: true, source: "builtin", modes: modes.map(mode => ({ id: mode, label: mode })),
  models: [{ id: `${id}-model`, label: id, isDefault: true, selectable: true, thinkingOptions: [] }],
});

class Port implements AgentPort {
  created: CreateAgentInput[] = [];
  worktrees = 0;
  fail = false;
  /** Sessions the provider reports on each read, in order; the last one stays. */
  sessions: string[] = [];
  /** Runs while the creating request is still open, as an agent whose first turn has already begun would. */
  opening?: (agentId: string) => Promise<void> | void;
  async create(input: CreateAgentInput) {
    if (this.fail) throw Object.assign(new Error("create failed"), { name: "DaemonRpcError" });
    this.created.push(input);
    await this.opening?.(`agent-${this.created.length}`);
    return { id: `agent-${this.created.length}` };
  }
  async snapshot(id: string): Promise<AgentSnapshot> {
    return { id, provider: "alpha", model: "alpha-model", sessionId: (this.sessions.length > 1 ? this.sessions.shift() : this.sessions[0]) ?? `session-${id}`, status: "running", lastError: null, pendingPermissions: 0, archived: false, restorable: false, lastUserMessageAt: null };
  }
  async send() {}
  async stop() {}
  async lastReply() { return "finished"; }
  async recentActivity() { return ""; }
  async firstUserMessage() { return null; }
  async createWorktree() { this.worktrees++; return { cwd: "/wt/run", workspaceId: "ws-1" }; }
}

describe("starting a managed coordination", () => {
  let directory: string;
  let port: Port;
  let catalog: ProviderCatalogData;
  let settings: ZelqioSettings;
  let repository: boolean;
  let blocked: boolean;
  const plan: RunGitPlan = { repository: "r", source: WORK, baseRef: "refs/heads/main", baseSha: SHA, branch: "feat/coordination" };
  const workspaceRepository = vi.fn<GitDelivery["workspaceRepository"]>(async cwd =>
    ({ kind: "git", cwd, root: cwd, repository: plan.repository, linked: cwd !== WORK }));
  const git = {
    plan: async () => { if (blocked) throw new Error("operation in progress"); return repository ? plan : undefined; },
    workspaceRepository,
    inspectCheckout: async (cwd: string) => ({ path: cwd, isGitCheckout: true, entryCount: 1, head: SHA, baseReachable: true, registered: true, dirtyEntries: 0, claimedByOther: false }),
    baseline: async () => ({ repository: "r", head: SHA, ref: "refs/heads/main", dirty: [] }),
    requireBase: async () => undefined,
    attach: async (value: RunGitPlan, cwd: string, workspaceId: string) => ({ ...value, cwd, workspaceId }),
    describeBase: async () => ({ directory: WORK, ref: plan.baseRef, sha: SHA, uncommitted: 0, integration: null }),
    deliver: async () => ({ state: "no_changes" as const, sha: SHA }),
    retire: async () => false,
  } as unknown as GitDelivery;
  const exhaustion = { active: vi.fn(async (): Promise<Record<string, number>> => ({})), peek: vi.fn(async (): Promise<Record<string, number>> => ({})), clear: vi.fn(async () => undefined), mark: vi.fn(async () => undefined) };
  const runStore = () => new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
  const build = (overrides: Pick<RunManagerDeps, "sessionWaitMs" | "verifyCoordinationContext"> = {}) => new RunManager({
    ...overrides,
    port,
    store: runStore(),
    attempts: new AttemptJournal(directory),
    git,
    exhaustion: exhaustion as unknown as ProviderExhaustion,
    readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings,
  });
  const request = { prompt: "Review the change.", cwd: WORK, role: "orchestrator", capability: "coordinate" as const, key: "nc-1" };
  const queued = () => {
    const now = Date.now();
    const { key, ...input } = request;
    return runRecord.parse({
      ...input, delegationKey: key, id: "run-existing", status: "queued", projectKey: WORK, attempts: 0,
      complexity: null, current: null, suspended: {}, resumeAt: null, pending: null, handledError: null,
      userBaseline: null, attention: false, result: null, error: null, history: [], createdAt: now, updatedAt: now,
    });
  };

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-start-"));
    port = new Port();
    catalog = { generatedAt: "2026-12-09T00:00:00.000Z", providers: [provider("alpha", ["default", "auto"]), provider("beta")] };
    settings = { ...defaultSettings(), providers: { alpha: { use: "primary", funding: "subscription" } } };
    repository = true;
    blocked = false;
    workspaceRepository.mockClear();
    exhaustion.active.mockResolvedValue({});
    exhaustion.active.mockClear();
    exhaustion.peek.mockResolvedValue({});
    exhaustion.clear.mockClear();
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  it("gives a coordinator its own worktree even for a short goal", async () => {
    const run = await build().submit(request);
    expect(run).toMatchObject({ status: "running", role: "orchestrator", capability: "coordinate" });
    expect(port.worktrees).toBe(1);
    expect(port.created[0].cwd).toBe("/wt/run");
    expect(run.adopted).toBeUndefined();
  });

  it("plans a worktree for a legacy queued coordinator with no saved Git plan", async () => {
    const run = queued();
    await runStore().save({ runs: [run] });
    const restarted = build({ verifyCoordinationContext: true });
    await restarted.recoverAfterRestart();
    await restarted.tick();
    expect(await restarted.list()).toMatchObject([{ id: run.id, status: "running", gitPlan: { baseSha: SHA, cwd: "/wt/run" } }]);
    expect(port.worktrees).toBe(1);
    expect(port.created).toMatchObject([{ cwd: "/wt/run", workspaceId: "ws-1" }]);
  });

  it("recovers an already requested coordinator even when its path is inaccessible at restart", async () => {
    const run = queued();
    const key = `${run.id}-a1`;
    const journal = new AttemptJournal(directory);
    await journal.reserve({ key, task: run.id, attempt: 1, maxConcurrent: 1 });
    await runStore().save({ runs: [{
      ...run, status: "running", attempts: 1, pending: { kind: "create", key },
      gitPlan: { ...plan, cwd: "/wt/run", workspaceId: "ws-1" },
    }] });
    // Paseo already holds this agent under the key, but Zelqio did not get the acknowledgement.
    const recoverAgent = vi.spyOn(port, "create").mockResolvedValue({ id: "agent-existing" });
    workspaceRepository.mockResolvedValue({ kind: "inaccessible" });
    try {
      const restarted = build({ verifyCoordinationContext: true });
      await restarted.recoverAfterRestart();
      expect(workspaceRepository).not.toHaveBeenCalled();
      expect(recoverAgent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key, workspaceId: "ws-1" }));
      expect(port.worktrees).toBe(0);
      expect(await restarted.list()).toMatchObject([{ id: run.id, status: "running", pending: null, current: { agentId: "agent-existing" } }]);

      const snapshot = await port.snapshot("agent-existing");
      vi.spyOn(port, "snapshot").mockResolvedValue({ ...snapshot, status: "idle" });
      await restarted.tick();
      expect((await journal.read()).entries).toMatchObject([{ key, status: "settled", outcome: "succeeded" }]);
    } finally {
      workspaceRepository.mockReset();
    }
  });

  it("shows the base and starts from exactly the one that was shown", async () => {
    const manager = build();
    const { base } = await manager.previewCoordinator(WORK);
    expect(base).toMatchObject({ ref: plan.baseRef, sha: SHA });
    const run = await manager.submit({ ...request, base: { ref: base!.ref, sha: base!.sha } });
    expect(run).toMatchObject({ status: "running", gitPlan: { baseRef: plan.baseRef, baseSha: SHA } });
    expect(port.worktrees).toBe(1);
  });

  it.each([
    ["the branch changed", { ref: "refs/heads/other", sha: SHA }],
    ["the commit moved", { ref: "refs/heads/main", sha: "b".repeat(40) }],
  ])("stores and launches nothing when %s since the base was shown", async (_name, base) => {
    const manager = build();
    await expect(manager.submit({ ...request, base })).rejects.toThrow(/base changed/i);
    expect(await manager.list()).toEqual([]);
    expect(port.created).toHaveLength(0);
    expect(port.worktrees).toBe(0);
  });

  it("starts from a plain directory only while it is still one", async () => {
    const manager = build();
    await expect(manager.submit({ ...request, base: null })).rejects.toThrow(/base changed/i);
    repository = false;
    const run = await manager.submit({ ...request, base: null });
    expect(run.status).toBe("running");
    expect(run.gitPlan).toBeUndefined();
  });

  it("leaves no delivery pending when a pinned run ends before it launches", async () => {
    exhaustion.active.mockResolvedValue({ alpha: Date.now() + 3_600_000 });
    const manager = build();
    const ended = await manager.submit({ ...request, base: { ref: plan.baseRef, sha: SHA } });
    expect(ended).toMatchObject({ status: "failed", gitPlan: { baseSha: SHA } });
    expect(port.created).toHaveLength(0);
    await manager.tick();
    expect((await manager.list()).find(entry => entry.id === ended.id)!.delivery).toBeUndefined();
  });

  it("compares the base on the remote the project's own workflow delivers to", async () => {
    settings = { ...settings, projects: { [WORK]: { git: { workflow: "fork" }, elevatedConfirmed: false } } };
    const seen: string[] = [];
    const describe = git.describeBase;
    git.describeBase = async (cwd, workflow) => { seen.push(workflow); return describe.call(git, cwd, workflow); };
    expect(await build().previewCoordinator(WORK)).toMatchObject({ workflow: "fork" });
    git.describeBase = describe;
    expect(seen).toEqual(["fork"]);
  });

  it("records and requests nothing when the base branch is gone before the start", async () => {
    const previous = git.requireBase;
    git.requireBase = async () => { throw new Error("base_diverged"); };
    const run = await build().submit({ ...request, base: { ref: plan.baseRef, sha: SHA } });
    git.requireBase = previous;
    expect(run).toMatchObject({ status: "failed", delivery: { state: "blocked", reason: "base_diverged" } });
    expect(run.pending).toBeNull();
    expect(port.worktrees).toBe(0);
    expect(port.created).toHaveLength(0);
  });

  it("recovers a requested worktree after a restart even if the base branch is gone by then", async () => {
    const manager = build();
    const create = port.createWorktree.bind(port);
    let interrupted: Awaited<ReturnType<typeof manager.list>>[number] | undefined;
    port.createWorktree = async () => { interrupted ??= (await manager.list())[0]; return create(); };
    await manager.submit({ ...request, base: { ref: plan.baseRef, sha: SHA } });
    expect(interrupted).toMatchObject({ pending: { kind: "create" }, gitPlan: { baseSha: SHA } });
    await new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }).save({ runs: [interrupted!] });
    const asked = vi.fn(async () => { throw new Error("base_diverged"); });
    const previous = git.requireBase;
    git.requireBase = asked;
    await build().tick();
    git.requireBase = previous;
    expect(asked).not.toHaveBeenCalled();
    expect(port.worktrees).toBe(2);
    expect((await manager.list())[0]!.gitPlan).toMatchObject({ cwd: "/wt/run", workspaceId: "ws-1" });
  });

  const shown = "d".repeat(16);

  it.each([
    ["refs/remotes/origin/main", "b", shown, true],
    // The commit, the ref or the remote the caller was shown is not what the server reads now.
    ["refs/remotes/origin/main", "c", shown, false],
    ["refs/remotes/origin/other", "b", shown, false],
    ["refs/remotes/origin/main", "b", "e".repeat(16), false],
    ["refs/remotes/origin/main", "b", undefined, false],
  ])("starts from the integration branch the server reads, asked for %s at %s from %s", async (ref, letter, remote, accepted) => {
    const describe = git.describeBase;
    git.describeBase = async cwd => ({ directory: cwd, ref: "refs/heads/old/topic", sha: SHA, uncommitted: 0,
      integration: { ref: "origin/main", sha: "b".repeat(40), remote: shown, behind: 3, ahead: 0 } });
    const manager = build();
    const asked = manager.submit({ ...request, base: { ref, sha: letter.repeat(40), remote } });
    if (accepted) {
      const run = await asked;
      expect(run.gitPlan).toMatchObject({ baseRef: `refs/heads/^integration/${shown}/origin/main`, baseSha: "b".repeat(40) });
      expect((await manager.submit({ ...request, base: { ref, sha: "b".repeat(40), remote } })).id).toBe(run.id);
      await expect(manager.submit({ ...request, base: { ref, sha: "b".repeat(40), remote: "e".repeat(16) } })).rejects.toThrow(/another base/i);
      // The same commit under another ref is another request.
      for (const other of ["refs/heads/main", "refs/remotes/upstream/main"]) {
        await expect(manager.submit({ ...request, base: { ref: other, sha: "b".repeat(40), remote } })).rejects.toThrow(/another base/i);
      }
    } else {
      await expect(asked).rejects.toThrow(/base changed/i);
      expect(await manager.list()).toEqual([]);
    }
    git.describeBase = describe;
  });

  it("does not take the open branch for an integration branch of the same name the server cannot read", async () => {
    const describe = git.describeBase;
    git.describeBase = async cwd => ({ directory: cwd, ref: "refs/heads/main", sha: SHA, uncommitted: 0, integration: null });
    await expect(build().submit({ ...request, base: { ref: "refs/remotes/origin/main", sha: SHA, remote: shown } })).rejects.toThrow(/base changed/i);
    git.describeBase = describe;
  });

  it("pins a base only for a coordination", async () => {
    const manager = build();
    await expect(manager.submit({ ...request, role: "developer", capability: "implement", base: { ref: plan.baseRef, sha: SHA } }))
      .rejects.toThrow(/only a coordination/i);
    expect(await manager.list()).toEqual([]);
  });

  it("refuses a shown base when Git cannot isolate the checkout any more", async () => {
    const manager = build();
    blocked = true;
    await expect(manager.submit({ ...request, base: { ref: plan.baseRef, sha: SHA } })).rejects.toThrow(/base changed/i);
    repository = false;
    blocked = false;
    await expect(manager.submit({ ...request, base: { ref: plan.baseRef, sha: SHA } })).rejects.toThrow(/base changed/i);
    expect(await manager.list()).toEqual([]);
  });

  it("answers a repeat of an accepted request only for its own base, and never launches a second one", async () => {
    const manager = build();
    const shown = { ref: plan.baseRef, sha: SHA };
    const first = await manager.submit({ ...request, base: shown });
    expect((await manager.submit({ ...request, base: shown })).id).toBe(first.id);
    await expect(manager.submit({ ...request, base: { ref: plan.baseRef, sha: "b".repeat(40) } })).rejects.toThrow(first.id);
    await expect(manager.submit({ ...request, base: null })).rejects.toThrow(/another base/i);
    expect(port.created).toHaveLength(1);
  });

  it("answers a repeated request with the same key with the run it already created", async () => {
    const manager = build();
    const first = await manager.submit(request);
    const [second, third] = await Promise.all([manager.submit(request), manager.submit(request)]);
    expect([second.id, third.id]).toEqual([first.id, first.id]);
    expect(port.created).toHaveLength(1);
    expect(await manager.list()).toHaveLength(1);
  });

  it("returns a failed run for its key instead of creating another agent", async () => {
    const manager = build();
    port.fail = true;
    const failed = await manager.submit(request);
    expect(failed.status).toBe("failed");
    port.fail = false;
    expect((await manager.submit(request)).id).toBe(failed.id);
    expect(port.created).toHaveLength(0);
  });

  it("refuses a key that was used for another goal or project", async () => {
    const manager = build();
    await manager.submit(request);
    await expect(manager.submit({ ...request, prompt: "Another goal." })).rejects.toThrow(/key/i);
    await expect(manager.submit({ ...request, cwd: "/work/other" })).rejects.toThrow(/key/i);
    expect(port.created).toHaveLength(1);
  });

  it("previews the same coordinator that submit launches, without creating or recording anything", async () => {
    const manager = build();
    const preview = await manager.previewCoordinator(WORK);
    expect(preview).toMatchObject({
      coordinator: { provider: "alpha", model: "alpha-model" }, reasons: [], workspace: "worktree", permissions: "provider_default",
      strategy: "balanced", strategySource: "global", mode: "review_first", localExecution: "ask_per_task", extraUsage: false,
    });
    expect(port.created).toHaveLength(0);
    expect(await manager.list()).toEqual([]);
    const run = await manager.submit(request);
    expect(run.current).toMatchObject(preview.coordinator!);
  });

  it("announces the automatic review only when the coordinator will start with it", async () => {
    settings = { ...settings, providers: { codex: { use: "primary", funding: "subscription" } } };
    catalog = { ...catalog, providers: [provider("codex", ["auto", "auto-review", "full-access"])] };
    expect(await build().previewCoordinator(WORK)).toMatchObject({ permissions: "native_review" });
    await build().submit(request);
    expect(port.created[0]!.modeId).toBe("auto-review");
    catalog = { ...catalog, providers: [provider("codex", ["auto", "full-access"])] };
    expect(await build().previewCoordinator(WORK)).toMatchObject({ permissions: "supervised" });
    await build().submit({ ...request, key: "nc-2", prompt: "Another goal." });
    expect(port.created.at(-1)!.modeId).toBe("auto");
  });

  it("says why there is no eligible coordinator", async () => {
    settings = { ...settings, providers: { alpha: { use: "off", funding: "subscription" } } };
    const preview = await build().previewCoordinator(WORK);
    expect(preview.coordinator).toBeNull();
    expect(preview.reasons).toContain("provider_off");
  });

  it("predicts a plain directory and a checkout that cannot be isolated", async () => {
    repository = false;
    expect(await build().previewCoordinator(WORK)).toMatchObject({ workspace: "directory", permissions: "provider_default", base: null });
    blocked = true;
    expect(await build().previewCoordinator(WORK)).toMatchObject({ workspace: "blocked", base: null });
  });

  it("never clears or prunes a remembered provider limit while previewing", async () => {
    exhaustion.peek.mockResolvedValue({ alpha: 0 });
    const preview = await new RunManager({
      port,
      store: new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(directory), git, exhaustion: exhaustion as unknown as ProviderExhaustion,
      readCatalog: async () => catalog, readSettings: async () => settings,
      readUsage: async () => ({ status: "available", reports: [{ sourceId: "alpha", status: "available", fetchedAt: new Date().toISOString(),
        windows: [{ id: "session", status: "fresh", remainingPct: 90, resetsAt: null, durationSeconds: null }] }] }),
    }).previewCoordinator(WORK);
    expect(preview.coordinator).toMatchObject({ provider: "alpha" });
    expect(exhaustion.clear).not.toHaveBeenCalled();
    // `active` drops expired records from the file.
    expect(exhaustion.active).not.toHaveBeenCalled();
  });

  it("records the coordinator's session as part of the launch, without waiting for a tick", async () => {
    const manager = build();
    const run = await manager.submit(request);
    await manager.sessionBound(run.current!.agentId);
    expect((await manager.authority(run.current!.agentId)).verdict).toEqual({ status: "authoritative", epoch: 1 });
  });

  it("has recorded the real session, never the stand-in id, by the time the launch ends", async () => {
    port.sessions = ["agent:agent-1", "agent:agent-1", "thread-9"];
    const manager = build();
    const run = await manager.submit(request);
    expect((await manager.list()).find(entry => entry.id === run.id)!.current!.sessionId).toBe("thread-9");
  });

  it("answers a check that arrives while the creating request is still open", async () => {
    const manager = build();
    let check: Promise<unknown> | undefined;
    port.opening = agentId => { check = manager.sessionBound(agentId).then(() => manager.authority(agentId)); };
    await manager.submit(request);
    expect(await check).toMatchObject({ verdict: { status: "authoritative", epoch: 1 } });
  });

  it("never blocks a check for good when the creating request waits for that check", async () => {
    const manager = build({ sessionWaitMs: 100 });
    port.opening = agentId => manager.sessionBound(agentId);
    expect((await manager.submit(request)).status).toBe("running");
  });

  it("does not make a bound coordinator wait for another launch", async () => {
    const manager = build();
    const first = await manager.submit(request);
    await manager.sessionBound(first.current!.agentId);
    let release = () => {};
    port.opening = () => new Promise<void>(resolve => { release = resolve; });
    const second = manager.submit({ ...request, prompt: "Another goal.", key: "nc-2" });
    await vi.waitFor(() => expect(port.created).toHaveLength(2));
    await manager.sessionBound(first.current!.agentId);
    release();
    await second;
  });

  it("records the session before any operation queued after the launch, however long that operation takes", async () => {
    port.sessions = ["agent:agent-1", "thread-9"];
    const manager = build();
    const submitting = manager.submit(request);
    let release = () => {};
    const busy = manager.maintain(() => new Promise<void>(resolve => { release = resolve; }));
    await submitting;
    await manager.sessionBound("agent-1");
    expect((await manager.authority("agent-1")).verdict).toEqual({ status: "authoritative", epoch: 1 });
    release();
    await busy;
  });

  it("refuses a request key reused for another kind of work", async () => {
    const manager = build();
    await manager.submit(request);
    for (const change of [{ role: "developer" }, { capability: "implement" as const }, { strategy: "economy" as const }]) {
      await expect(manager.submit({ ...request, ...change })).rejects.toMatchObject({ code: "invalid_input" });
    }
  });

  it("applies the project's settings to a start in one of its workspaces", async () => {
    const projectKey = normalizeProjectKey(WORK);
    settings = { ...settings, projects: { [projectKey]: { strategy: "economy", elevatedConfirmed: false } } };
    const manager = build();
    expect(await manager.previewCoordinator("/work/trees/topic", undefined, projectKey)).toMatchObject({ strategy: "economy", strategySource: "project" });
    // By its directory alone the workspace would be an unknown project.
    expect(await manager.previewCoordinator("/work/trees/topic")).toMatchObject({ strategySource: "global" });
    expect(await manager.submit({ ...request, cwd: "/work/trees/topic", projectKey })).toMatchObject({ projectKey, cwd: "/work/trees/topic" });
  });

  it.each([
    ["denied", "per_project", "denied", "remote_denied_above"],
    ["denied", undefined, "denied", undefined],
    ["per_project", "denied", "denied", undefined],
    ["per_project", "per_project", "per_project", undefined],
  ] as const)("previews remote authorization for global %s and project %s", async (global, project, value, note) => {
    const projectKey = normalizeProjectKey(WORK);
    settings = { ...settings, remoteAuthorization: global,
      projects: { [projectKey]: { remoteAuthorization: project, elevatedConfirmed: false } } };
    const preview = coordinatorPreview.parse(await build().previewCoordinator("/work/trees/topic", undefined, projectKey));
    expect(preview.remoteAuthorization).toBe(value);
    expect(preview.remoteAuthorizationNote).toBe(note);
  });

  it("previews with the sources of the request that asks, not the ones launches use", async () => {
    settings = { ...defaultSettings(), providers: { gamma: { use: "primary", funding: "subscription" } } };
    const preview = await build().previewCoordinator(WORK, {
      readCatalog: async () => ({ generatedAt: "2026-12-09T00:00:00.000Z", providers: [provider("gamma")] }),
      readUsage: async () => null,
    });
    expect(preview.coordinator).toMatchObject({ provider: "gamma" });
  });
});
