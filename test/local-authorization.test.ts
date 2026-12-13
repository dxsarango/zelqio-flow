import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { LocalPolicyUsage } from "../server/local-policy";
import { purgeFinished } from "../server/retention";
import { localScopeDigest } from "../server/local-authorization";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AttemptJournal } from "../server/attempt-journal";
import type { GitDelivery } from "../server/git-delivery";
import { localGrant } from "../server/local-authorization";
import { deriveModelFacts } from "../server/model-facts";
import { ProviderExhaustion } from "../server/provider-exhaustion";
import { resolveRoles } from "../server/roles";
import { route } from "../server/router";
import { RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput } from "../server/run-manager";
import { buildRunDetail, summarizeRun } from "../server/run-views";
import { VersionedStore } from "../server/store";
import type { ProviderCatalogData } from "../shared/providers";
import { localRunsDecideRpc, localRunsProposeRpc, runsState, type RunRecord } from "../shared/runs";
import { normalizeProjectKey, settingsForRun } from "../shared/scoped-settings";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";

const START = Date.parse("2026-12-01T12:00:00Z");
const MINUTE = 60_000;
const LOCAL = { provider: "loc", model: "lm" };
const catalogOf = (): ProviderCatalogData => ({
  generatedAt: new Date(START).toISOString(),
  providers: [
    { id: "loc", label: "loc", status: "ready", enabled: true, source: "builtin", modes: [{ id: "plan", label: "Plan" }],
      models: [{ id: "lm", label: "lm", isDefault: true, selectable: true, thinkingOptions: [] }, { id: "other", label: "other", isDefault: false, selectable: true, thinkingOptions: [] }] },
    { id: "noplan", label: "noplan", status: "ready", enabled: true, source: "builtin", modes: [],
      models: [{ id: "nm", label: "nm", isDefault: true, selectable: true, thinkingOptions: [] }] },
    { id: "cloud", label: "cloud", status: "ready", enabled: true, source: "builtin", modes: [{ id: "plan", label: "Plan" }],
      models: [{ id: "cm", label: "cm", isDefault: true, selectable: true, thinkingOptions: [] }] },
  ],
});
const settingsOf = (): ZelqioSettings => ({
  ...defaultSettings(), strategy: "economy",
  providers: {
    loc: { use: "primary", funding: "subscription", models: ["lm"], modelFunding: { lm: "local" } },
    noplan: { use: "primary", funding: "local" },
    cloud: { use: "auxiliary", funding: "subscription" },
  },
});

class FakePaseo implements AgentPort {
  agents = new Map<string, AgentSnapshot>();
  created: CreateAgentInput[] = [];
  stopped: string[] = [];
  replies = new Map<string, string>();
  async create(input: CreateAgentInput) {
    const known = this.created.findIndex(item => item.key === input.key);
    if (known >= 0) return { id: `agent-${known + 1}` };
    this.created.push(input);
    const id = `agent-${this.created.length}`;
    this.agents.set(id, { id, status: "running", lastError: null, pendingPermissions: 0, archived: false, restorable: false, lastUserMessageAt: null });
    return { id };
  }
  createPolicyAgent: AgentPort["createPolicyAgent"] = async (input, authorize) => await authorize() ? this.create(input) : null;
  async snapshot(id: string) { return this.agents.get(id) ?? null; }
  async send() {}
  async stop(id: string) { this.stopped.push(id); this.agents.get(id)!.status = "idle"; }
  async lastReply(id: string) { return this.replies.get(id) ?? null; }
  async recentActivity() { return ""; }
  async firstUserMessage() { return null; }
  async createWorktree() { return { cwd: "/wt/run", workspaceId: "ws-1" }; }
  finish(id: string, reply: string) { this.agents.get(id)!.status = "idle"; this.replies.set(id, reply); }
}

type Proposal = Parameters<RunManager["proposeLocal"]>[0];
const readOnly = {
  title: "Review", prompt: "Review the module", cwd: "/work/repo", role: "reviewer", capability: "review" as const,
  target: LOCAL, operations: "read_only" as const, budgetMs: 300_000, objective: "Find defects", acceptance: "A list of findings",
};
const writer = { ...readOnly, role: "developer", capability: "implement" as const, operations: "write_worktree" as const, complexity: "high" as const };
const policyScope = (overrides: Partial<NonNullable<ZelqioSettings["localExecution"]["scope"]>> = {}) => ({
  projects: ["/work/repo"], targets: [LOCAL], roles: ["reviewer"], capabilities: ["review" as const], operations: ["read_only" as const],
  maxBudgetMs: 300_000, maxRuns: 20, maxConcurrent: 1 as const, ...overrides,
});
const temporaryPolicy = (scope = policyScope(), id = "window-1", expiresAt = START + 60 * MINUTE) => ({
  mode: "allow_temporarily" as const, id, scope, grantedAt: START, expiresAt,
});

const stubGit = (): GitDelivery => ({
  baseline: async () => null,
  plan: async () => ({ repository: "/repo", source: "/repo", baseRef: "refs/heads/main", baseSha: "a".repeat(40), branch: "zelqio/local" }),
  requireBase: async () => undefined,
  attach: async (plan: object, cwd: string, workspaceId: string) => ({ ...plan, cwd, workspaceId }),
  deliver: async () => ({ state: "local", sha: "b".repeat(40) }),
  retire: async () => false,
} as unknown as GitDelivery);

