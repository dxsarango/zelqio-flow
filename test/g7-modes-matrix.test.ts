import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalRequests } from "../server/approval-requests";
import { GitDelivery } from "../server/git-delivery";
import { runGitCommand, type GitRunner } from "../server/git-runner";
import { runRecord, type RunDelivery } from "../shared/runs";
import { MODES } from "../shared/settings";

const runner = runGitCommand(60_000);
const git = (cwd: string, ...args: string[]) => runner("git", args, cwd).then(out => out.trim());
const folders: string[] = [];
const repository = "fixture/repo";
const url = "https://github.com/" + repository + ".git";
const moved = "f".repeat(40);
const localSettings = (mode: typeof MODES[number]) => ({
  git: { workflow: "local_only" as const }, mode, remoteAuthorization: "per_project" as const,
});
const pullRequestSettings = (mode: typeof MODES[number]) => ({
  git: { workflow: "pull_request" as const }, mode, remoteAuthorization: "per_project" as const,
});

afterEach(async () => {
  for (const path of folders.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** A real worktree and bare remote paired with a fake GitHub API and counted delivery effects. */
async function scenario(mode: typeof MODES[number], files: Record<string, string> = { "docs/notes.md": "notes\n" }) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "zelqio-g7-modes-")));
  folders.push(root);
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
  await git(source, "remote", "set-url", "origin", url);

  const pushes: (readonly string[])[] = [];
  const ghCalls: (readonly string[])[] = [];
  const merges: (readonly string[])[] = [];
  let pr: {
    number: number; html_url: string; state: string; merged_at: string | null; merge_commit_sha: string | null;
    draft: boolean; mergeable: boolean; mergeable_state: string;
    user: { login: string; id: number };
    head: { ref: string; sha: string; repo: { full_name: string } };
    base: { ref: string; sha: string; repo: { full_name: string } };
  } | undefined;
  const people = {
    author: { login: "author", id: 1, type: "User" },
    actor: { login: "actor", id: 11, type: "User" },
  };
  let candidate = "";
  let branch = "";
  let base = "";
  let run: ReturnType<typeof runRecord.parse>;
  const adapter: GitRunner = async (command, args, cwd) => {
    if (command === "git") {
      if (args.includes("push")) pushes.push([...args]);
      const remap = args.includes("push") || args.includes("ls-remote") && !args.includes("--get-url");
      return runner(command, remap ? [...args].map(arg => arg === url ? remote : arg) : args, cwd);
    }
    if (command !== "gh") throw new Error("Unexpected command " + command);
    ghCalls.push([...args]);
    if (args[0] === "pr") {
      if (args[1] !== "merge" || !pr) throw new Error("Unexpected PR operation");
      merges.push([...args]);
      pr = { ...pr, state: "closed", merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: "a".repeat(40) };
      return "";
    }
    const route = args[3];
    if (route === "graphql") return JSON.stringify({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } });
    if (route === "repos/" + repository) return JSON.stringify({
      full_name: repository, default_branch: "main", fork: false, allow_squash_merge: true, permissions: { push: true },
    });
    if (route.endsWith("/rules/branches/main")) return "[]";
    if (route === "user") return JSON.stringify(people.actor);
    if (route.endsWith("/branches/main/protection")) return JSON.stringify({
      required_status_checks: { strict: true, contexts: ["ci"], checks: [{ context: "ci", app_id: 1 }] },
      enforce_admins: { enabled: true }, required_linear_history: { enabled: true },
    });
    if (route.includes("/check-runs?")) return JSON.stringify([{ total_count: 1, check_runs: [
      { head_sha: pr?.head.sha, name: "ci", status: "completed", conclusion: "success", app: { id: 1 } },
    ] }]);
    if (route === "repos/" + repository + "/pulls" && args.includes("POST")) {
      pr = {
        number: 7, html_url: "https://github.com/" + repository + "/pull/7", state: "open", merged_at: null,
        merge_commit_sha: null, draft: false, mergeable: true, mergeable_state: "clean", user: people.author,
        head: { ref: branch, sha: candidate, repo: { full_name: repository } },
        base: { ref: "main", sha: base, repo: { full_name: repository } },
      };
      return JSON.stringify(pr);
    }
    if (route.startsWith("repos/" + repository + "/pulls?")) return JSON.stringify([pr ? [pr] : []]);
    if (route === "repos/" + repository + "/pulls/7") return JSON.stringify(pr && { ...pr, mergeable_state: "clean" });
    throw new Error("Unexpected forge operation " + route);
  };
  const clock = { now: 1_800_000_000_000 };
  const delivery = new GitDelivery(state, adapter, undefined, () => clock.now, undefined, new ApprovalRequests(state, () => clock.now));
  const task = runRecord.parse({
    id: "g7-" + mode, cwd: source, prompt: "Update the notes", title: "Update the notes", role: "developer", capability: "docs",
    complexity: null, current: null, status: "delivered", attempts: 1, suspended: {}, resumeAt: null, pending: null,
    handledError: null, userBaseline: null, attention: false, result: null, error: null, history: [], createdAt: 1, updatedAt: 1,
  });
  const plan = (await delivery.plan(source, task))!;
  const cwd = join(root, task.id);
  await git(source, "worktree", "add", "-b", plan.branch, cwd, plan.baseSha);
  run = { ...task, gitPlan: await delivery.attach(plan, cwd, task.id) };
  for (const [path, text] of Object.entries(files)) {
    await mkdir(join(cwd, path, ".."), { recursive: true });
    await writeFile(join(cwd, path), text);
  }
  branch = plan.branch;
  base = plan.baseSha;

  const grant = async (requireOwnerReview = false) => {
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "git-projects.json"), JSON.stringify([{
      commonDir: await realpath(join(source, ".git")), base: "main", origin: repository, localApproval: true,
      ...(requireOwnerReview ? { requireOwnerReview: true } : {}),
      policy: { project: [
        { effect: "allow", action: "git.push", resource: repository + ":refs/heads/docs/*" },
        { effect: "allow", action: "pr.create", resource: repository + ":refs/heads/main" },
        { effect: "allow", action: "pr.merge", resource: repository + ":refs/heads/main" },
      ] },
    }]));
  };
  const cycle = async (workflow: "local_only" | "pull_request"): Promise<RunDelivery> => {
    const result = await delivery.deliver(run, workflow === "local_only" ? localSettings(mode) : pullRequestSettings(mode));
    if (result.sha) candidate = result.sha;
    run = { ...run, delivery: result };
    return result;
  };
  const approve = async () => delivery.decideApproval(run, {
    outcome: "approved", candidateSha: candidate, policyRevision: run.delivery!.approval!.policyRevision,
    approvalId: run.delivery!.approval!.id,
  });

  return {
    approve, base, branch, cycle, delivery, ghCalls, grant, merges, moved, pushes, remote, source,
    get candidate() { return candidate; },
    get run() { return run; },
    moveHead: () => { pr!.head.sha = moved; },
  };
}

