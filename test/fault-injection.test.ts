import { access, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { ApprovalRequests } from "../server/approval-requests";
import { AttemptJournal } from "../server/attempt-journal";
import { GitDelivery } from "../server/git-delivery";
import { GitOperationJournal } from "../server/git-operation-journal";
import { runGitCommand, type GitRunner } from "../server/git-runner";
import { RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput } from "../server/run-manager";
import { VersionedStore } from "../server/store";
import type { ProviderCatalogData } from "../shared/providers";
import { runRecord, runsListRpc, runsState } from "../shared/runs";
import { defaultSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

const folders: string[] = [];
async function folder() {
  const path = await realpath(await mkdtemp(join(tmpdir(), "zelqio-fault-")));
  folders.push(path);
  return path;
}
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const path of folders.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

// Let the original call drain, then discard its later writes. The daemon or Git effects survive the crash.
async function snapshotDirectory(directory: string) {
  return new Map(await Promise.all((await readdir(directory)).map(async name =>
    [name, await readFile(join(directory, name))] as const)));
}
async function restoreDirectory(directory: string, files: Map<string, Buffer>) {
  for (const name of await readdir(directory)) await rm(join(directory, name));
  for (const [name, content] of files) await writeFile(join(directory, name), content);
}

const start = Date.parse("2026-11-27T12:00:00Z");
const catalog: ProviderCatalogData = {
  generatedAt: new Date(start).toISOString(),
  providers: [{
    id: "alpha", label: "Alpha", status: "ready", enabled: true, source: "builtin", modes: [],
    models: [{ id: "alpha-model", label: "Alpha", isDefault: true, selectable: true, thinkingOptions: [] }],
  }],
};
const runStore = (dir: string) => new VersionedStore({ dir, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });

async function runFixture() {
  const directory = await folder();
  const agents = new Map<string, AgentSnapshot>();
  const keys = new Map<string, string>();
  const messages = new Set<string>();
  const port = {
    create: vi.fn(async (input: CreateAgentInput) => {
      const known = keys.get(input.key);
      if (known) return { id: known };
      const id = `agent-${agents.size + 1}`;
      keys.set(input.key, id);
      agents.set(id, { id, status: "running", lastError: null, pendingPermissions: 0, archived: false, restorable: false, lastUserMessageAt: null });
      return { id };
    }),
    snapshot: async id => agents.get(id) ?? null,
    send: vi.fn(async (id: string, _text: string, messageId: string) => {
      if (messages.has(messageId)) return;
      messages.add(messageId);
      Object.assign(agents.get(id)!, { status: "running", lastError: null });
    }),
    lastReply: async () => "Finished.",
    stop: async () => {},
    recentActivity: async () => "",
    firstUserMessage: async () => null,
  } satisfies AgentPort;
  let now = start;
  const clock = () => now;
  const open = () => {
    const attempts = new AttemptJournal(directory, clock);
    const manager = new RunManager({
      port, attempts, clock, store: runStore(directory), readCatalog: async () => catalog,
      readSettings: async () => ({ ...defaultSettings(), providers: { alpha: { use: "primary", funding: "subscription" } } }),
      readUsage: async () => ({ status: "available", reports: [{
        sourceId: "alpha", status: "available", fetchedAt: new Date(now).toISOString(),
        windows: [{ id: "five_hour", status: "fresh", remainingPct: 80, resetsAt: null, durationSeconds: 18_000 }],
      }] }),
    });
    return { manager, attempts };
  };
  const submit = (manager: RunManager) => manager.submit({ prompt: "Update notes", cwd: directory });
  const exhaust = async (manager: RunManager) => {
    Object.assign(agents.get("agent-1")!, { status: "error", lastError: "Usage limit reached. Try again in 2 hours." });
    await manager.tick();
    const [waiting] = await manager.list();
    expect(waiting).toMatchObject({ status: "waiting_quota", resumeAt: expect.any(Number) });
    expect(port.send).not.toHaveBeenCalled();
    return waiting.resumeAt!;
  };
  const settle = async (manager: RunManager, id: string, resumes: number) => {
    expect(await manager.list()).toMatchObject([{ id, status: "running", current: { agentId: "agent-1" }, pending: null }]);
    agents.get("agent-1")!.status = "idle";
    await manager.tick();
    expect(await manager.list()).toMatchObject([{ id, status: "delivered", result: "Finished." }]);
    expect([...agents.keys()]).toEqual(["agent-1"]);
    expect(messages.size).toBe(resumes);
    expect(port.send).toHaveBeenCalledTimes(resumes);
  };
  return { directory, agents, port, open, submit, exhaust, settle, setTime: (at: number) => { now = at; } };
}

describe("run persistence faults", () => {
  it.each(["before create", "after create"] as const)("recovers a pending launch interrupted %s", async boundary => {
    const f = await runFixture();
    const { manager, attempts } = f.open();
    let crashed: Map<string, Buffer> | undefined;
    if (boundary === "before create") {
      f.port.create.mockImplementationOnce(async () => {
        crashed = await snapshotDirectory(f.directory);
        expect(f.agents.size).toBe(0);
        throw new Error("stopped before create");
      });
    } else {
      const confirm = attempts.confirmLaunch.bind(attempts);
      vi.spyOn(attempts, "confirmLaunch").mockImplementationOnce(async input => {
        expect(f.agents.has(input.agentRef)).toBe(true);
        crashed = await snapshotDirectory(f.directory);
        return confirm(input);
      });
    }
    const { id } = await f.submit(manager);
    expect(crashed).toBeDefined();
    expect(f.agents.size).toBe(boundary === "before create" ? 0 : 1);
    await restoreDirectory(f.directory, crashed!);

    const restarted = f.open();
    const key = `${id}-a1`;
    expect(await restarted.manager.list()).toMatchObject([{ id, status: "running", current: null, pending: { kind: "create", key } }]);
    expect((await restarted.attempts.read()).entries).toMatchObject([{ key, status: "reserved" }]);
    await restarted.manager.recoverAfterRestart();
    await restarted.manager.tick();
    expect(f.port.create.mock.calls.map(([input]) => input.key)).toEqual([key, key]);
    await f.settle(restarted.manager, id, 0);
  });

  it("keeps the attempt of an adoption that stopped before saving its run: nothing proves its agent inactive", async () => {
    const f = await runFixture();
    const { manager, attempts } = f.open();
    let crashed: Map<string, Buffer> | undefined;
    const confirm = attempts.confirmLaunch.bind(attempts);
    vi.spyOn(attempts, "confirmLaunch").mockImplementationOnce(async input => {
      const result = await confirm(input);
      crashed = await snapshotDirectory(f.directory);
      return result;
    });
    await manager.adopt({ agentId: "native-1", provider: "alpha", model: "alpha-model", cwd: f.directory, prompt: "Native work" });
    expect(crashed).toBeDefined();
    await restoreDirectory(f.directory, crashed!);

    const restarted = f.open();
    expect(await restarted.manager.list()).toEqual([]);
    await restarted.manager.recoverAfterRestart();
    const [entry] = (await restarted.attempts.read()).entries;
    expect(entry).toMatchObject({ status: "ambiguous", agentRef: "native-1" });
    await restarted.manager.recoverAfterRestart();
    expect((await restarted.attempts.read()).entries).toEqual([entry]);
  });

  it("keeps a running task's attempt ambiguous at restart and settles it on the outcome it observes next", async () => {
    const f = await runFixture();
    const { manager } = f.open();
    const { id } = await f.submit(manager);
    const restarted = f.open();
    await restarted.manager.recoverAfterRestart();
    expect((await restarted.attempts.read()).entries).toMatchObject([{ key: `${id}-a1`, status: "ambiguous", agentRef: "agent-1" }]);
    await f.settle(restarted.manager, id, 0);
    expect((await restarted.attempts.read()).entries).toMatchObject([{ key: `${id}-a1`, status: "settled", outcome: "succeeded", evidenceRef: "agent-idle" }]);
  });

  it("keeps a root's ambiguous attempt when the run is cancelled after a restart: its native agent keeps running", async () => {
    const f = await runFixture();
    const { manager } = f.open();
    const { id } = await f.submit(manager);
    const restarted = f.open();
    await restarted.manager.recoverAfterRestart();
    await restarted.manager.cancel(id);
    expect(await restarted.manager.list()).toMatchObject([{ id, status: "cancelled" }]);
    expect((await restarted.attempts.read()).entries).toMatchObject([{ key: `${id}-a1`, status: "ambiguous" }]);
    const again = f.open(); // A second restart while the native agent still runs.
    await again.manager.recoverAfterRestart();
    expect((await again.attempts.read()).entries).toMatchObject([{ key: `${id}-a1`, status: "ambiguous" }]);
  });

  it("answers a task query without waiting for a mutation and without writing", async () => {
    const f = await runFixture();
    const { manager } = f.open();
    await f.submit(manager);
    const file = join(f.directory, "runs.json");
    const before = await readFile(file, "utf8");
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const snapshot = f.port.snapshot;
    f.port.snapshot = async id => { await blocked; return snapshot(id); };
    const tick = manager.tick();
    expect(await manager.children("agent-1")).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(before);
    release();
    await tick;
  });

  it("observes the same agent after a crash between send and confirmResume", async () => {
    const f = await runFixture();
    const { manager } = f.open();
    const { id } = await f.submit(manager);
    f.setTime(await f.exhaust(manager));
    const send = f.port.send.getMockImplementation()!;
    let crashed: Map<string, Buffer> | undefined;
    f.port.send.mockImplementationOnce(async (...args) => {
      await send(...args);
      crashed = await snapshotDirectory(f.directory);
    });
    await manager.tick();
    expect(crashed).toBeDefined();
    await restoreDirectory(f.directory, crashed!);

    const restarted = f.open().manager;
    expect(await restarted.list()).toMatchObject([{ id, status: "running", pending: { kind: "resume", key: `${id}-r1` } }]);
    expect(f.port.send).toHaveBeenCalledTimes(1);
    await restarted.recoverAfterRestart();
    await restarted.tick();
    expect(f.port.create).toHaveBeenCalledTimes(1);
    const [resumed] = await restarted.list();
    expect(resumed.history.filter(entry => entry.kind === "resumed")).toHaveLength(1);
    expect(resumed.suspended).not.toHaveProperty("alpha");
    await f.settle(restarted, id, 1);
  });

  it("never resends a resume that may have been delivered before a crash, when the agent is idle again", async () => {
    const f = await runFixture();
    const { manager } = f.open();
    const { id } = await f.submit(manager);
    f.setTime(await f.exhaust(manager));
    const send = f.port.send.getMockImplementation()!;
    let crashed: Map<string, Buffer> | undefined;
    f.port.send.mockImplementationOnce(async (...args) => {
      await send(...args);
      // The resumed turn already finished; Paseo records the resume as the agent's latest user message.
      Object.assign(f.agents.get("agent-1")!, { status: "idle", lastUserMessageAt: Date.UTC(2100, 0, 1) });
      crashed = await snapshotDirectory(f.directory);
    });
    await manager.tick();
    await restoreDirectory(f.directory, crashed!);

    const restarted = f.open().manager;
    await restarted.recoverAfterRestart();
    await restarted.tick();
    await restarted.tick();
    const [run] = await restarted.list();
    expect(run).toMatchObject({ id, status: "waiting_quota", attention: true, pending: { kind: "resume", key: `${id}-r1` } });
    expect(f.port.send).toHaveBeenCalledTimes(1);
  });

  it("does not confirm a recorded resume when a person started a turn before the next tick", async () => {
    const f = await runFixture();
    const { manager } = f.open();
    const { id } = await f.submit(manager);
    f.setTime(await f.exhaust(manager));
    let crashed: Map<string, Buffer> | undefined;
    f.port.send.mockImplementationOnce(async () => { crashed = await snapshotDirectory(f.directory); throw new Error("stopped"); });
    await manager.tick().catch(() => undefined);
    await restoreDirectory(f.directory, crashed!);
    // The resume was recorded but never sent; a person starts a turn of their own.
    Object.assign(f.agents.get("agent-1")!, { status: "running", lastError: null, lastUserMessageAt: Date.UTC(2100, 0, 1) });

    const restarted = f.open().manager;
    await restarted.recoverAfterRestart();
    await restarted.tick();
    await restarted.tick();
    const [run] = await restarted.list();
    expect(run).toMatchObject({ id, status: "waiting_quota", attention: true, pending: { kind: "resume" } });
    expect(run.history.filter(entry => entry.kind === "resumed")).toHaveLength(0);
  });

  it("resumes a waiting run once across two consecutive restarts", async () => {
    const f = await runFixture();
    const { manager } = f.open();
    const { id } = await f.submit(manager);
    f.setTime(await f.exhaust(manager));

    const first = f.open().manager;
    await first.recoverAfterRestart();
    expect(await first.list()).toMatchObject([{ id, status: "waiting_quota" }]);
    await first.tick();
    expect(f.port.send).toHaveBeenCalledTimes(1);

    const second = f.open().manager;
    await second.recoverAfterRestart();
    await second.tick();
    expect(f.port.create).toHaveBeenCalledTimes(1);
    await f.settle(second, id, 1);
  });

  it.each([
    { fault: "truncated JSON", damaged: '{"schemaVersion":1,' },
    { fault: "schema-invalid JSON", damaged: '{"schemaVersion":1,"data":{"runs":[{}]}}' },
  ])(
    "restores finished runs from backup and reports recovery after $fault", async ({ damaged }) => {
      const f = await runFixture();
      const { manager } = f.open();
      const { id } = await f.submit(manager);
      await f.settle(manager, id, 0);
      const finished = await manager.list();
      await runStore(f.directory).save({ runs: finished }); // Rotate the finished run into the last valid backup.
      await writeFile(join(f.directory, "runs.json"), damaged);
      vi.stubEnv("ZELQIO_FLOW_HOME", f.directory);
      const plugin = createMockServer();
      const dispose = contribute(plugin.server);
      try {
        expect(await plugin.call(runsListRpc, {})).toMatchObject({
          ok: true, data: { runs: finished, storageRecovery: "recovered_from_backup" },
        });
      } finally {
        dispose();
      }
      expect(await f.open().manager.list()).toEqual(finished);
      const preserved = (await readdir(f.directory)).find(name => name.startsWith("runs.json.corrupt-"));
      expect(preserved).toBeDefined();
      expect(await readFile(join(f.directory, preserved!), "utf8")).toBe(damaged);
      expect(f.port.create).toHaveBeenCalledTimes(1);
      expect(f.port.send).not.toHaveBeenCalled();
    },
  );

  it("keeps both files intact when startup has no readable runs backup", async () => {
    const directory = await folder();
    const main = join(directory, "runs.json");
    const backup = join(directory, "runs.json.bak");
    await writeFile(main, '{"schemaVersion":1,');
    await writeFile(backup, "corrupt backup");
    vi.stubEnv("ZELQIO_FLOW_HOME", directory);
    const plugin = createMockServer();
    const dispose = contribute(plugin.server);
    try {
      expect(await plugin.call(runsListRpc, {})).toMatchObject({ ok: false, error: { code: "disabled" } });
    } finally {
      dispose();
    }
    expect(await readFile(main, "utf8")).toBe('{"schemaVersion":1,');
    expect(await readFile(backup, "utf8")).toBe("corrupt backup");
  });
});

const runner = runGitCommand(60_000);
const git = (cwd: string, ...args: string[]) => runner("git", args, cwd).then(out => out.trim());
const repository = "fixture/repo";
const url = "https://github.com/" + repository + ".git";
const prUrl = "https://github.com/" + repository + "/pull/7";
const direct = { git: { workflow: "direct" }, mode: "auto_merge", remoteAuthorization: "per_project" } as const;
const review = { git: { workflow: "pull_request" }, mode: "review_first", remoteAuthorization: "per_project" } as const;
const local = defaultSettings();
type Boundary = "commit" | "push" | "merge" | "retire";

async function gitFixture(boundary: Boundary) {
  const root = await folder();
  const source = join(root, "source");
  const remote = join(root, "bare.git");
  const state = join(root, "state");
  await git(root, "init", "--initial-branch=main", source);
  await git(root, "init", "--bare", "--initial-branch=main", remote);
  for (const [key, value] of [["user.name", "Fixture"], ["user.email", "fixture@example.invalid"], ["core.autocrlf", "false"]]) {
    await git(source, "config", key, value);
  }
  await writeFile(join(source, "README.md"), "base\n");
  await git(source, "add", "--", "README.md");
  await git(source, "commit", "-m", "docs: initial");
  await git(source, "remote", "add", "origin", remote);
  await git(source, "push", "origin", "main");
  if (boundary === "merge") await git(source, "remote", "set-url", "origin", url);

  const counts = { commitObjects: 0, commit: 0, push: 0, merge: 0, retire: 0, pullRequests: 0 };
  const removals: string[][] = [];
  let crashed: Map<string, Buffer> | undefined;
  let candidate = "";
  let branch = "";
  let base = "";
  let opened = false;
  let merged = false;
  const pull = () => ({
    number: 7, html_url: prUrl, state: merged ? "closed" : "open",
    merged_at: merged ? "2026-01-01T00:00:00Z" : null, merge_commit_sha: merged ? candidate : null,
    draft: false, mergeable: true, mergeable_state: "clean",
    head: { ref: branch, sha: candidate, repo: { full_name: repository } },
    base: { ref: "main", sha: base, repo: { full_name: repository } },
  });
  // The worktree and bare remote are real. Only GitHub responses are simulated.
  const adapter: GitRunner = async (command, args, cwd, extra) => {
    if (command === "git") {
      if (args.includes("commit-tree")) counts.commitObjects++;
      const effect = args.includes("update-ref") && args.includes("deliver run") ? "commit"
        : args.includes("push") ? "push"
        : args.includes("worktree") && args.includes("remove") ? "retire" : undefined;
      if (effect === "retire") removals.push(args.slice(args.indexOf("worktree")));
      if (effect) counts[effect]++;
      const out = await runner(command, args.map(arg => arg === url && !args.includes("--get-url") ? remote : arg), cwd, extra);
      if (effect === boundary && !crashed) crashed = await snapshotDirectory(state);
      return out;
    }
    if (args[0] === "pr" && args[1] === "merge") {
      counts.merge++;
      expect(args).toEqual(expect.arrayContaining(["--match-head-commit", candidate]));
      expect(opened).toBe(true);
      expect(merged).toBe(false);
      merged = true;
      if (!crashed) crashed = await snapshotDirectory(state);
      return "";
    }
    const route = args[3];
    const repo = "repos/" + repository;
    if (route === "graphql") return JSON.stringify({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } });
    if (route === repo) return JSON.stringify({ full_name: repository, default_branch: "main", fork: false, allow_squash_merge: true, permissions: { push: true } });
    if (route.endsWith("/rules/branches/main")) return "[]";
    if (route.endsWith("/branches/main/protection")) return JSON.stringify({
      required_status_checks: { strict: true, contexts: ["ci"], checks: [{ context: "ci", app_id: 1 }] },
      enforce_admins: { enabled: true }, required_linear_history: { enabled: true },
    });
    if (route.includes("/check-runs?")) return JSON.stringify([{ total_count: 1, check_runs: [
      { head_sha: candidate, name: "ci", status: "completed", conclusion: "success", app: { id: 1 } },
    ] }]);
    if (route === repo + "/pulls" && args.includes("POST")) {
      counts.pullRequests++;
      opened = true;
      return JSON.stringify(pull());
    }
    if (route.startsWith(repo + "/pulls?")) return JSON.stringify([opened ? [pull()] : []]);
    if (route === repo + "/pulls/7" && opened) return JSON.stringify(pull());
    throw new Error("Unexpected forge operation " + route);
  };
  const clock = () => start;
  const open = () => new GitDelivery(state, adapter, undefined, clock, undefined, new ApprovalRequests(state, clock));
  const delivery = open();
  const worktree = async (id: string, using = delivery) => {
    const task = runRecord.parse({
      id, cwd: source, prompt: "Update notes", title: "Update notes", role: "developer", capability: "docs",
      complexity: null, current: null, status: "delivered", attempts: 1, suspended: {}, resumeAt: null,
      pending: null, handledError: null, userBaseline: null, attention: false, result: null, error: null,
      history: [], createdAt: 1, updatedAt: 1,
    });
    const plan = (await using.plan(source, task))!;
    const cwd = join(root, id);
    await git(source, "worktree", "add", "-b", plan.branch, cwd, plan.baseSha);
    const gitPlan = await using.attach(plan, cwd, id);
    return { ...task, gitPlan: { ...gitPlan, cwd: gitPlan.cwd! } };
  };
  const run = await worktree("interrupted");
  ({ branch, baseSha: base } = run.gitPlan);
  await writeFile(join(run.gitPlan.cwd, "README.md"), "changed\n");
  const authorize = async () => {
    const forge = boundary === "merge";
    const origin = forge ? repository : await realpath(remote);
    await writeFile(join(state, "git-projects.json"), JSON.stringify([{
      commonDir: await realpath(join(source, ".git")), base: "main", origin,
      ...(forge ? { localApproval: true } : { localDirect: true }),
      policy: { project: [
        { effect: "allow", action: "git.push", resource: origin + ":refs/heads/" + (forge ? branch : "main") },
        ...(forge ? [
          { effect: "allow", action: "pr.create", resource: origin + ":refs/heads/main" },
          { effect: "allow", action: "pr.merge", resource: origin + ":refs/heads/main" },
        ] : []),
      ] },
    }]));
  };
  const intent = async () => (await new GitOperationJournal(state).read()).operations.find(entry => entry.intent.id === run.id + "-" + boundary);
  const restart = async () => {
    expect(crashed).toBeDefined();
    await restoreDirectory(state, crashed!);
    expect(await intent()).toMatchObject({ status: "pending" });
    return open();
  };
  return { run, source, remote, state, delivery, restart, counts, removals, worktree, intent, authorize, setCandidate: (sha: string) => { candidate = sha; } };
}

describe("Git persistence faults", { timeout: 240_000 }, () => {
  it("reconciles a committed branch and releases its pending intent for another delivery", async () => {
    const f = await gitFixture("commit");
    const first = await f.delivery.deliver(f.run, local);
    expect(first.state).toBe("local");
    const { branch, baseSha } = f.run.gitPlan;
    expect(await git(f.source, "rev-parse", branch)).toBe(first.sha);
    expect(f.counts).toMatchObject({ commitObjects: 1, commit: 1, push: 0, merge: 0 });

    const restarted = await f.restart();
    const pending = (await f.intent())!.intent;
    const journal = new GitOperationJournal(f.state);
    expect(await journal.recordIntent({ ...pending, id: "other-intent" })).toBe("blocked");
    expect(await restarted.deliver(f.run, local)).toEqual(first);
    expect(await f.intent()).toMatchObject({ status: "applied" });
    expect(await git(f.source, "rev-list", "--count", baseSha + ".." + branch)).toBe("1");
    expect(f.counts).toMatchObject({ commitObjects: 1, commit: 1, push: 0, merge: 0 });

    const other = await f.worktree("next", restarted);
    await writeFile(join(other.gitPlan.cwd, "notes.md"), "next delivery\n");
    expect(await restarted.deliver(other, local)).toMatchObject({ state: "local" });
    expect(f.counts).toMatchObject({ commitObjects: 2, commit: 2, push: 0, merge: 0 });
  });

  it("observes the pushed SHA in the bare remote and never pushes again", async () => {
    const f = await gitFixture("push");
    const committed = await f.delivery.deliver(f.run, local);
    expect(committed.state).toBe("local");
    await f.authorize();
    const first = await f.delivery.deliver(f.run, direct);
    expect(first).toMatchObject({ state: "direct", sha: committed.sha });
    expect(await git(f.remote, "rev-parse", "main")).toBe(first.sha);
    expect(f.counts).toMatchObject({ commitObjects: 1, commit: 1, push: 1, merge: 0 });

    const restarted = await f.restart();
    expect(await restarted.deliver(f.run, direct)).toEqual(first);
    expect(await f.intent()).toMatchObject({ status: "applied" });
    expect(await git(f.remote, "rev-parse", "main")).toBe(first.sha);
    expect(f.counts).toMatchObject({ commitObjects: 1, commit: 1, push: 1, merge: 0 });
  });

  it("observes the approved merge without submitting it again", async () => {
    const f = await gitFixture("merge");
    const committed = await f.delivery.deliver(f.run, local);
    expect(committed.state).toBe("local");
    f.setCandidate(committed.sha!);
    await f.authorize();
    const waiting = await f.delivery.deliver(f.run, review);
    expect(waiting).toMatchObject({ state: "review", prUrl, approval: { id: expect.any(String) } });
    const approved = { ...f.run, delivery: waiting };
    expect(await f.delivery.decideApproval(approved, {
      outcome: "approved", candidateSha: committed.sha!, approvalId: waiting.approval!.id,
      policyRevision: waiting.approval!.policyRevision,
    })).toBe(true);
    const first = await f.delivery.deliver(approved, review);
    expect(first).toMatchObject({ state: "merged", sha: committed.sha, prUrl });
    expect(f.counts).toMatchObject({ commitObjects: 1, commit: 1, push: 1, merge: 1, pullRequests: 1 });

    const restarted = await f.restart();
    expect(await restarted.deliver(approved, review)).toEqual(first);
    expect(await f.intent()).toMatchObject({ status: "applied" });
    expect(f.counts).toMatchObject({ commitObjects: 1, commit: 1, push: 1, merge: 1, pullRequests: 1 });
  });

  it("settles an already removed worktree and preserves the original and an unrelated dirty checkout", async () => {
    const f = await gitFixture("retire");
    const other = await f.worktree("unrelated");
    const untouched = join(other.gitPlan.cwd, "untracked.txt");
    await writeFile(untouched, "keep me\n");
    const otherHead = await git(other.gitPlan.cwd, "rev-parse", "HEAD");
    const delivered = await f.delivery.deliver(f.run, local);
    expect(delivered.state).toBe("local");
    const run = { ...f.run, delivery: delivered };
    expect(await f.delivery.retire(run, async () => true)).toBe(true);
    await expect(access(run.gitPlan.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    expect(f.removals).toEqual([["worktree", "remove", "--", run.gitPlan.cwd]]);

    const restarted = await f.restart();
    expect(await restarted.retire(run, async () => true)).toBe(true);
    expect(await f.intent()).toMatchObject({ status: "applied" });
    expect(f.counts).toMatchObject({ commitObjects: 1, commit: 1, push: 0, merge: 0, retire: 1 });
    await expect(access(run.gitPlan.cwd)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(untouched, "utf8")).toBe("keep me\n");
    expect(await git(other.gitPlan.cwd, "rev-parse", "HEAD")).toBe(otherHead);
    expect(await readFile(join(f.source, "README.md"), "utf8")).toBe("base\n");
    expect(await git(f.source, "rev-parse", "main")).toBe(run.gitPlan.baseSha);
    expect(await git(f.source, "rev-parse", run.gitPlan.branch)).toBe(delivered.sha);
  });
});
