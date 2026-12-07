import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ProviderCatalogData } from "../shared/providers";
import { runsState, type RunGitPlan } from "../shared/runs";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";
import { AttemptJournal } from "../server/attempt-journal";
import { GitDelivery } from "../server/git-delivery";
import { runGitCommand } from "../server/git-runner";
import { RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput } from "../server/run-manager";
import { VersionedStore } from "../server/store";

/**
 * The workers of a native coordinator, integrated with real Git: no part of the integration contract is simulated.
 * Only Paseo (agents and their worktrees) is a fake, and its worktrees are real `git worktree add` checkouts.
 */
const runner = runGitCommand(60_000);
const git = (cwd: string, ...args: string[]) => runner("git", args, cwd).then(out => out.trim());
const folders: string[] = [];
afterEach(async () => {
  for (const path of folders.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const provider = (id: string) => ({
  id, label: id, status: "ready" as const, enabled: true, source: "builtin" as const, modes: [],
  models: [{ id: `${id}-model`, label: id, isDefault: true, selectable: true, thinkingOptions: [] }],
});

class Paseo implements AgentPort {
  agents = new Map<string, AgentSnapshot & { cwd: string; title: string }>();
  /** What each worker found in its checkout when it started: the files of the tasks it depends on. */
  seen = new Map<string, string[]>();
  constructor(private readonly root: string) {}
  async create(input: CreateAgentInput) {
    const id = `agent-${this.agents.size + 1}`;
    const title = /Delegated task: ([^.)]+)/.exec(input.prompt)?.[1] ?? id;
    this.seen.set(title, ["A.txt", "B.txt", "coordinator.txt"].filter(file => existsSync(join(input.cwd, file))));
    // The worker's whole job: one file named after its task, left uncommitted as an agent would.
    await writeFile(join(input.cwd, `${title}.txt`), `${title}\n`);
    this.agents.set(id, { id, cwd: input.cwd, title, provider: input.provider, model: input.model, sessionId: `s-${id}`, status: "running",
      lastError: null, pendingPermissions: 0, archived: false, restorable: false, lastUserMessageAt: null });
    return { id };
  }
  async createWorktree(input: RunGitPlan & { key: string }) {
    const cwd = join(this.root, "worktrees", input.key);
    await mkdir(join(this.root, "worktrees"), { recursive: true });
    await git(input.source, "worktree", "add", "-b", input.branch, cwd, input.baseSha);
    return { cwd: await realpath(cwd), workspaceId: `ws-${input.key}` };
  }
  async snapshot(id: string) { return this.agents.get(id) ?? null; }
  async send(id: string) { this.agents.get(id)!.status = "idle"; }
  async stop(id: string) { this.agents.get(id)!.status = "idle"; }
  async lastReply() { return "Done."; }
  async recentActivity() { return ""; }
  async firstUserMessage() { return "Coordinate the notes"; }
}

describe("a native coordinator's writers, integrated with real Git", { timeout: 180_000 }, () => {
  it("runs independent writers side by side, integrates each commit, starts dependents on them and delivers the coordinator's own later work too", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "zelqio-native-git-")));
    folders.push(root);
    const source = join(root, "source");
    await git(root, "init", "--initial-branch=main", source);
    for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["core.autocrlf", "false"]]) await git(source, "config", key, value);
    await writeFile(join(source, "README.md"), "base\n");
    await git(source, "add", "--", "README.md");
    await git(source, "commit", "-m", "docs: initial");
    // The native session works in a linked worktree of its own, as Paseo creates it.
    const coordinator = join(root, "coordinator");
    await git(source, "worktree", "add", "-b", "paseo/coordinator", coordinator, "main");
    const state = join(root, "state");
    await mkdir(state, { recursive: true });

    const paseo = new Paseo(root);
    paseo.agents.set("coord", { id: "coord", cwd: coordinator, title: "coordinator", provider: "alpha", model: "alpha-model", sessionId: "s-coord",
      status: "running", lastError: null, pendingPermissions: 0, archived: false, restorable: true, lastUserMessageAt: null });
    const catalog: ProviderCatalogData = { providers: [provider("alpha")], generatedAt: new Date(0).toISOString() };
    const settings: ZelqioSettings = { ...defaultSettings(), providers: { alpha: { use: "primary", funding: "subscription" } } };
    const manager = new RunManager({
      port: paseo, store: new VersionedStore({ dir: state, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(state), git: new GitDelivery(state, runner),
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings, maxConcurrent: 6,
    });
    const run = await manager.adopt({ agentId: "coord", provider: "alpha", model: "alpha-model", cwd: coordinator });
    await manager.reconcileRoot("coord");
    const base = await git(coordinator, "rev-parse", "HEAD");

    const a = await manager.delegate("coord", { title: "A", prompt: "Write A", role: "developer", capability: "implement" });
    const b = await manager.delegate("coord", { title: "B", prompt: "Write B", role: "developer", capability: "implement" });
    const c = await manager.delegate("coord", { title: "C", prompt: "Write C after A", role: "developer", capability: "implement", dependsOn: [a.id] });

    await manager.tick();
    // Both independent writers started in the same pass, each in its own worktree; the dependent waits.
    expect([...paseo.agents.values()].filter(agent => agent.id !== "coord").map(agent => agent.title).sort()).toEqual(["A", "B"]);
    const target = (await manager.list()).find(entry => entry.id === run.id)!.gitPlan!;
    expect(target).toMatchObject({ baseSha: base, workspaceId: `integration-${run.id}` });
    for (const child of (await manager.list()).filter(entry => entry.parentRunId === run.id && entry.gitPlan)) {
      expect(child.gitPlan!.source).toBe(target.cwd);
    }

    // The coordinator keeps working in its own checkout meanwhile: one commit and one uncommitted file.
    await writeFile(join(coordinator, "coordinator.txt"), "coordinator\n");
    await git(coordinator, "add", "--", "coordinator.txt");
    await git(coordinator, "commit", "-m", "docs: coordinator notes");
    await writeFile(join(coordinator, "later.txt"), "later\n");
    const coordinatorHead = await git(coordinator, "rev-parse", "HEAD");

    const finish = (title: string) => { for (const agent of paseo.agents.values()) if (agent.title === title) agent.status = "idle"; };
    finish("A");
    finish("B");
    for (let pass = 0; pass < 6 && !paseo.seen.has("C"); pass++) await manager.tick();
    const listed = await manager.list();
    const byId = (id: string) => listed.find(entry => entry.id === id)!;
    expect(byId(a.id).delivery).toMatchObject({ state: "integrated" });
    expect(byId(b.id).delivery).toMatchObject({ state: "integrated" });
    // The dependent started on the integrated commit of its dependency, while the coordinator was still running.
    expect(paseo.seen.get("C")).toEqual(expect.arrayContaining(["A.txt"]));
    expect(byId(run.id).status).toBe("running");
    for (const child of [a, b]) expect(await git(target.cwd!, "merge-base", "--is-ancestor", byId(child.id).delivery!.sha!, "HEAD").then(() => true)).toBe(true);

    finish("C");
    for (let pass = 0; pass < 6; pass++) {
      await manager.tick();
      if ((await manager.list()).find(entry => entry.id === c.id)?.delivery?.state === "integrated") break;
    }
    // The coordinator finishes; its report is sent, then it delivers.
    paseo.agents.get("coord")!.status = "idle";
    for (let pass = 0; pass < 6; pass++) {
      await manager.tick();
      if ((await manager.list()).find(entry => entry.id === run.id)?.delivery?.state === "local") break;
    }
    const done = (await manager.list()).find(entry => entry.id === run.id)!;
    expect(done).toMatchObject({ status: "delivered", delivery: { state: "local" } });
    const final = done.delivery!.sha!;
    expect(await git(source, "rev-parse", `refs/heads/${target.branch}`)).toBe(final);
    // Every worker's commit and the coordinator's own work (committed and uncommitted) are in the delivered commit.
    const files = (await git(source, "ls-tree", "-r", "--name-only", final)).split("\n").sort();
    expect(files).toEqual(["A.txt", "B.txt", "C.txt", "README.md", "coordinator.txt", "later.txt"]);
    expect(await git(source, "merge-base", "--is-ancestor", coordinatorHead, final).then(() => true)).toBe(true);
    // The coordinator's checkout itself was only read.
    expect(await git(coordinator, "rev-parse", "HEAD")).toBe(coordinatorHead);
    expect(await git(coordinator, "status", "--porcelain")).toBe("?? later.txt");
    expect(await readFile(join(coordinator, "later.txt"), "utf8")).toBe("later\n");
  });
});