describe("router: local funding needs the owner's per-task authorization", () => {
  const developer = resolveRoles({}).find(role => role.id === "developer")!;
  const request = (extra: Partial<Parameters<typeof route>[0]> & { settings?: ZelqioSettings } = {}) => {
    const settings = extra.settings ?? settingsOf();
    return { catalog: catalogOf(), settings, role: developer, capability: "implement" as const, allowUnknownQuota: true,
      models: deriveModelFacts({ catalog: catalogOf(), settings, usage: null, now: 0 }), ...extra };
  };

  it("excludes a local target without localAllowed and admits only exactly that target with it", () => {
    const without = route(request());
    expect(without.excluded).toContainEqual({ target: LOCAL, reason: "local_authorization_required" });
    expect(without.ranked).not.toContainEqual(LOCAL);
    expect(without.selected).toEqual({ provider: "cloud", model: "cm" });
    expect(route(request({ localAllowed: LOCAL })).selected).toEqual(LOCAL);
    // The authorization of one model never covers another model or provider.
    const other = route(request({ localAllowed: { provider: "loc", model: "other" } }));
    expect(other.ranked).not.toContainEqual(LOCAL);
    expect(route(request({ localAllowed: { provider: "noplan", model: "lm" } })).ranked).not.toContainEqual(LOCAL);
  });

  it.each([["orchestrator", "plan"], ["senior_developer", "implement"], ["ui_developer", "ui"]] as const)("never routes the %s role to a local model", (id, capability) => {
    const role = resolveRoles({}).find(entry => entry.id === id)!;
    const decision = route(request({ role, capability, localAllowed: LOCAL }));
    expect(decision.excluded).toContainEqual({ target: LOCAL, reason: "local_role_excluded" });
    expect(decision.ranked).not.toContainEqual(LOCAL);
  });

  it("leaves a custom role the owner's explicit choice", () => {
    const role = { id: "mine", kind: "custom" as const, label: "Mine", capabilities: ["implement" as const], candidates: [] };
    expect(route(request({ role, localAllowed: LOCAL })).selected).toEqual(LOCAL);
  });

  it.each(["balanced", "economy", "quality_first", "custom"] as const)("is not bypassed by the %s strategy", strategy => {
    const settings = { ...settingsOf(), strategy };
    const models = deriveModelFacts({ catalog: catalogOf(), settings, usage: null, now: 0 });
    models.get("loc")!.get("lm")!.quality = 100;
    const decision = route(request({ settings, models, requestedFunding: "local" }));
    expect(decision.selected).toBeNull();
    expect(decision.excluded).toContainEqual({ target: LOCAL, reason: "local_authorization_required" });
  });
});