describe("G7 work-mode delivery matrix", { timeout: 240_000 }, () => {
  it.each(MODES)("delivers a local commit without push or gh in local_only for %s", async (mode) => {
    const s = await scenario(mode);
    await s.grant();
    const result = await s.cycle("local_only");

    expect(result).toMatchObject({ state: "local", sha: expect.any(String) });
    expect(await git(s.source, "log", "-1", "--format=%s", s.branch)).toBe("docs: Update the notes");
    expect(s.pushes).toHaveLength(0);
    expect(s.ghCalls).toHaveLength(0);
  });

  it.each(MODES)("denies an ungranted pull_request with zero pushes in %s", async (mode) => {
    const s = await scenario(mode);
    await s.cycle("local_only");
    const result = await s.cycle("pull_request");

    expect(result).toMatchObject({ state: "remote_denied" });
    expect(s.pushes).toHaveLength(0);
    expect(s.merges).toHaveLength(0);
    expect(s.ghCalls).toHaveLength(0);
  });

  it("keeps Review First pending for human approval and never merges", async () => {
    const s = await scenario("review_first");
    await s.cycle("local_only");
    await s.grant();
    const result = await s.cycle("pull_request");

    expect(result).toMatchObject({ state: "review", reason: "human_approval_required", approval: { id: expect.any(String) } });
    expect(s.pushes).toHaveLength(1);
    expect(s.merges).toHaveLength(0);
  });

  it("merges Auto Merge once with the exact head after green checks", async () => {
    const s = await scenario("auto_merge");
    await s.cycle("local_only");
    await s.grant();
    const result = await s.cycle("pull_request");

    expect(result).toMatchObject({ state: "merged", sha: s.candidate });
    expect(s.pushes).toHaveLength(1);
    expect(s.merges).toHaveLength(1);
    expect(s.merges[0]).toEqual(expect.arrayContaining(["--match-head-commit", s.candidate]));
  });

  it("merges Smart Review documentation but holds a sensitive path for review", async () => {
    const docs = await scenario("smart_review");
    await docs.cycle("local_only");
    await docs.grant();
    expect(await docs.cycle("pull_request")).toMatchObject({ state: "merged" });
    expect(docs.pushes).toHaveLength(1);
    expect(docs.merges).toHaveLength(1);
    expect(docs.merges[0]).toEqual(expect.arrayContaining(["--match-head-commit", docs.candidate]));

    const sensitive = await scenario("smart_review", { "src/auth.ts": "export const authenticate = () => true;\n" });
    await sensitive.cycle("local_only");
    await sensitive.grant();
    expect(await sensitive.cycle("pull_request")).toMatchObject({ state: "review", reason: "human_approval_required" });
    expect(sensitive.pushes).toHaveLength(1);
    expect(sensitive.merges).toHaveLength(0);
  });

  it("merges Autopilot documentation but holds an unclassified file for review", async () => {
    const docs = await scenario("autopilot");
    await docs.cycle("local_only");
    await docs.grant();
    expect(await docs.cycle("pull_request")).toMatchObject({ state: "merged" });
    expect(docs.pushes).toHaveLength(1);
    expect(docs.merges).toHaveLength(1);
    expect(docs.merges[0]).toEqual(expect.arrayContaining(["--match-head-commit", docs.candidate]));

    const unclassified = await scenario("autopilot", { "src/feature.ts": "export const value = 1;\n" });
    await unclassified.cycle("local_only");
    await unclassified.grant();
    expect(await unclassified.cycle("pull_request")).toMatchObject({ state: "review", reason: "unknown_risk" });
    expect(unclassified.pushes).toHaveLength(1);
    expect(unclassified.merges).toHaveLength(0);
  });

  it.each(MODES)("invalidates an owner approval after the PR head moves in %s", async (mode) => {
    const s = await scenario(mode);
    await s.cycle("local_only");
    await s.grant(true);
    const pending = await s.cycle("pull_request");
    expect(pending).toMatchObject({ state: "review", reason: "human_approval_required", approval: { id: expect.any(String) } });
    expect(await s.approve()).toBe(true);
    s.moveHead();

    expect(await s.cycle("pull_request")).toMatchObject({ state: "review", reason: "approval_invalidated", approval: undefined });
    expect(s.pushes).toHaveLength(1);
    expect(s.merges).toHaveLength(0);
  });
});