describe("review independence is bound to the exact candidate and complete evidence on both sides", { timeout: 120_000 }, () => {
  const START = 1_000;
  async function setup(dirty = false) {
    const root = await realpath(await mkdtemp(join(tmpdir(), "zelqio-review-git-")));
    folders.push(root);
    const source = join(root, "source");
    await git(root, "init", "--initial-branch=main", source);
    for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["core.autocrlf", "false"]]) await git(source, "config", key, value);
    await writeFile(join(source, "README.md"), "base\n");
    await git(source, "add", "--", "README.md");
    await git(source, "commit", "-m", "docs: initial");
    const coordinator = join(root, "coordinator");
    await git(source, "worktree", "add", "-b", "paseo/coordinator", coordinator, "main");
    if (dirty) await writeFile(join(coordinator, "unknown.txt"), "already here\n");
    const state = join(root, "state");
    await mkdir(state, { recursive: true });
    const paseo = new Paseo(root);
    paseo.agents.set("coord", { id: "coord", cwd: coordinator, title: "coordinator", provider: "alpha", model: "alpha-model", sessionId: "s-coord",
      status: "running", lastError: null, pendingPermissions: 0, archived: false, restorable: true, lastUserMessageAt: null });
    const store = new VersionedStore({ dir: state, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
    const catalog: ProviderCatalogData = { providers: [provider("alpha"), provider("beta")], generatedAt: new Date(0).toISOString() };
    const manager = new RunManager({
      port: paseo, store, attempts: new AttemptJournal(state), git: new GitDelivery(state, runner),
      readCatalog: async () => catalog, readUsage: async () => null,
      readSettings: async () => ({ ...defaultSettings(), providers: { alpha: { use: "primary", funding: "subscription" } } }),
    });
    const run = await manager.adopt({ agentId: "coord", provider: "alpha", model: "alpha-model", cwd: coordinator });
    await manager.reconcileRoot("coord");
    await writeFile(join(coordinator, "work.txt"), "work\n");
    await git(coordinator, "add", "--", "work.txt");
    await git(coordinator, "commit", "-m", "docs: work");
    const candidate = await git(coordinator, "rev-parse", "HEAD");
    /** A delivered review task of the coordination, by `reviewer`, assigned `sha`; `events` pads its history. */
    const review = async (sha: string, reviewer: string, events = 1) => {
      const id = `review-${reviewer}-${events}`;
      await store.update(state => ({ result: undefined, next: runsState.parse({ runs: [...state.runs, {
        id, prompt: `Review ${sha}`, role: "reviewer", capability: "review", complexity: null, cwd: coordinator, status: "delivered",
        current: { agentId: `agent-${id}`, provider: reviewer, model: `${reviewer}-model`, startedAt: START }, attempts: 1, suspended: {}, resumeAt: null,
        pending: null, handledError: null, userBaseline: null, title: "review", parentRunId: run.id, dependsOn: [], reported: true, outcome: null,
        attention: false, result: "ok", error: null, origin: "zelqio", createdAt: START, updatedAt: START,
        history: Array.from({ length: events }, () => ({ at: START, kind: "started" as const, provider: reviewer, model: `${reviewer}-model`, agentId: `agent-${id}` })),
      }] }) }));
      return id;
    };
    return { manager, store, run, candidate, review };
  }

  it("counts another provider's review of a commit of this coordination as independent", async () => {
    const { manager, candidate, review } = await setup();
    expect(await manager.recordReview("coord", { reviewTask: await review(candidate, "beta"), sha: candidate, verdict: "approved" })).toMatchObject({ independent: true });
  });

  it("does not for a commit that does not descend from where the coordination started", async () => {
    const { manager, review } = await setup();
    const foreign = "c".repeat(40);
    expect(await manager.recordReview("coord", { reviewTask: await review(foreign, "beta"), sha: foreign, verdict: "approved" })).toMatchObject({ independent: false });
  });

  it("does not when the reviewer's own history reached its bound and may hide another provider", async () => {
    const { manager, candidate, review } = await setup();
    expect(await manager.recordReview("coord", { reviewTask: await review(candidate, "beta", 200), sha: candidate, verdict: "approved" })).toMatchObject({ independent: false });
  });

  it("does not when an earlier coordinator of the coordination ran on the reviewer's provider", async () => {
    const { manager, store, run, candidate, review } = await setup();
    await store.update(state => ({ result: undefined, next: runsState.parse({ runs: state.runs.map(entry => entry.id === run.id
      ? { ...entry, history: [...entry.history, { at: START, kind: "reconciled" as const, provider: "beta", model: "beta-model", agentId: "coord" }] } : entry) }) }));
    expect(await manager.recordReview("coord", { reviewTask: await review(candidate, "beta"), sha: candidate, verdict: "approved" })).toMatchObject({ independent: false });
  });

  it("does not when the session was adopted over uncommitted work of unknown authorship", async () => {
    const { manager, candidate, review } = await setup(true);
    expect(await manager.recordReview("coord", { reviewTask: await review(candidate, "beta"), sha: candidate, verdict: "approved" })).toMatchObject({ independent: false });
  });
});