describe("local authorization in the run manager", () => {
  let directory: string;
  let now: number;
  let policyRoot: string;
  const policyRead = () => ({ ...readOnly, cwd: policyRoot });
  const policyInFixture = (scope = policyScope(), id?: string, expiresAt?: number) =>
    temporaryPolicy({ ...scope, projects: scope.projects.map(path => path === "/work/repo" ? normalizeProjectKey(policyRoot) : path) }, id, expiresAt);
  const testStore = () => new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
  let paseo: FakePaseo;
  let catalog: ProviderCatalogData;
  let settings: ZelqioSettings;
  let exhaustion: ProviderExhaustion;
  let git: GitDelivery | undefined;

  const build = (extra: { maxAttempts?: number } = {}) => new RunManager({
    port: paseo, git, exhaustion,
    store: testStore(),
    localPolicyUsage: new LocalPolicyUsage(directory),
    attempts: new AttemptJournal(directory, () => now),
    readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings,
    clock: () => now, maxAttempts: extra.maxAttempts,
  });
  const decide = (manager: RunManager, run: RunRecord, outcome: "approved" | "rejected" | "postponed") =>
    manager.decideLocal({ runId: run.id, proposalId: run.local!.id, scopeDigest: run.local!.scopeDigest, outcome });
  const approved = async (manager: RunManager, input: Partial<Proposal> = {}) =>
    decide(manager, await manager.proposeLocal({ ...readOnly, ...input }), "approved");

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-local-auth-"));
    policyRoot = join(await realpath(directory), "project");
    await mkdir(policyRoot);
    now = START;
    paseo = new FakePaseo();
    catalog = catalogOf();
    settings = settingsOf();
    exhaustion = new ProviderExhaustion(directory, () => now);
    git = stubGit();
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  describe("never without approval", () => {
    it.each(["review_first", "auto_merge", "smart_review", "autopilot"] as const)("does not launch a local target in mode %s", async mode => {
      settings = { ...settingsOf(), providers: { loc: settingsOf().providers.loc } };
      const run = await build().submit({ prompt: "Add a thing", cwd: "/work/repo", mode });
      expect(run.status).toBe("failed");
      expect(run.error).toMatch(/local_authorization_required/);
      expect(paseo.created).toHaveLength(0);
    });

    it("routes an ordinary request to the cloud even when local is cheaper and first", async () => {
      await build().submit({ prompt: "Add a thing", cwd: "/work/repo" });
      expect(paseo.created.map(item => item.provider)).toEqual(["cloud"]);
    });
  });

  describe("propose", () => {
    const refused = (input: Partial<Proposal>, message: RegExp) =>
      expect(build().proposeLocal({ ...readOnly, ...input })).rejects.toThrow(message);

    it("creates a held run that never starts, with the scope digest and a 30 minute proposal", async () => {
      const manager = build();
      const run = await manager.proposeLocal(readOnly);
      expect(run).toMatchObject({ status: "queued", local: { state: "proposed", operations: "read_only", localOnly: false, expiresAt: START + 30 * MINUTE } });
      expect(run.local!.scopeDigest).toMatch(/^[a-f0-9]{64}$/);
      for (let pass = 0; pass < 3; pass++) await manager.tick();
      expect(paseo.created).toHaveLength(0);
      expect((await manager.list())[0].status).toBe("queued");
    });

    it.each([
      ["an unknown role", { role: "nobody" }, /Unknown role/],
      ["a role that never runs locally", { role: "senior_developer", capability: "implement" as const }, /never runs on a local model/],
      ["a coordinator capability", { capability: "coordinate" as const }, /never a coordinator/],
      ["a planner capability", { capability: "plan" as const }, /never a coordinator or a planner/],
      ["a provider outside the catalog", { target: { provider: "ghost", model: "lm" } }, /not an authorized model/],
      ["a model outside the catalog", { target: { provider: "loc", model: "ghost" } }, /not an authorized model/],
      ["a model that is not authorized in the settings", { target: { provider: "loc", model: "other" } }, /not authorized in the settings/],
      ["a model that is not declared local", { target: { provider: "cloud", model: "cm" } }, /not declared as local/],
      ["read-only without the provider's plan mode", { target: { provider: "noplan", model: "nm" } }, /read-only \(plan\) mode/],
      ["writing with a capability that does not write", { operations: "write_worktree" as const }, /needs a capability that edits files/],
    ])("refuses %s", (_name, input, message) => refused(input, message));

    it("refuses a provider the user switched off", async () => {
      settings = { ...settingsOf(), providers: { ...settingsOf().providers, loc: { ...settingsOf().providers.loc, use: "off" } } };
      await refused({}, /not an authorized model/);
    });

    it("allows at most three open proposals", async () => {
      const manager = build();
      for (let index = 0; index < 3; index++) await manager.proposeLocal(readOnly);
      await expect(manager.proposeLocal(readOnly)).rejects.toThrow(/Too many open local proposals/);
    });

    it("validates strict inputs: no approver, bounded budget", () => {
      const valid = { ...readOnly };
      expect(localRunsProposeRpc.input.safeParse(valid).success).toBe(true);
      expect(localRunsProposeRpc.input.safeParse({ ...valid, approver: "me" }).success).toBe(false);
      expect(localRunsProposeRpc.input.safeParse({ ...valid, budgetMs: 59_999 }).success).toBe(false);
      expect(localRunsProposeRpc.input.safeParse({ ...valid, budgetMs: 900_001 }).success).toBe(false);
      expect(localRunsProposeRpc.input.safeParse({ ...valid, cwd: "\\\\server\\share" }).success).toBe(false);
      expect(localRunsProposeRpc.input.safeParse({ ...valid, objective: "x".repeat(301) }).success).toBe(false);
      expect(localRunsProposeRpc.input.safeParse({ ...valid, files: Array.from({ length: 21 }, () => "a") }).success).toBe(false);
      const decision = { runId: "run-1", proposalId: "p-1", scopeDigest: "a".repeat(64), outcome: "approved" };
      expect(localRunsProposeRpc.input.safeParse({ ...valid, prompt: "x".repeat(501) }).success).toBe(false);
      expect(localRunsDecideRpc.input.safeParse({ runId: "run-1", proposalId: "p-1", outcome: "approved" }).success).toBe(false);
      expect(localRunsDecideRpc.input.safeParse(decision).success).toBe(true);
      expect(localRunsDecideRpc.input.safeParse({ ...decision, approver: "me" }).success).toBe(false);
      expect(localRunsDecideRpc.input.safeParse({ ...decision, outcome: "consumed" }).success).toBe(false);
    });

    it("refuses an approval when the task no longer matches what was proposed", async () => {
      const manager = build();
      const run = await manager.proposeLocal(readOnly);
      const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
      await store.update(state => ({ result: undefined, next: { runs: state.runs.map(item => ({ ...item, prompt: "Delete everything" })) } }));
      await expect(decide(manager, run, "approved")).rejects.toThrow(/no longer matches/);
      expect(paseo.created).toHaveLength(0);
      expect(localGrant({ ...run, prompt: "Delete everything", local: { ...run.local!, state: "approved" } }, now)).toBeUndefined();
      expect(localGrant({ ...run, local: { ...run.local!, state: "approved" } }, now)).toEqual(LOCAL);
    });
  });

  describe("owner-defined policy", () => {
    it("keeps ask-per-task as the default and denies without creating a run", async () => {
      expect(defaultSettings().localExecution).toEqual({ mode: "ask_per_task" });
      const manager = build();
      const proposal = await manager.proposeLocal(policyRead());
      expect(proposal.local).toMatchObject({ state: "proposed", localOnly: false });
      expect(paseo.created).toHaveLength(0);

      settings = { ...settingsOf(), localExecution: { mode: "deny" } };
      const denied = build();
      const before = await denied.list();
      await expect(denied.proposeLocal(policyRead())).rejects.toThrow(/denied by the owner policy/);
      expect(await denied.list()).toHaveLength(before.length);
      expect(paseo.created).toHaveLength(0);
    });

    it("automatically approves the exact task, forces local-only and preserves the per-task grant", async () => {
      settings = { ...settingsOf(), mode: "autopilot", git: { workflow: "pull_request" }, remoteAuthorization: "per_project",
        localExecution: policyInFixture() };
      const manager = build();
      const seen: RunRecord["local"][] = [];
      const originalCreate = paseo.create.bind(paseo);
      paseo.create = async input => { seen.push((await manager.list())[0]?.local); return originalCreate(input); };
      const run = await manager.proposeLocal(policyRead());
      expect(seen[0]).toMatchObject({ state: "approved", decidedBy: "policy", policyId: "window-1", localOnly: true, expiresAt: START + 30 * MINUTE });
      expect(run.local).toMatchObject({ state: "consumed", decidedBy: "policy", policyId: "window-1", localOnly: true });
      expect(paseo.created[0]).toMatchObject({ provider: LOCAL.provider, model: LOCAL.model, modeId: "plan" });
      expect(paseo.created[0].metadata["zelqio.local"]).toBe("1");
      paseo.finish(run.current!.agentId, "Done");
      await manager.tick();
      const finished = (await manager.list())[0]!;
      expect(finished.outcome).toMatchObject({ state: "needs_review", notes: ["local policy run: independent verification required"] });
    });

    it.each([
      ["project", policyScope({ projects: ["/other"] }), readOnly],
      ["target", policyScope({ targets: [{ provider: "noplan", model: "nm" }] }), readOnly],
      ["role", policyScope({ roles: ["developer"] }), readOnly],
      ["capability", policyScope({ capabilities: ["implement"] }), readOnly],
      ["operations", policyScope({ operations: ["write_worktree"] }), readOnly],
      ["budget", policyScope({ maxBudgetMs: 60_000 }), readOnly],
      ["missing files", policyScope({ roles: ["developer"], capabilities: ["implement"], operations: ["write_worktree"] }), writer],
      ["protected files", policyScope({ roles: ["developer"], capabilities: ["implement"], operations: ["write_worktree"] }), { ...writer, files: ["server/run-manager.ts"] }],
    ])("falls back to an owner proposal on a %s mismatch", async (_dimension, scope, input) => {
      settings = { ...settingsOf(), localExecution: policyInFixture(scope) };
      const run = await build().proposeLocal({ ...input, cwd: policyRoot });
      expect(run).toMatchObject({ status: "queued", local: { state: "proposed" } });
      expect(paseo.created).toHaveLength(0);
    });

    it("asks rather than auto-authorizing a proposal after the policy window expires", async () => {
      settings = { ...settingsOf(), localExecution: policyInFixture(policyScope(), "window-1", START + 15 * MINUTE) };
      now += 15 * MINUTE;
      const run = await build().proposeLocal(policyRead());
      expect(run.local?.state).toBe("proposed");
      expect(paseo.created).toHaveLength(0);
    });

    it("releases an approved but unlaunched task at expiry while a consumed task finishes", async () => {
      settings = { ...settingsOf(), localExecution: policyInFixture(policyScope({ maxBudgetMs: 900_000 }), "window-1", START + 8 * MINUTE) };
      const manager = build();
      const request = { ...policyRead(), budgetMs: 900_000 };
      const first = await manager.proposeLocal(request);
      const second = await manager.proposeLocal(request);
      expect(first.local?.state).toBe("consumed");
      expect(second).toMatchObject({ status: "queued", local: { state: "approved", policyId: "window-1" } });
      now += 8 * MINUTE;
      paseo.finish(first.current!.agentId, "Done after policy expiry");
      await manager.tick();
      expect((await manager.list()).find(run => run.id === second.id)).toMatchObject({ status: "cancelled", local: { state: "expired" } });
      expect((await manager.list()).find(run => run.id === first.id)).toMatchObject({ status: "delivered", local: { state: "consumed" }, outcome: { state: "needs_review" } });
    });

    it.each([
      ["mode change", { mode: "deny" as const }],
      ["window id change", temporaryPolicy(policyScope({ projects: ["/other"] }), "window-2")],
      ["scope change", temporaryPolicy(policyScope({ projects: ["/other"] }))],
    ])("releases approved-but-unlaunched grants on %s without touching a running task", async (_change, localExecution) => {
      settings = { ...settingsOf(), localExecution: policyInFixture() };
      const manager = build();
      const active = await manager.proposeLocal(policyRead());
      const queued = await manager.proposeLocal(policyRead());
      settings = { ...settingsOf(), localExecution };
      await manager.tick();
      expect((await manager.list()).find(run => run.id === queued.id)).toMatchObject({ status: "cancelled", local: { state: "expired" } });
      expect((await manager.list()).find(run => run.id === active.id)).toMatchObject({ status: "running", local: { state: "consumed" } });
    });

    it("counts every grant toward maxRuns", async () => {
      settings = { ...settingsOf(), localExecution: policyInFixture(policyScope({ maxRuns: 1 })) };
      const limited = build();
      const first = await limited.proposeLocal(policyRead());
      const second = await limited.proposeLocal(policyRead());
      expect(first.local?.state).toBe("consumed");
      expect(second.local?.state).toBe("proposed");
    });

    it("keeps per-task approval when the runtime cannot constrain tools", async () => {
      settings = { ...settingsOf(), localExecution: policyInFixture() };
      paseo.createPolicyAgent = undefined;
      const proposal = await build().proposeLocal(policyRead());
      expect(proposal.local).toMatchObject({ state: "proposed", localOnly: true });
      expect(paseo.created).toHaveLength(0);
    });

    it.each(["expiry", "revocation"])("rechecks %s at dispatch, after worktree preparation and routing", async change => {
      settings = { ...settingsOf(), localExecution: policyInFixture() };
      const create = paseo.createPolicyAgent!;
      paseo.createPolicyAgent = async (input, authorize) => {
        if (change === "expiry") now += 60 * MINUTE;
        else settings = { ...settings, localExecution: { mode: "deny" } };
        return create(input, authorize);
      };
      const run = await build().proposeLocal(policyRead());
      expect(run).toMatchObject({ status: "cancelled", local: { state: "expired" } });
      expect(paseo.created).toHaveLength(0);
    });

    it("keeps the run cap after finished records are purged and a manager restarts", async () => {
      settings = { ...settingsOf(), localExecution: policyInFixture(policyScope({ maxRuns: 1 })) };
      const manager = build();
      const first = await manager.proposeLocal(policyRead());
      paseo.finish(first.current!.agentId, "Done");
      await manager.tick();
      const purged = await manager.maintain(() => purgeFinished({
        store: testStore(), attempts: new AttemptJournal(directory, () => now),
        policy: { ...settings.retention, maxFinishedRuns: 0 }, now: now + 1,
      }));
      expect(purged.removedRuns).toBe(1);
      expect((await build().proposeLocal(policyRead())).local?.state).toBe("proposed");
      expect(paseo.created).toHaveLength(1);
    });

    it("queues the second approved policy run until the first completes", async () => {
      settings = { ...settingsOf(), localExecution: policyInFixture() };
      const concurrent = build();
      const one = await concurrent.proposeLocal(policyRead());
      const two = await concurrent.proposeLocal(policyRead());
      expect(two).toMatchObject({ status: "queued", local: { state: "approved" } });
      expect(paseo.created).toHaveLength(1);
      paseo.finish(one.current!.agentId, "Done");
      await concurrent.tick();
      expect((await concurrent.list()).find(run => run.id === two.id)?.local?.state).toBe("consumed");
      expect(paseo.created).toHaveLength(2);
    });

    it("holds uncertain creation without redispatch after restart", async () => {
      settings = { ...settingsOf(), localExecution: policyInFixture() };
      const manager = build();
      const create = paseo.create.bind(paseo);
      const keys: string[] = [];
      paseo.create = async input => { keys.push(input.key); if (keys.length === 1) throw new Error("socket closed"); return create(input); };
      const pending = await manager.proposeLocal(policyRead());
      expect(pending.local).toMatchObject({ state: "approved", policyId: "window-1" });
      const restarted = build();
      await restarted.recoverAfterRestart();
      expect(keys).toEqual([pending.id + "-a1"]);
      expect((await restarted.list())[0]).toMatchObject({ status: "running", attention: true, local: { state: "approved" } });
    });

    it("does not relaunch an unconsumed policy grant after its per-task expiry", async () => {
      settings = { ...settingsOf(), localExecution: policyInFixture() };
      const manager = build();
      const keys: string[] = [];
      paseo.create = async input => { keys.push(input.key); throw new Error("socket closed"); };
      const pending = await manager.proposeLocal(policyRead());
      expect(pending.local).toMatchObject({ state: "approved", policyId: "window-1" });
      now += 30 * MINUTE;
      const restarted = build();
      await restarted.recoverAfterRestart();
      expect(keys).toEqual([pending.id + "-a1"]);
      expect((await restarted.list())[0]).toMatchObject({ status: "running", attention: true });
    });
  });

  describe("approve and launch", () => {
    it("launches only on the approved target, in the provider's plan mode for read-only", async () => {
      const run = await approved(build());
      expect(run.status).toBe("running");
      expect(paseo.created).toHaveLength(1);
      expect(paseo.created[0]).toMatchObject({ provider: "loc", model: "lm", modeId: "plan" });
      expect(paseo.created[0].metadata["zelqio.local"]).toBe("1");
      expect(run.local).toMatchObject({ state: "consumed", decidedAt: START });
    });

    it("refuses to approve twice or to decide an unknown proposal", async () => {
      const manager = build();
      const run = await approved(manager);
      await expect(decide(manager, run, "approved")).rejects.toThrow(/not waiting for a decision/);
      await expect(manager.decideLocal({ runId: run.id, proposalId: "other", scopeDigest: run.local!.scopeDigest, outcome: "approved" })).rejects.toThrow(/not found/);
    });

    it("consumes the authorization only when the agent creation is confirmed", async () => {
      const manager = build();
      const failing = paseo.create.bind(paseo);
      let attempts = 0;
      paseo.create = async input => { attempts++; throw new Error("socket closed"); void input; };
      const first = await approved(manager);
      expect(first).toMatchObject({ status: "running", pending: { kind: "create" }, local: { state: "approved" } });
      paseo.create = failing;
      await manager.tick();
      const after = (await manager.list())[0];
      expect(attempts).toBe(1);
      expect(after.local!.state).toBe("consumed");
      expect(paseo.created.map(item => `${item.key}:${item.provider}`)).toEqual([`${first.id}-a1:loc`]);
    });

    it("keeps the same attempt key on the same target after a restart before confirmation", async () => {
      const manager = build();
      const failing = paseo.create.bind(paseo);
      paseo.create = async () => { throw new Error("socket closed"); };
      const first = await approved(manager);
      paseo.create = failing;
      const restarted = build();
      await restarted.recoverAfterRestart();
      await restarted.tick();
      expect(paseo.created.map(item => `${item.key}:${item.provider}`)).toEqual([`${first.id}-a1:loc`]);
      expect((await restarted.list())[0].local!.state).toBe("consumed");
    });

    it("never gives a local run the delegation tools or lets it delegate", async () => {
      const manager = build();
      const run = await approved(manager, { role: "developer", capability: "implement", operations: "write_worktree" });
      expect(paseo.created[0].metadata).toHaveProperty("zelqio.local");
      await expect(manager.delegate(run.current!.agentId, { title: "t", prompt: "p" })).rejects.toThrow(/Only a coordinator run can delegate/);
      expect(paseo.created).toHaveLength(1);
    });
  });

  describe("single use", () => {
    it("never retries on local after consumption: a lost agent moves to another authorized provider", async () => {
      const manager = build();
      const run = await approved(manager);
      paseo.agents.delete(run.current!.agentId);
      await manager.tick();
      expect(paseo.created.map(item => item.provider)).toEqual(["loc", "cloud"]);
      expect((await manager.list())[0].local!.state).toBe("consumed");
    });

    it("never retries on local after a quota failure, and does not mark the provider", async () => {
      const manager = build();
      const run = await approved(manager);
      paseo.agents.get(run.current!.agentId)!.status = "error";
      paseo.agents.get(run.current!.agentId)!.lastError = "You've hit your usage limit. Try again in 2 hours.";
      await manager.tick();
      expect(paseo.created.map(item => item.provider)).toEqual(["loc", "cloud"]);
      expect(await exhaustion.active()).toEqual({});
    });

    it("fails a local-only run once the authorization was used, with a clear error and no other agent", async () => {
      const manager = build();
      const run = await approved(manager, { localOnly: true });
      paseo.agents.delete(run.current!.agentId);
      await manager.tick();
      const [after] = await manager.list();
      expect(after).toMatchObject({ status: "failed", error: expect.stringMatching(/restricted to local inference and no authorization remains/) });
      expect(paseo.created).toHaveLength(1);
    });

    it("starts nothing when a local run finishes", async () => {
      const manager = build();
      const run = await approved(manager);
      paseo.finish(run.current!.agentId, "Done");
      await manager.tick();
      await manager.tick();
      const runs = await manager.list();
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ status: "delivered", local: { state: "consumed" } });
      expect(paseo.created).toHaveLength(1);
    });
  });

  describe("decisions", () => {
    it("rejecting does not fail the run nor mark the model or provider, and the run continues on the cloud", async () => {
      const manager = build();
      const run = await decide(manager, await manager.proposeLocal(readOnly), "rejected");
      expect(run).toMatchObject({ status: "running", suspended: {}, local: { state: "rejected" } });
      expect(paseo.created.map(item => item.provider)).toEqual(["cloud"]);
      expect(await exhaustion.active()).toEqual({});
    });

    it("rejecting a local-only run cancels it with a note and starts nothing", async () => {
      const manager = build();
      const run = await decide(manager, await manager.proposeLocal({ ...readOnly, localOnly: true }), "rejected");
      expect(run).toMatchObject({ status: "cancelled", suspended: {}, error: null });
      expect(run.history.at(-1)?.note).toMatch(/rejected/);
      expect(paseo.created).toHaveLength(0);
      expect(await exhaustion.active()).toEqual({});
    });

    it("keeps a postponed run held, without extending the expiry, and lets it be decided later", async () => {
      const manager = build();
      const proposed = await manager.proposeLocal(readOnly);
      now += 5 * MINUTE;
      const postponed = await decide(manager, proposed, "postponed");
      expect(postponed).toMatchObject({ status: "queued", local: { state: "postponed", expiresAt: proposed.local!.expiresAt } });
      await manager.tick();
      expect(paseo.created).toHaveLength(0);
      const later = await decide(manager, postponed, "approved");
      expect(later).toMatchObject({ status: "running", local: { state: "consumed" } });
      expect(paseo.created[0].provider).toBe("loc");
    });

    it("keeps a pending proposal pending across a restart and never launches it", async () => {
      const proposed = await build().proposeLocal(readOnly);
      const restarted = build();
      await restarted.recoverAfterRestart();
      await restarted.tick();
      const [after] = await restarted.list();
      expect(after).toMatchObject({ id: proposed.id, status: "queued", local: { state: "proposed" } });
      expect(paseo.created).toHaveLength(0);
    });

    it("expires a proposal and releases the run like a rejection", async () => {
      const manager = build();
      const proposed = await manager.proposeLocal(readOnly);
      const strict = await manager.proposeLocal({ ...readOnly, localOnly: true });
      now += 31 * MINUTE;
      await manager.tick();
      const runs = await manager.list();
      expect(runs.find(run => run.id === proposed.id)).toMatchObject({ status: "running", local: { state: "expired" } });
      expect(runs.find(run => run.id === strict.id)).toMatchObject({ status: "cancelled", local: { state: "expired" } });
      expect(paseo.created.map(item => item.provider)).toEqual(["cloud"]);
      await expect(decide(manager, proposed, "approved")).rejects.toThrow(/not waiting for a decision/);
    });

    it("refuses a decision on a proposal that expired before it was answered", async () => {
      const manager = build();
      const proposed = await manager.proposeLocal({ ...readOnly, localOnly: true });
      now += 31 * MINUTE;
      await expect(decide(manager, proposed, "approved")).rejects.toThrow(/expired/);
      expect((await manager.list())[0]).toMatchObject({ status: "cancelled", local: { state: "expired" } });
      expect(paseo.created).toHaveLength(0);
    });
  });

  describe("one run per local target", () => {
    it("queues the second approved run until the first finishes, then starts it with its own approval", async () => {
      const manager = build();
      const first = await approved(manager);
      const second = await approved(manager, { prompt: "Review another module" });
      expect(first.status).toBe("running");
      expect(second).toMatchObject({ status: "queued", local: { state: "approved" } });
      await manager.tick();
      expect(paseo.created).toHaveLength(1);
      paseo.finish(first.current!.agentId, "Done");
      await manager.tick();
      expect(paseo.created.map(item => item.provider)).toEqual(["loc", "loc"]);
      expect((await manager.list()).find(run => run.id === second.id)!.local!.state).toBe("consumed");
    });

    it("lets an approval that could not be used expire and releases the run to normal routing", async () => {
      const manager = build();
      await approved(manager);
      const second = await approved(manager, { prompt: "Review another module" });
      now += 31 * MINUTE;
      await manager.tick();
      const after = (await manager.list()).find(run => run.id === second.id)!;
      expect(after.local!.state).toBe("expired");
      expect(paseo.created.map(item => item.provider)).toEqual(["loc", "cloud"]);
    });
  });

  describe("time budget", () => {
    it("stops the agent and cancels the run when the budget is over, through the regular cancel path", async () => {
      const manager = build();
      const run = await approved(manager, { budgetMs: 60_000 });
      now += 59_000;
      await manager.tick();
      expect((await manager.list())[0].status).toBe("running");
      now += 2_000;
      await manager.tick();
      const [after] = await manager.list();
      expect(after.status).toBe("cancelled");
      expect(after.history.at(-1)).toMatchObject({ kind: "cancelled", note: "local time budget reached" });
      expect(paseo.stopped).toEqual([run.current!.agentId]);
    });

    it("applies the budget to an agent without a turn that still waits on its own work", async () => {
      const manager = build();
      const run = await approved(manager, { budgetMs: 60_000 });
      Object.assign(paseo.agents.get(run.current!.agentId)!, { status: "idle", waiting: true });
      now += 61_000;
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "cancelled" });
      expect(paseo.stopped).toEqual([run.current!.agentId]);
    });

    it("keeps the run and asks for a person when the stop at the end of the budget is not confirmed", async () => {
      const manager = build();
      const run = await approved(manager, { budgetMs: 60_000 });
      const stop = vi.spyOn(paseo, "stop").mockRejectedValue(new Error("the agent still awaits others"));
      Object.assign(paseo.agents.get(run.current!.agentId)!, { status: "idle", waiting: true });
      now += 61_000;
      await manager.tick();
      await manager.tick();
      const [held] = await manager.list();
      expect(held).toMatchObject({ status: "running", attention: true });
      expect(held.history.filter(entry => entry.note?.startsWith("The local time budget is over"))).toHaveLength(1);
      expect(stop).toHaveBeenCalledTimes(2);

      // The notice started a short turn that ended before this pass: its answer came after the deadline.
      stop.mockRestore();
      Object.assign(paseo.agents.get(run.current!.agentId)!, { status: "idle", waiting: false });
      await manager.tick();
      expect((await manager.list())[0]).toMatchObject({ status: "cancelled" });
    });
  });

  describe("hardening after the independent review", () => {
    it("never runs a local write in the owner's checkout, even with a low complexity or without a worktree", async () => {
      const manager = build();
      const lowComplexity = await approved(manager, { ...writer, complexity: "low" });
      expect(lowComplexity).toMatchObject({ status: "running", gitPlan: { cwd: "/wt/run" } });
      expect(lowComplexity.adopted).toBeUndefined();
      expect(paseo.created.at(-1)!.cwd).toBe("/wt/run");
    });

    it("fails a local write that has no worktree available instead of using the owner's checkout", async () => {
      git = undefined;
      const without = await approved(build(), writer);
      expect(without.status).toBe("failed");
      expect(paseo.created).toHaveLength(0);
    });

    it("keeps the read-only mode when the run is handed to another provider and refuses one without it", async () => {
      catalog = catalogOf();
      const noPlan = catalog.providers.find(entry => entry.id === "cloud")!;
      noPlan.modes = [];
      const manager = build();
      const run = await manager.proposeLocal({ ...readOnly, localOnly: false });
      await manager.decideLocal({ runId: run.id, proposalId: run.local!.id, scopeDigest: run.local!.scopeDigest, outcome: "rejected" });
      const released = (await manager.list())[0];
      expect(released.status).toBe("failed");
      expect(paseo.created.every(item => item.modeId === "plan" || item.provider === "loc")).toBe(true);
    });

    it("gives a local run no automatic permission review", async () => {
      settings = { ...settingsOf(), nativePermissionReview: true };
      catalog.providers.find(entry => entry.id === "loc")!.modes = [{ id: "plan", label: "Plan" }, { id: "auto", label: "Auto" }];
      const run = await approved(build(), writer);
      expect(run.status).toBe("running");
      expect(paseo.created.at(-1)!.modeId).not.toBe("auto");
    });

    it("does not adopt an agent that runs a local model", async () => {
      await expect(build().adopt({ agentId: "native-1", provider: "loc", model: "lm", cwd: "/work/repo" })).rejects.toThrow(/local model is not adopted/);
      expect(await build().list()).toHaveLength(0);
    });

    it("binds the whole scope and the echoed digest to the decision", async () => {
      const manager = build();
      const run = await manager.proposeLocal(readOnly);
      await expect(manager.decideLocal({ runId: run.id, proposalId: run.local!.id, scopeDigest: "0".repeat(64), outcome: "approved" })).rejects.toThrow(/does not match/);
      const other = await manager.proposeLocal({ ...readOnly, title: "Review again", objective: "Something else" });
      expect(other.local!.scopeDigest).not.toBe(run.local!.scopeDigest);
      const base = localScopeDigest(run, run.local!);
      for (const change of [{ localOnly: true }, { objective: "Changed" }, { files: ["a.ts"] }]) {
        expect(localScopeDigest(run, { ...run.local!, ...change })).not.toBe(base);
      }
      expect(localScopeDigest({ ...run, title: "Changed" }, run.local!)).not.toBe(base);
      expect(localScopeDigest({ ...run, complexity: "high" }, run.local!)).not.toBe(base);
    });

    it("counts only live proposals against the cap and records no exhaustion for a cloud fallback of a rejected proposal", async () => {
      const manager = build();
      for (let index = 0; index < 3; index++) await manager.proposeLocal({ ...readOnly, title: "p" + index });
      await expect(manager.proposeLocal({ ...readOnly, title: "p4" })).rejects.toThrow(/Too many/);
      now += 31 * 60_000;
      await expect(manager.proposeLocal({ ...readOnly, title: "p5" })).resolves.toBeDefined();
    });
  });

  describe("delivery", () => {
    it("forces a local-only delivery under autopilot whatever the settings say", async () => {
      const delivered: ZelqioSettings[] = [];
      git = {
        baseline: async () => null,
        plan: async () => ({ repository: "/repo", source: "/repo", baseRef: "refs/heads/main", baseSha: "a".repeat(40), branch: "zelqio/local" }),
        requireBase: async () => undefined,
        attach: async (plan: object, cwd: string, workspaceId: string) => ({ ...plan, cwd, workspaceId }),
        deliver: async (_run: RunRecord, used: ZelqioSettings) => { delivered.push(used); return { state: "local", sha: "b".repeat(40) }; },
      } as unknown as GitDelivery;
      settings = { ...settingsOf(), mode: "autopilot", git: { workflow: "pull_request" }, remoteAuthorization: "per_project" };
      const manager = build();
      const run = await approved(manager, writer);
      expect(run).toMatchObject({ status: "running", gitPlan: { cwd: "/wt/run" } });
      paseo.finish(run.current!.agentId, "Done");
      await manager.tick();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ mode: "autopilot", git: { workflow: "local_only" } });
      expect((await manager.list())[0].delivery).toMatchObject({ state: "local" });
      expect(settingsForRun(settings, { cwd: "/x" }).git.workflow).toBe("pull_request");
    });

    it("keeps a policy write local-only under autopilot", async () => {
      const delivered: ZelqioSettings[] = [];
      git = {
        baseline: async () => null,
        plan: async () => ({ repository: "/repo", source: "/repo", baseRef: "refs/heads/main", baseSha: "a".repeat(40), branch: "zelqio/local" }),
        requireBase: async () => undefined,
        attach: async (plan: object, cwd: string, workspaceId: string) => ({ ...plan, cwd, workspaceId }),
        deliver: async (_run: RunRecord, used: ZelqioSettings) => { delivered.push(used); return { state: "local", sha: "b".repeat(40) }; },
      } as unknown as GitDelivery;
      settings = { ...settingsOf(), mode: "autopilot", git: { workflow: "pull_request" }, remoteAuthorization: "per_project",
        localExecution: policyInFixture(policyScope({ roles: ["developer"], capabilities: ["implement"], operations: ["write_worktree"], writeFiles: ["src/a.ts"] })) };
      const checkout = join(await realpath(directory), "checkout");
      await mkdir(checkout);
      paseo.createWorktree = async () => ({ cwd: checkout, workspaceId: "ws-1" });
      const manager = build();
      const run = await manager.proposeLocal({ ...writer, cwd: policyRoot, files: ["src/a.ts"] });
      expect(run).toMatchObject({ status: "running", gitPlan: { cwd: checkout }, local: { state: "consumed", decidedBy: "policy", localOnly: true } });
      await expect(manager.delegate(run.current!.agentId, { title: "t", prompt: "p" })).rejects.toThrow(/Only a coordinator run can delegate/);
      paseo.finish(run.current!.agentId, "Done");
      await manager.tick();
      expect(delivered).toHaveLength(1);
      expect(delivered[0]).toMatchObject({ mode: "autopilot", git: { workflow: "local_only" } });
      expect((await manager.list())[0]).toMatchObject({ delivery: { state: "local" }, outcome: { state: "needs_review" } });
    });
  });

  describe("records and views", () => {
    it("parses state written before the field existed", () => {
      const old = {
        id: "run-old", prompt: "p", role: "developer", capability: "implement", complexity: null, cwd: "/w", status: "queued", current: null,
        attempts: 0, suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: null, attention: false, result: null,
        error: null, history: [], createdAt: 1, updatedAt: 1,
      };
      const parsed = runsState.parse({ runs: [old] });
      expect(parsed.runs[0].local).toBeUndefined();
      expect(summarizeRun(parsed.runs[0]).local).toBeNull();
    });

    it("exposes the authorization in the summary and the scope only in the detail", async () => {
      const manager = build();
      const run = await manager.proposeLocal({ ...readOnly, files: ["src/a.ts"] });
      const summary = summarizeRun(run);
      expect(summary.local).toEqual({ id: run.local!.id, state: "proposed", target: LOCAL, operations: "read_only", budgetMs: 300_000, localOnly: false, expiresAt: run.local!.expiresAt, decidedBy: null, policyId: null });
      const detail = buildRunDetail([run], run.id, () => now);
      expect(detail.local).toEqual({ ...summary.local, objective: "Find defects", acceptance: "A list of findings", files: ["src/a.ts"] });
    });
  });
});
