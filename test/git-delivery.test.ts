import { access, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { integrationBaseRef, runRecord, type RunRecord } from "../shared/runs";
import { defaultSettings } from "../shared/settings";
import { GitOperationJournal } from "../server/git-operation-journal";
import { DeliveryBlocked, GitDelivery, pullRequestBody, pullRequestTitle } from "../server/git-delivery";
import { GitCommandError, runGitCommand, type GitRunner } from "../server/git-runner";

const runner = runGitCommand(60_000);
const git = (cwd: string, ...args: string[]) => runner("git", args, cwd).then(out => out.trim());
const folders: string[] = [];
const folder = async () => {
  const path = await realpath(await mkdtemp(join(tmpdir(), "zelqio-git-test-")));
  folders.push(path);
  return path;
};
afterEach(async () => {
  for (const path of folders.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const task = (id: string, cwd: string, parentRunId: string | null = null) => runRecord.parse({
  id, cwd, prompt: "Update the notes", title: "Update the notes", role: "developer", capability: "docs", complexity: null,
  current: null, status: "delivered", attempts: 1, suspended: {}, resumeAt: null, pending: null, handledError: null,
  userBaseline: null, parentRunId, attention: false, result: null, error: null, history: [], createdAt: 1, updatedAt: 1,
});
const policyRun = (run: RunRecord, files: string[]): RunRecord => ({
  ...run,
  local: {
    id: "local-policy", state: "consumed", target: { provider: "local", model: "model" }, operations: "write_worktree",
    budgetMs: 300_000, localOnly: true, scopeDigest: "a".repeat(64), objective: "Make a bounded change", acceptance: "Only declared files change",
    files, proposedAt: 1, decidedAt: 1, expiresAt: 1 + 30 * 60_000, decidedBy: "policy", policyId: "window-1",
  },
});

/** The base a start from the integration branch records. */
async function integrationBase(delivery: GitDelivery, source: string) {
  const found = (await delivery.describeBase(source, "pull_request")).integration!;
  return integrationBaseRef(found.ref, found.remote);
}

async function worktree(delivery: GitDelivery, root: string, run: RunRecord) {
  const plan = (await delivery.plan(run.cwd, run))!;
  const cwd = join(root, run.id);
  await git(run.cwd, "worktree", "add", "-b", plan.branch, cwd, plan.baseSha);
  return { ...run, gitPlan: await delivery.attach(plan, cwd, run.id) };
}

async function fixture(wrap?: GitRunner) {
  const root = await folder();
  const source = join(root, "source");
  const remote = join(root, "bare.git");
  const state = join(root, "state");
  await git(root, "init", "--initial-branch=main", source);
  await git(root, "init", "--bare", "--initial-branch=main", remote);
  await git(source, "config", "user.name", "Fixture");
  await git(source, "config", "user.email", "fixture@example.invalid");
  await git(source, "config", "core.autocrlf", "false");
  await writeFile(join(source, "README.md"), "base\n");
  await git(source, "add", "--", "README.md");
  await git(source, "commit", "-m", "docs: initial");
  await git(source, "remote", "add", "origin", remote);
  await git(source, "push", "origin", "main");
  const delivery = new GitDelivery(state, wrap ?? runner);
  const commonDir = await git(source, "rev-parse", "--path-format=absolute", "--git-common-dir");
  const origin = await realpath(remote);
  const authorize = async () => {
    await writeFile(join(state, "git-projects.json"), JSON.stringify([{
      commonDir, base: "main", origin, localDirect: true,
      policy: { project: [{ effect: "allow", action: "git.push", resource: origin + ":refs/heads/main" }] },
    }]));
  };
  return { root, source, remote, state, delivery, authorize };
}

describe("Pull request titles", () => {
  it("keeps the requested Conventional Commit type instead of the capability default", () => {
    expect(pullRequestTitle("fix: do not list the agent outcome as a local check", "docs"))
      .toBe("fix: do not list the agent outcome as a local check");
    expect(pullRequestTitle("feat: add the option", "implement")).toBe("feat: add the option");
  });

  it.each(["fix", "feat", "docs", "refactor", "test", "chore", "perf", "build", "ci", "style", "revert"])(
    "preserves an explicit %s type", type => {
      expect(pullRequestTitle(`${type}: keep this type`, "implement")).toBe(`${type}: keep this type`);
    });

  it.each([
    ["feat(api): add endpoint", "feat(api): add endpoint"],
    ["refactor(core)!: drop the legacy path", "refactor(core)!: drop the legacy path"],
    ["fix!: stop reading the stale cache", "fix!: stop reading the stale cache"],
  ])("keeps a valid scope or breaking marker from %s", (title, expected) => {
    expect(pullRequestTitle(title, "docs")).toBe(expected);
  });

  it.each([
    ["Update the notes", "docs", "docs: Update the notes"],
    ["Update the notes", "test", "test: Update the notes"],
    ["Update the notes", "implement", "feat: Update the notes"],
    ["update: keep the notes", "docs", "docs: keep the notes"],
    ["fix(scope: malformed", "docs", "docs: deliver task changes"],
    ["fixup: not a header", "docs", "docs: not a header"],
  ])("falls back to the capability default for %s", (title, capability, expected) => {
    expect(pullRequestTitle(title, capability as "docs" | "test" | "implement")).toBe(expected);
  });

  it("emits one prefix", () => {
    const title = pullRequestTitle("fix: fix the build", "test");
    expect(title).toBe("fix: fix the build");
    expect(title.match(/^fix:/g)).toHaveLength(1);
  });

  it("keeps private or secret text out of a scope and the subject", () => {
    expect(pullRequestTitle("fix(/Users/me/project): note", "implement")).toBe("fix: note");
    expect(pullRequestTitle("fix(token ghp_" + "a".repeat(36) + "): note", "implement")).toBe("fix: note");
    expect(pullRequestTitle("fix: C:\\Users\\me\\project", "implement")).toBe("fix: deliver task changes");
  });
});

describe("Pull request descriptions", () => {
  const candidate = "a".repeat(40);
  const base = { files: ["server/a.ts", "test/a.test.ts"], candidate, reviews: undefined, tasks: [] };

  it("states the files and the commit without claiming checks", () => {
    const body = pullRequestBody(base);
    expect(body).not.toContain("Second paragraph");
    expect(body).toContain("2 files changed:");
    expect(body).toContain("- `server/a.ts`");
    expect(body).toContain("`" + candidate + "`");
    expect(body).toContain("No review is recorded for this commit.");
    expect(body).toContain("no result is recorded at publication time");
    expect(body).not.toMatch(/passed|green|CI passed/i);
  });

  it.each([
    [[{ sha: candidate, reviewerRunId: "r", verdict: "approved", independent: true, at: 1 }], "An independent review approved this exact commit."],
    [[{ sha: candidate, reviewerRunId: "r", verdict: "approved", independent: false, at: 1 }], "could not confirm that it was independent"],
    [[{ sha: candidate, reviewerRunId: "r", verdict: "changes_requested", independent: true, at: 1 }], "requested changes"],
    [[{ sha: "b".repeat(40), reviewerRunId: "r", verdict: "approved", independent: true, at: 1 }], "No review is recorded for this commit."],
  ] as const)("reports a review of the exact commit only (%#)", (reviews, text) => {
    expect(pullRequestBody({ ...base, reviews: [...reviews] })).toContain(text);
  });

  it("lists the delegated tasks from recorded facts and never their text", () => {
    const body = pullRequestBody({ ...base, tasks: [
      { capability: "implement", status: "delivered", delivery: "integrated" },
      { capability: "test", status: "delivered", delivery: "no_changes" },
    ] });
    expect(body).toContain("- Implementation: delivered (integrated)");
    expect(body).toContain("- QA: delivered (no changes)");
  });

  it("never copies agent text, caps long lists and drops private file names and control characters", () => {
    const body = pullRequestBody({ ...base, files: Array.from({ length: 25 }, (_, index) => "src/f" + index + ".ts").concat("docs/co-authored-by.md") });
    expect(body).toContain("and 5 more");
    expect(body).not.toMatch(/Users|co-authored/i);
    expect(pullRequestBody({ ...base, files: ["a.ts\u0000b"] })).not.toContain("\u0000");
  });

  it("stays within a bounded size even with very long paths and many tasks", () => {
    const body = pullRequestBody({ ...base, files: Array.from({ length: 40 }, (_, index) => "d/".repeat(600) + index), tasks: Array.from({ length: 8 }, () => ({ capability: "test" as const, status: "delivered" as const, delivery: "no_changes" as const })) });
    expect(body.length).toBeLessThanOrEqual(6000);
    expect(body).not.toContain("d/d/d/d/");
  });

  it("shows a change request next to an approval of the same commit", () => {
    const body = pullRequestBody({ ...base, reviews: [
      { sha: candidate, reviewerRunId: "r1", verdict: "approved", independent: true, at: 1 },
      { sha: candidate, reviewerRunId: "r2", verdict: "changes_requested", independent: true, at: 2 }] });
    expect(body).toContain("approved this exact commit. A review requested changes");
  });
});

describe("Git workspace discovery", () => {
  it.each([
    "fatal: not a git repository (or any of the parent directories): .git",
    "fatal: not a git repository (or any parent up to mount point /)\nStopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).",
  ])("recognizes a non-Git directory from %s", async message => {
    const cwd = await folder();
    const delivery = new GitDelivery(cwd, async () => { throw new GitCommandError("git", 128, message); });
    expect(await delivery.workspaceRepository(cwd)).toEqual({ kind: "directory", cwd });
    await expect(delivery.plan(cwd, task("plain", cwd))).resolves.toBeUndefined();
  });

  it("keeps a dangling .git link unverifiable", async () => {
    const cwd = await folder();
    await writeFile(join(cwd, ".git"), "gitdir: missing-git-directory\n");
    const delivery = new GitDelivery(cwd, runner);
    expect(await delivery.workspaceRepository(cwd)).toEqual({ kind: "unverifiable" });
    // Git words this differently per platform; what matters is that it is not read as a directory without Git.
    await expect(delivery.plan(cwd, task("dangling", cwd))).rejects.toThrow(/not a git repository:|gitfile does not point/i);
  });
});

describe("Git delivery in real linked worktrees", { timeout: 240_000 }, () => {
  it("describes the base of a checkout against the integration branch without touching it", async () => {
    const { source, delivery, authorize, state } = await fixture();
    const main = await git(source, "rev-parse", "HEAD");
    const commit = async (name: string) => {
      await writeFile(join(source, name), name + "\n");
      await git(source, "add", "--", name);
      await git(source, "commit", "-m", "docs: " + name);
    };
    // Without a grant or a remote default branch there is nothing to compare with.
    expect(await delivery.describeBase(source, "pull_request")).toMatchObject({ ref: "refs/heads/main", sha: main, uncommitted: 0, integration: null });
    await git(source, "remote", "set-head", "origin", "main");
    expect((await delivery.describeBase(source, "pull_request")).integration).toMatchObject({ ref: "origin/main", behind: 0, ahead: 0 });

    // An older topic branch: main moved on after it was created.
    await git(source, "switch", "-c", "old/topic");
    await commit("topic.md");
    await git(source, "switch", "main");
    await commit("later.md");
    await git(source, "push", "origin", "main");
    await git(source, "switch", "old/topic");
    await writeFile(join(source, "draft.md"), "draft\n");
    const head = await git(source, "rev-parse", "HEAD");
    expect(await delivery.describeBase(source, "pull_request")).toMatchObject({
      ref: "refs/heads/old/topic", sha: head, uncommitted: 1, integration: { ref: "origin/main", behind: 1, ahead: 1 },
    });
    expect(await git(source, "branch", "--show-current")).toBe("old/topic");
    expect(await git(source, "status", "--porcelain")).toBe("?? draft.md");

    // The project's declared integration branch wins over the remote default.
    await git(source, "push", "origin", main + ":refs/heads/develop");
    await mkdir(state, { recursive: true });
    await authorize();
    const grants = JSON.parse(await readFile(join(state, "git-projects.json"), "utf8")) as { base: string }[];
    await writeFile(join(state, "git-projects.json"), JSON.stringify([{ ...grants[0], base: "develop" }]));
    expect((await delivery.describeBase(source, "pull_request")).integration).toMatchObject({ ref: "origin/develop", behind: 0, ahead: 1 });
    // A fork integrates into upstream: without that ref there is nothing to compare with, never origin in its place.
    expect((await delivery.describeBase(source, "fork")).integration).toBeNull();
    await git(source, "update-ref", "refs/remotes/upstream/develop", head);
    // A tracking ref left behind by a remote that is not configured is not offered.
    expect((await delivery.describeBase(source, "fork")).integration).toBeNull();
    await git(source, "remote", "add", "upstream", "https://github.com/fixture/upstream.git");
    expect((await delivery.describeBase(source, "fork")).integration).toMatchObject({ ref: "upstream/develop", behind: 0, ahead: 0 });
    expect((await delivery.describeBase(source, "pull_request")).integration).toMatchObject({ ref: "origin/develop" });
  });

  it("takes a base from the integration branch while the checkout stays elsewhere and its local branch lags", async () => {
    const { root, source, remote, delivery } = await fixture();
    const old = await git(source, "rev-parse", "HEAD");
    await git(source, "switch", "-c", "other/work");
    // The remote moves on; the local main stays behind.
    await git(source, "commit", "--allow-empty", "-m", "docs: later");
    const tip = await git(source, "rev-parse", "HEAD");
    await git(source, "push", "origin", "HEAD:main");
    await git(source, "reset", "--hard", old);
    await git(source, "remote", "set-head", "origin", "main");
    await writeFile(join(source, "draft.md"), "draft\n");
    expect((await delivery.describeBase(source, "pull_request")).integration).toMatchObject({ ref: "origin/main", sha: tip, behind: 1 });

    const task_ = task("integration", source);
    const plan = { ...(await delivery.plan(source, task_))!, baseRef: await integrationBase(delivery, source), baseSha: tip };
    await expect(delivery.requireBase(plan, "pull_request")).resolves.toBeUndefined();
    // A queued start asks again: repointing the remote leaves the tracking ref in place and is still refused.
    await git(source, "remote", "set-url", "origin", join(root, "elsewhere.git"));
    await expect(delivery.requireBase(plan, "pull_request")).rejects.toThrow("base_diverged");
    await git(source, "remote", "set-url", "origin", remote);
    // So is another integration branch declared meanwhile, or another workflow, even at the same commit.
    await git(source, "update-ref", "refs/remotes/origin/release", tip);
    await git(source, "remote", "set-head", "origin", "release");
    await expect(delivery.requireBase(plan, "pull_request")).rejects.toThrow("base_diverged");
    await git(source, "remote", "set-head", "origin", "main");
    await expect(delivery.requireBase(plan, "fork")).rejects.toThrow("base_diverged");
    const cwd = join(root, "integration");
    await git(source, "worktree", "add", "-b", plan.branch, cwd, plan.baseSha);
    const run = { ...task_, gitPlan: await delivery.attach(plan, cwd, "integration") };
    await writeFile(join(cwd, "README.md"), "from integration\n");
    expect((await delivery.deliver(run, defaultSettings())).state).toBe("local");
    expect(await git(source, "rev-parse", plan.branch + "^")).toBe(tip);
    expect(await git(source, "branch", "--show-current")).toBe("other/work");
    expect(await git(source, "rev-parse", "main")).toBe(old);
    expect(await git(source, "status", "--porcelain")).toBe("?? draft.md");
    expect(await git(remote, "rev-parse", "main")).toBe(tip);

    // Only the chosen ref anchors it: another ref still holding the commit does not, nor does a local branch of the same name.
    await git(source, "update-ref", "refs/remotes/upstream/main", tip);
    await git(source, "update-ref", "refs/heads/keep", tip);
    await git(source, "update-ref", "refs/remotes/origin/main", old);
    await expect(delivery.requireBase(plan, "pull_request")).rejects.toThrow("base_diverged");
    // And a local branch is never anchored by a fetched ref.
    await expect(delivery.requireBase({ ...plan, baseRef: "refs/heads/main" })).rejects.toThrow("base_diverged");

    // Git refuses the recorded name, so no branch can ever pass for it.
    await expect(git(source, "update-ref", plan.baseRef, tip)).rejects.toThrow();
    // A removed ref is not replaced by a branch whose name ends the same way.
    await git(source, "update-ref", "-d", "refs/remotes/origin/main");
    await git(source, "update-ref", "refs/heads/refs/remotes/origin/main", tip);
    await expect(delivery.requireBase(plan, "pull_request")).rejects.toThrow("base_diverged");
    expect((await delivery.describeBase(source, "pull_request")).integration).toBeNull();
    // Nor is a remote HEAD that points at a local branch an integration branch.
    await git(source, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/heads/main");
    expect((await delivery.describeBase(source, "pull_request")).integration).toBeNull();
  });

  it("delivers an integration base only into the branch that was chosen", async () => {
    const { root, source, remote, delivery, authorize, state } = await fixture();
    const task_ = task("chosen", source);
    await git(source, "remote", "set-head", "origin", "main");
    const plan = { ...(await delivery.plan(source, task_))!, baseRef: await integrationBase(delivery, source) };
    const cwd = join(root, "chosen");
    await git(source, "worktree", "add", "-b", plan.branch, cwd, plan.baseSha);
    const run = { ...task_, gitPlan: await delivery.attach(plan, cwd, "chosen") };
    await writeFile(join(cwd, "README.md"), "chosen\n");
    await delivery.deliver(run, defaultSettings()); // create the state directory and commit
    // The grant is later pointed at another branch holding the same commit.
    await git(source, "push", "origin", plan.baseSha + ":refs/heads/release");
    await authorize();
    const grants = JSON.parse(await readFile(join(state, "git-projects.json"), "utf8")) as { origin: string }[];
    await writeFile(join(state, "git-projects.json"), JSON.stringify([{ ...grants[0], base: "release",
      policy: { project: [{ effect: "allow", action: "git.push", resource: grants[0]!.origin + ":refs/heads/release" }] } }]));
    const direct = { git: { workflow: "direct" as const }, mode: "auto_merge" as const, remoteAuthorization: "per_project" as const };
    expect(await delivery.deliver(run, direct)).toMatchObject({ state: "blocked", reason: "integration_target_changed" });
    expect(await git(remote, "rev-parse", "release")).toBe(plan.baseSha);
    // The remote is repointed to another repository holding the same commit, and the grant follows it.
    const other = join(root, "other.git");
    await git(root, "clone", "--bare", remote, other);
    const elsewhere = await realpath(other);
    await git(source, "remote", "set-url", "origin", elsewhere);
    await writeFile(join(state, "git-projects.json"), JSON.stringify([{ ...grants[0], origin: elsewhere,
      policy: { project: [{ effect: "allow", action: "git.push", resource: elsewhere + ":refs/heads/main" }] } }]));
    expect(await delivery.deliver(run, direct)).toMatchObject({ state: "blocked", reason: "integration_target_changed" });
    expect(await git(other, "rev-parse", "main")).toBe(plan.baseSha);
    await git(source, "remote", "set-url", "origin", remote);
    await authorize();
    expect((await delivery.deliver(run, direct)).state).toBe("direct");
  });

  it("asks for the base branch before a worktree is created", async () => {
    const { source, delivery } = await fixture();
    await git(source, "switch", "-c", "short/lived");
    const plan = (await delivery.plan(source, task("pinned", source)))!;
    await expect(delivery.requireBase(plan)).resolves.toBeUndefined();
    await git(source, "switch", "main");
    await git(source, "branch", "-D", "short/lived");
    await expect(delivery.requireBase(plan)).rejects.toThrow("base_diverged");
  });

  it("commits and retires a local run while preserving its branch and original checkout", async () => {
    const { root, source, remote, delivery } = await fixture();
    const run = await worktree(delivery, root, task("local", source));
    await writeFile(join(run.gitPlan.cwd!, "README.md"), "local change\n");
    const result = await delivery.deliver(run, defaultSettings());
    expect(result.state).toBe("local");
    expect(await git(source, "log", "-1", "--format=%s", run.gitPlan.branch)).toBe("docs: Update the notes");
    expect(await delivery.retire({ ...run, delivery: result }, async () => true)).toBe(true);
    expect(await git(source, "rev-parse", run.gitPlan.branch)).toBe(result.sha);
    expect(await git(remote, "rev-parse", "main")).toBe(run.gitPlan.baseSha);
    expect(await readFile(join(source, "README.md"), "utf8")).toBe("base\n");
  });

  it.each([
    ["an undeclared file", "outside.txt", ["README.md"]],
    ["a protected file", "server/local-policy.ts", ["server/local-policy.ts"]],
    ["a different spelling", "outside.txt", ["Outside.txt"]],
  ])("retains and blocks a policy write that changes %s", async (_name, changedPath, files) => {
    const { root, source, delivery } = await fixture();
    const run = policyRun(await worktree(delivery, root, task("policy-write", source)), files);
    const destination = join(run.gitPlan!.cwd!, changedPath);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, "policy scoped change\n");
    const result = await delivery.deliver(run, defaultSettings());
    expect(result).toMatchObject({ state: "blocked", reason: "local_scope_violation", retained: true });
    expect(await git(run.gitPlan!.cwd!, "diff", "--cached", "--name-only")).toBe("");
    expect(await git(source, "rev-parse", run.gitPlan!.branch)).toBe(run.gitPlan!.baseSha);
    expect(await readFile(destination, "utf8")).toBe("policy scoped change\n");
  });

  it("refuses policy delivery of a commit made outside the delivery journal", async () => {
    const { root, source, delivery } = await fixture();
    const run = policyRun(await worktree(delivery, root, task("policy-external-commit", source)), ["README.md"]);
    const cwd = run.gitPlan!.cwd!;
    await writeFile(join(cwd, "outside.txt"), "out of scope\n");
    await git(cwd, "add", "--", "outside.txt");
    await git(cwd, "commit", "-m", "docs: unrelated change");
    expect(await delivery.deliver(run, defaultSettings())).toMatchObject({ state: "blocked", reason: "local_scope_violation", retained: true });
  });

  it("commits a policy write whose changed paths stay inside the declared scope", async () => {
    const { root, source, remote, delivery } = await fixture();
    const run = policyRun(await worktree(delivery, root, task("policy-clean", source)), ["README.md"]);
    await writeFile(join(run.gitPlan!.cwd!, "README.md"), "scoped change\n");
    const result = await delivery.deliver(run, { ...defaultSettings(), mode: "autopilot", git: { workflow: "direct" } });
    expect(result).toMatchObject({ state: "local", sha: expect.any(String) });
    expect(await git(remote, "rev-parse", "main")).toBe(run.gitPlan!.baseSha);
    expect(await git(source, "show", `${result.sha!}:README.md`)).toBe("scoped change");
  });

  it("retires a delivered worktree whose only ignored content is a top-level node_modules", async () => {
    const { root, source, delivery } = await fixture();
    const run = await worktree(delivery, root, task("deps", source));
    const cwd = run.gitPlan.cwd!;
    await writeFile(join(cwd, ".gitignore"), "node_modules/\n");
    const result = await delivery.deliver(run, defaultSettings());
    expect(result.state).toBe("local");
    await mkdir(join(cwd, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(cwd, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    expect(await delivery.retire({ ...run, delivery: result }, async () => true)).toBe(true);
    expect(await access(cwd).then(() => true, () => false)).toBe(false);
    expect(await git(source, "rev-parse", run.gitPlan.branch)).toBe(result.sha);
  });

  it("keeps a delivered worktree that holds any other ignored file", async () => {
    const { root, source, delivery } = await fixture();
    const run = await worktree(delivery, root, task("secret", source));
    const cwd = run.gitPlan.cwd!;
    await writeFile(join(cwd, ".gitignore"), "node_modules/\n.env\n");
    const result = await delivery.deliver(run, defaultSettings());
    expect(result.state).toBe("local");
    await mkdir(join(cwd, "node_modules", "pkg"), { recursive: true });
    await writeFile(join(cwd, "node_modules", "pkg", "index.js"), "module.exports = 1;\n");
    await writeFile(join(cwd, ".env"), "LOCAL=1\n");
    expect(await delivery.retire({ ...run, delivery: result }, async () => true)).toBe(false);
    expect(await readFile(join(cwd, ".env"), "utf8")).toBe("LOCAL=1\n");
  });

  it("keeps dirty cancelled worktrees and refuses credential paths before staging", async () => {
    const { root, source, delivery } = await fixture();
    const run = await worktree(delivery, root, task("dirty", source));
    await writeFile(join(run.gitPlan.cwd!, "credentials.fixture"), "fixture only");
    expect(await delivery.deliver(run, defaultSettings())).toMatchObject({ state: "blocked", reason: "sensitive_content" });
    expect(await git(run.gitPlan.cwd!, "diff", "--cached", "--name-only")).toBe("");
    expect(await delivery.retire({ ...run, status: "cancelled" }, async () => true)).toBe(false);
    expect(await readFile(join(run.gitPlan.cwd!, "credentials.fixture"), "utf8")).toBe("fixture only");
  });

  it("falls back to a local commit when the project has no destination grant", async () => {
    const { root, source, remote, delivery } = await fixture();
    const run = await worktree(delivery, root, task("no-grant", source));
    await writeFile(join(run.gitPlan.cwd!, "README.md"), "local change\n");
    expect(await delivery.deliver(run, { git: { workflow: "direct" }, mode: "autopilot", remoteAuthorization: "per_project" }))
      .toMatchObject({ state: "remote_denied" });
    expect(await git(remote, "rev-parse", "main")).toBe(run.gitPlan.baseSha);
  });

  describe("Autopilot direct delivery", () => {
    /** Delivers one change directly with a destination grant and counts the pushes the delivery makes. */
    async function direct(mode: "autopilot" | "auto_merge", files: Record<string, string>, grant = true) {
      const pushes: string[][] = [];
      const counting: GitRunner = async (command, args, cwd) => {
        if (args.includes("push")) pushes.push([...args]);
        return runner(command, args, cwd);
      };
      const { root, source, remote, delivery, authorize } = await fixture(counting);
      const run = await worktree(delivery, root, task(`${mode}-${grant ? "grant" : "none"}`, source));
      for (const [path, text] of Object.entries(files)) {
        await mkdir(join(run.gitPlan.cwd!, path, ".."), { recursive: true });
        await writeFile(join(run.gitPlan.cwd!, path), text);
      }
      await delivery.deliver(run, defaultSettings()); // create the state directory and commit
      if (grant) await authorize();
      const result = await delivery.deliver(run, { git: { workflow: "direct" }, mode, remoteAuthorization: "per_project" });
      return { result, pushes, remote, base: run.gitPlan.baseSha };
    }
    const unclassified = { "src/feature.ts": "export const value = 1;\n" };

    it("stops for review on a file it cannot classify while Auto Merge integrates the same change", async () => {
      const stopped = await direct("autopilot", unclassified);
      expect(stopped.result).toMatchObject({ state: "review", reason: "unknown_risk" });
      expect(stopped.pushes).toEqual([]);
      expect(await git(stopped.remote, "rev-parse", "main")).toBe(stopped.base);

      const merged = await direct("auto_merge", unclassified);
      expect(merged.result).toMatchObject({ state: "direct" });
      expect(merged.pushes).toHaveLength(1);
      expect(await git(merged.remote, "rev-parse", "main")).toBe(merged.result.sha);
    });

    it("still integrates a documentation-only change", async () => {
      const { result, pushes, remote } = await direct("autopilot", { "docs/notes.md": "notes\n" });
      expect(result).toMatchObject({ state: "direct" });
      expect(pushes).toHaveLength(1);
      expect(await git(remote, "rev-parse", "main")).toBe(result.sha);
    });

    it("denies the delivery and pushes nothing without a destination grant", async () => {
      const { result, pushes, remote, base } = await direct("autopilot", { "docs/notes.md": "notes\n" }, false);
      expect(result).toMatchObject({ state: "remote_denied" });
      expect(pushes).toEqual([]);
      expect(await git(remote, "rev-parse", "main")).toBe(base);
    });
  });

  describe("Autopilot bounded iterations after the remote base moved", () => {
    const direct = (mode: "autopilot" | "auto_merge" | "smart_review" | "review_first") =>
      ({ git: { workflow: "direct" as const }, mode, remoteAuthorization: "per_project" as const });
    const autopilot = direct("autopilot");

    /** A direct delivery that is committed and authorized; `land` moves the remote base from a separate clone. */
    async function moving(files: Record<string, string> = { "docs/notes.md": "notes\n" },
      hooks: { version?: string; before?: (args: readonly string[]) => Promise<void> } = {}) {
      const pushes: string[][] = [];
      const versions: string[][] = [];
      const counting: GitRunner = async (command, args, cwd) => {
        if (args.includes("push")) pushes.push([...args]);
        if (args[0] === "--version") versions.push([...args]);
        if (args[0] === "--version" && hooks.version) return `git version ${hooks.version}\n`;
        await hooks.before?.(args);
        return runner(command, args, cwd);
      };
      const f = await fixture(counting);
      let run = await worktree(f.delivery, f.root, task("moving", f.source));
      const cwd = run.gitPlan!.cwd!;
      for (const [path, text] of Object.entries(files)) {
        await mkdir(join(cwd, path, ".."), { recursive: true });
        await writeFile(join(cwd, path), text);
      }
      const committed = await f.delivery.deliver(run, defaultSettings());
      run = { ...run, delivery: { state: "pending", sha: committed.sha } };
      await f.authorize();
      const other = join(f.root, "other");
      await git(f.root, "clone", f.remote, other);
      await git(other, "config", "user.name", "Other");
      await git(other, "config", "user.email", "other@example.invalid");
      const land = async (path: string, text: string) => {
        await mkdir(join(other, path, ".."), { recursive: true });
        await writeFile(join(other, path), text);
        await git(other, "add", "--", path);
        await git(other, "commit", "-m", "docs: upstream " + path);
        await git(other, "push", "origin", "main");
        return git(other, "rev-parse", "HEAD");
      };
      const cycle = async (settings = autopilot, using = f.delivery) => {
        const result = await using.deliver(run, settings);
        run = { ...run, delivery: result };
        return result;
      };
      return { ...f, pushes, versions, cwd, land, cycle, committed: committed.sha!, get run() { return run; } };
    }

    it("builds one new candidate on the moved base, bumps the counter and then delivers it", async () => {
      const t = await moving();
      const newBase = await t.land("docs/other.md", "other\n");
      const first = await t.cycle();
      expect(first).toMatchObject({ state: "pending", iteration: 1 });
      expect(first.nextAt).toBeUndefined();
      expect(first.sha).not.toBe(t.committed);
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(first.sha);
      expect(await git(t.cwd, "rev-parse", "HEAD^")).toBe(newBase);
      expect(await git(t.cwd, "status", "--porcelain")).toBe("");
      expect(t.pushes).toEqual([]);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);

      const second = await t.cycle();
      expect(second).toMatchObject({ state: "direct", sha: first.sha, iteration: 1 });
      expect(t.pushes).toHaveLength(1);
      expect(t.pushes[0].join(" ")).not.toMatch(/--force|\+refs|--force-with-lease/);
      expect(await git(t.remote, "rev-parse", "main")).toBe(first.sha);
      expect(await git(t.remote, "show", "main:docs/other.md")).toBe("other");
      expect(await git(t.remote, "show", "main:docs/notes.md")).toBe("notes");
    });

    it("never rewrites a branch that already exists on the remote, even without a recorded plan", async () => {
      const t = await moving();
      const branch = await git(t.cwd, "rev-parse", "--abbrev-ref", "HEAD");
      await git(t.cwd, "push", "origin", `HEAD:refs/heads/${branch}`);
      const newBase = await t.land("docs/other.md", "other\n");
      const result = await t.cycle();
      expect(result).toMatchObject({ state: "blocked", reason: "remote_ref_changed" });
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
    });

    it("stops for review and leaves the checkout untouched when the rebase conflicts", async () => {
      const t = await moving({ "README.md": "mine\n" });
      const newBase = await t.land("README.md", "upstream\n");
      const result = await t.cycle();
      expect(result).toMatchObject({ state: "review", reason: "autopilot_conflict", sha: t.committed });
      expect(result.nextAt).toBeUndefined();
      expect(result.iteration).toBeUndefined();
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
      expect(await git(t.cwd, "status", "--porcelain")).toBe("");
      expect(await readFile(join(t.cwd, "README.md"), "utf8")).toBe("mine\n");
      expect(t.pushes).toEqual([]);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
    });

    it("ends in review with autopilot_exhausted and no schedule after three new candidates", async () => {
      const t = await moving();
      for (const index of [1, 2, 3]) {
        await t.land(`docs/moved-${index}.md`, "moved\n");
        expect(await t.cycle()).toMatchObject({ state: "pending", iteration: index });
      }
      const last = t.run.delivery!.sha;
      const newBase = await t.land("docs/moved-4.md", "moved\n");
      const result = await t.cycle();
      expect(result).toMatchObject({ state: "review", reason: "autopilot_exhausted", iteration: 3, sha: last });
      expect(result.nextAt).toBeUndefined();
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(last);
      expect(t.pushes).toEqual([]);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
    });

    it("does not repeat a rebase after a restart, even when its result was not saved", async () => {
      const t = await moving();
      await t.land("docs/other.md", "other\n");
      const stale = t.run;
      const first = await t.cycle();
      const restarted = new GitDelivery(t.state, runner);
      // The saved result is used as it is.
      expect(await restarted.deliver(t.run, autopilot)).toMatchObject({ state: "direct", sha: first.sha, iteration: 1 });
      expect(await git(t.remote, "rev-parse", "main")).toBe(first.sha);
      // The rebase was applied but the manager lost its result: the recorded plan is continued, not run again.
      const again = await new GitDelivery(t.state, runner).deliver(stale, autopilot);
      expect(again).toMatchObject({ state: "pending", sha: first.sha, iteration: 1 });
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(first.sha);
      expect(await git(t.cwd, "rev-list", "--count", "HEAD")).toBe("3");
    });

    it("never retries a hard stop and spends no iteration on it", async () => {
      const unknown = await moving({ "src/feature.ts": "export const value = 1;\n" });
      expect(await unknown.cycle()).toMatchObject({ state: "review", reason: "unknown_risk" });
      expect(unknown.run.delivery!.nextAt).toBeUndefined();
      expect(unknown.run.delivery!.iteration).toBeUndefined();
      expect(await unknown.cycle()).toMatchObject({ state: "review", reason: "unknown_risk", sha: unknown.committed });

      const sensitive = await moving({ ".github/workflows/ci.yml": "name: ci\n" });
      expect(await sensitive.cycle()).toMatchObject({ state: "review", reason: "human_approval_required", sha: sensitive.committed });
      expect(sensitive.run.delivery!.nextAt).toBeUndefined();

      // After an iteration the hard stop of the new candidate is final: no further candidate is produced for it.
      const after = await moving({ "src/feature.ts": "export const value = 1;\n" });
      await after.land("docs/other.md", "other\n");
      const rebased = await after.cycle();
      expect(rebased).toMatchObject({ state: "pending", iteration: 1 });
      expect(await after.cycle()).toMatchObject({ state: "review", reason: "unknown_risk", sha: rebased.sha, iteration: 1 });
      expect(await after.cycle()).toMatchObject({ state: "review", reason: "unknown_risk", sha: rebased.sha, iteration: 1 });
      expect(after.pushes).toEqual([]);

      const unsafe = await moving();
      await unsafe.land("docs/other.md", "other\n");
      await git(unsafe.source, "config", "filter.x.clean", "echo planted");
      expect(await unsafe.cycle()).toMatchObject({ state: "blocked", reason: "unsafe_git_config" });
      expect(await git(unsafe.cwd, "rev-parse", "HEAD")).toBe(unsafe.committed);
    });

    it.each(["auto_merge", "smart_review", "review_first"] as const)("leaves %s exactly as it was when the base moved", async mode => {
      const t = await moving();
      const newBase = await t.land("docs/other.md", "other\n");
      const result = await t.cycle(direct(mode));
      expect(result).toMatchObject({ state: "blocked", reason: "remote_base_changed", sha: t.committed });
      expect(result.iteration).toBeUndefined();
      expect(result.nextAt).toBeUndefined();
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
      expect(t.pushes).toEqual([]);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
    });

    it("keeps a delivery without a destination grant denied after the base moved", async () => {
      const t = await moving();
      await rm(join(t.state, "git-projects.json"));
      await t.land("docs/other.md", "other\n");
      expect(await t.cycle()).toMatchObject({ state: "remote_denied", sha: t.committed });
    });

    it("stops with remote_base_changed when the push of this delivery is already recorded", async () => {
      const t = await moving();
      expect(await t.cycle()).toMatchObject({ state: "direct", sha: t.committed });
      await git(join(t.root, "other"), "pull", "--ff-only", "origin", "main");
      const newBase = await t.land("docs/other.md", "other\n");
      const result = await t.cycle();
      expect(result).toMatchObject({ state: "blocked", reason: "remote_base_changed", sha: t.committed });
      expect(result.nextAt).toBeUndefined();
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
      expect(t.pushes).toHaveLength(1);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
    });

    it("stops with remote_base_changed when a pull request plan is already recorded", async () => {
      const t = await moving();
      const file = join(t.state, "git-delivery-plans.json");
      const stored = JSON.parse(await readFile(file, "utf8"));
      stored.data.plans["moving-pr"] = { id: "moving-pr", repository: "r", targetRef: "refs/zelqio/pr/moving",
        previousSha: t.run.gitPlan!.baseSha, expectedSha: t.committed };
      await writeFile(file, JSON.stringify(stored));
      const newBase = await t.land("docs/other.md", "other\n");
      const result = await t.cycle(autopilot, new GitDelivery(t.state, runner));
      expect(result).toMatchObject({ state: "blocked", reason: "remote_base_changed", sha: t.committed });
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
      expect(t.pushes).toEqual([]);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
    });

    it("refuses to reset over a change that appears just before the reset and loses nothing", async () => {
      const at = { cwd: "" };
      const t = await moving({ "docs/notes.md": "notes\n" }, { before: async args => {
        if (at.cwd && args.includes("reset")) await writeFile(join(at.cwd, "README.md"), "local edit\n");
      } });
      at.cwd = t.cwd;
      const newBase = await t.land("README.md", "upstream\n");
      const result = await t.cycle();
      expect(result).toMatchObject({ state: "blocked", sha: t.committed });
      expect(result.iteration).toBeUndefined();
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
      expect(await readFile(join(t.cwd, "README.md"), "utf8")).toBe("local edit\n");
      expect(await readFile(join(t.cwd, "docs", "notes.md"), "utf8")).toBe("notes\n");
      expect(t.pushes).toEqual([]);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
    });

    it("ends in no_changes when the net change is already in the new base, and the worktree can still be retired", async () => {
      const t = await moving();
      const newBase = await t.land("docs/notes.md", "notes\n");
      const result = await t.cycle();
      expect(result).toEqual({ state: "no_changes", sha: t.committed });
      expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
      expect(t.pushes).toEqual([]);
      expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
      expect(await t.delivery.retire(t.run, async () => true)).toBe(true);
      expect(await access(t.cwd).then(() => true, () => false)).toBe(false);
      expect(await git(t.source, "rev-parse", t.run.gitPlan!.branch)).toBe(t.committed);
    });

    describe("git version for the Autopilot rebase", () => {
      it("blocks with git_too_old on Git older than 2.40, without polling, and reads the version once", async () => {
        const t = await moving(undefined, { version: "2.39.0" });
        const newBase = await t.land("docs/other.md", "other\n");
        const result = await t.cycle();
        expect(result).toMatchObject({ state: "blocked", reason: "git_too_old", sha: t.committed });
        expect(result.nextAt).toBeUndefined();
        expect(result.polls).toBeUndefined();
        expect(await t.cycle()).toMatchObject({ state: "blocked", reason: "git_too_old" });
        expect(t.versions).toHaveLength(1);
        expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
        expect(t.pushes).toEqual([]);
        expect(await git(t.remote, "rev-parse", "main")).toBe(newBase);
      });

      it("rebases on Git 2.40", async () => {
        const t = await moving(undefined, { version: "2.40.0" });
        await t.land("docs/other.md", "other\n");
        expect(await t.cycle()).toMatchObject({ state: "pending", iteration: 1 });
        expect(t.versions).toHaveLength(1);
      });

      it("leaves the other modes alone: they never ask for the version", async () => {
        const t = await moving(undefined, { version: "2.39.0" });
        await t.land("docs/other.md", "other\n");
        expect(await t.cycle(direct("auto_merge"))).toMatchObject({ state: "blocked", reason: "remote_base_changed" });
        expect(t.versions).toHaveLength(0);
      });
    });

    describe("the remote ref between the validation and the direct push", () => {
      it("pushes exactly once and without force options when the remote ref is as validated", async () => {
        const t = await moving();
        const result = await t.cycle();
        expect(result).toMatchObject({ state: "direct", sha: t.committed });
        expect(t.pushes).toHaveLength(1);
        expect(t.pushes[0].join(" ")).not.toMatch(/--force|\+refs|--force-with-lease/);
        expect(await git(t.remote, "rev-parse", "main")).toBe(t.committed);
        expect(await git(t.remote, "merge-base", "--is-ancestor", (await git(t.cwd, "rev-parse", "HEAD^")), t.committed)).toBe("");
      });

      it.each([
        ["validation", "moved"], ["validation", "deleted"], ["revalidation", "moved"], ["revalidation", "deleted"],
      ] as const)("blocks with remote_ref_changed, without pushing, when the branch is %s-time %s", async (point, change) => {
        let armed: (() => Promise<void>) | undefined;
        let reads = 0;
        const t = await moving(undefined, { before: async args => {
          // "validation" is the connectivity check before the push; "revalidation" the second read of the remote URL, inside it.
          if (!armed || !(point === "validation" ? args.includes("fsck") : args.includes("--push") && ++reads === 2)) return;
          const fire = armed;
          armed = undefined;
          await fire();
        } });
        let moved: string | undefined;
        armed = async () => {
          if (change === "moved") moved = await t.land("docs/other.md", "other\n");
          else await git(t.remote, "update-ref", "-d", "refs/heads/main");
        };
        const result = await t.cycle();
        expect(armed).toBeUndefined();
        expect(result).toMatchObject({ state: "blocked", reason: "remote_ref_changed", sha: t.committed });
        expect(result.nextAt).toBeUndefined();
        expect(t.pushes).toEqual([]);
        expect(await git(t.cwd, "rev-parse", "HEAD")).toBe(t.committed);
        expect(await git(t.remote, "for-each-ref", "--format=%(objectname)", "refs/heads/main")).toBe(moved ?? "");
      });
    });
  });

  it("blocks a repository whose config names a content filter and stages nothing", async () => {
    const { root, source, delivery } = await fixture();
    const run = await worktree(delivery, root, task("filter", source));
    const cwd = run.gitPlan.cwd!;
    await writeFile(join(cwd, "README.md"), "changed\n");
    await git(source, "config", "filter.x.clean", "echo planted > planted.txt");
    expect(await delivery.deliver(run, defaultSettings())).toMatchObject({ state: "blocked", reason: "unsafe_git_config" });
    expect(await git(cwd, "diff", "--cached", "--name-only")).toBe("");
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(run.gitPlan.baseSha);
    expect(await access(join(cwd, "planted.txt")).then(() => true, () => false)).toBe(false);
  });

  it("blocks worktree-level config too, and a clean repository still delivers", async () => {
    const { root, source, delivery } = await fixture();
    const run = await worktree(delivery, root, task("clean", source));
    await writeFile(join(run.gitPlan.cwd!, "README.md"), "changed\n");
    expect(await delivery.deliver(run, defaultSettings())).toMatchObject({ state: "local" });
    await git(source, "config", "extensions.worktreeConfig", "true");
    await git(run.gitPlan.cwd!, "config", "--worktree", "core.editor", "planted");
    expect(await delivery.deliver(run, defaultSettings())).toMatchObject({ state: "blocked", reason: "unsafe_git_config" });
  });

  it("blocks a push when the repository config sets core.sshCommand", async () => {
    const pushes: string[][] = [];
    const counting: GitRunner = async (command, args, cwd) => {
      if (args.includes("push")) pushes.push([...args]);
      return runner(command, args, cwd);
    };
    const { root, source, remote, delivery, authorize } = await fixture(counting);
    const run = await worktree(delivery, root, task("ssh", source));
    await writeFile(join(run.gitPlan.cwd!, "README.md"), "direct change\n");
    const settings = { git: { workflow: "direct" as const }, mode: "auto_merge" as const, remoteAuthorization: "per_project" as const };
    await delivery.deliver(run, defaultSettings()); // create the state directory and commit
    await authorize();
    await git(source, "config", "core.sshCommand", "planted-program");
    expect(await delivery.deliver(run, settings)).toMatchObject({ state: "blocked", reason: "unsafe_git_config" });
    expect(pushes).toEqual([]);
    expect(await git(remote, "rev-parse", "main")).toBe(run.gitPlan.baseSha);
  });

  it.each(["pull_request", "direct"] as const)("denies a remote %s delivery and pushes nothing without a destination grant", async workflow => {
    const pushes: string[][] = [];
    const counting: GitRunner = async (command, args, cwd) => {
      if (args.includes("push")) pushes.push([...args]);
      return runner(command, args, cwd);
    };
    const { root, source, remote, delivery } = await fixture(counting);
    const run = await worktree(delivery, root, task(`denied-${workflow}`, source));
    await writeFile(join(run.gitPlan.cwd!, "README.md"), "change\n");
    const refsBefore = await git(remote, "for-each-ref", "--format=%(refname) %(objectname)");
    const result = await delivery.deliver(run, { git: { workflow }, mode: "auto_merge", remoteAuthorization: "per_project" });
    expect(result.state).toBe("remote_denied");
    expect(pushes).toEqual([]);
    expect(await git(remote, "for-each-ref", "--format=%(refname) %(objectname)")).toBe(refsBefore);
    expect(await git(remote, "rev-parse", "main")).toBe(run.gitPlan.baseSha);
  });

  it("reconciles a completed direct push after restart without repeating it", async () => {
    let pushed = 0;
    let disconnected = false;
    const interrupted: GitRunner = async (command, args, cwd) => {
      if (disconnected && args.includes("ls-remote")) throw new Error("connection lost after push");
      const out = await runner(command, args, cwd);
      if (args.includes("push")) { pushed++; disconnected = true; throw new Error("daemon stopped after push"); }
      return out;
    };
    const { root, source, remote, state, delivery, authorize } = await fixture(interrupted);
    const run = await worktree(delivery, root, task("direct", source));
    await writeFile(join(run.gitPlan.cwd!, "README.md"), "direct change\n");
    await delivery.deliver(run, defaultSettings()); // create the state directory and commit
    await authorize();
    const settings = { git: { workflow: "direct" as const }, mode: "auto_merge" as const, remoteAuthorization: "per_project" as const };
    const first = await delivery.deliver(run, settings);
    expect(first.state).toBe("blocked");
    expect(pushed).toBe(1);
    expect(await git(remote, "rev-parse", "main")).toBe(first.sha);
    disconnected = false;
    const restarted = new GitDelivery(state, interrupted);
    expect(await restarted.deliver(run, settings)).toMatchObject({ state: "direct", sha: first.sha });
    expect(pushed).toBe(1);
  });

  it("pushes a fork topic to the fork and opens the PR against the verified upstream", async () => {
    const fork = "fixture/fork";
    const upstream = "fixture/upstream";
    const url = (repository: string) => "https://github.com/" + repository + ".git";
    const remotes: Record<string, string> = {};
    let posting = 0;
    let pr: unknown;
    const adapter: GitRunner = async (command, args, cwd) => {
      if (command === "git") {
        if (args.includes("push") || args.includes("ls-remote") && !args.includes("--get-url")) {
          return runner(command, args.map(arg => remotes[arg] ?? arg), cwd);
        }
        return runner(command, args, cwd);
      }
      const route = args[3];
      if (route === "repos/" + fork) return JSON.stringify({
        full_name: fork, default_branch: "main", fork: true, parent: { full_name: upstream }, permissions: { push: true },
      });
      if (route === "repos/" + upstream + "/pulls" && args.includes("POST")) {
        posting++;
        expect(args).toContain("head=fixture:" + expected.branch);
        expect(args).toContain("head_repo=fork");
        expect(args).toContain("base=main");
        expect(args).toContain("title=docs: Update the notes");
        expect(args.find(arg => arg.startsWith("body="))).toMatch(/^body=## Changes[\s\S]*## Verification/);
        pr = { number: 9, html_url: "https://github.com/" + upstream + "/pull/9", state: "open",
          merged_at: null, merge_commit_sha: null, draft: false,
          head: { ref: expected.branch, sha: expected.sha, repo: { full_name: fork } },
          base: { ref: "main", sha: expected.base, repo: { full_name: upstream } } };
        return JSON.stringify(pr);
      }
      if (route.startsWith("repos/" + upstream + "/pulls?")) return JSON.stringify([pr ? [pr] : []]);
      throw new Error("Unexpected forge operation");
    };
    const { root, source, remote, state, delivery } = await fixture(adapter);
    const parent = join(root, "upstream.git");
    await git(root, "clone", "--bare", remote, parent);
    remotes[url(fork)] = remote;
    remotes[url(upstream)] = parent;
    await git(source, "remote", "set-url", "origin", url(fork));
    await git(source, "remote", "add", "upstream", url(upstream));
    const run = await worktree(delivery, root, task("fork", source));
    await writeFile(join(run.gitPlan.cwd!, "README.md"), "fork change\n");
    const local = await delivery.deliver(run, defaultSettings());
    const expected = { branch: run.gitPlan.branch, sha: local.sha!, base: run.gitPlan.baseSha };
    const commonDir = await realpath(join(source, ".git"));
    await writeFile(join(state, "git-projects.json"), JSON.stringify([{
      commonDir, base: "main", origin: fork, upstream,
      policy: { project: [
        { effect: "allow", action: "git.push", resource: fork + ":refs/heads/docs/*" },
        { effect: "allow", action: "pr.create", resource: upstream + ":refs/heads/main" },
      ] },
    }]));
    const settings = { git: { workflow: "fork" as const }, mode: "review_first" as const, remoteAuthorization: "per_project" as const };
    const result = await delivery.deliver(run, settings);
    expect(result).toMatchObject({ state: "review", sha: expected.sha, prUrl: "https://github.com/" + upstream + "/pull/9" });
    expect(await git(remote, "rev-parse", expected.branch)).toBe(expected.sha);
    expect(await git(parent, "rev-parse", "main")).toBe(expected.base);
    expect(posting).toBe(1);
  });

  it("integrates independent children serially and preserves a conflicting child branch", async () => {
    const { root, source, state, delivery } = await fixture();
    const parent = await worktree(delivery, root, task("parent", source));
    const cwd = parent.gitPlan.cwd!;
    const children = await Promise.all(["first", "second", "third"].map(id => worktree(delivery, root, task(id, cwd, parent.id))));
    await writeFile(join(children[0].gitPlan.cwd!, "README.md"), "first\n");
    await writeFile(join(children[1].gitPlan.cwd!, "other.md"), "second\n");
    await writeFile(join(children[2].gitPlan.cwd!, "README.md"), "conflict\n");
    const completed = [];
    for (const child of children) completed.push({ ...child, delivery: await delivery.deliver(child, defaultSettings()) });
    const [first, second, third] = completed;
    expect(await delivery.integrate(first, parent)).toMatchObject({ state: "integrated" });
    expect(await delivery.integrate(second, parent)).toMatchObject({ state: "integrated" });
    const before = await git(cwd, "rev-parse", "HEAD");
    // A fast-forward leaves the task's own commit; a later task leaves a merge commit that is neither task's delivery.
    expect(await delivery.integratedHead(first.id)).toBe(first.delivery.sha);
    expect(await delivery.integratedHead(second.id)).toBe(before);
    expect(before).not.toBe(second.delivery.sha);
    // A planned, pending or aborted integration reports no head: only a confirmed one does.
    expect(await delivery.integratedHead(third.id)).toBeNull();
    const journal = new GitOperationJournal(state);
    await journal.recordIntent({ id: third.id + "-integrate", repository: "planned", targetRef: "refs/heads/planned", previousSha: before, expectedSha: third.delivery.sha! });
    expect(await delivery.integratedHead(third.id)).toBeNull();
    await journal.abort(third.id + "-integrate");
    expect(await delivery.integratedHead(third.id)).toBeNull();
    expect(await delivery.integrate(third, parent)).toMatchObject({ state: "blocked", reason: "integration_conflict" });
    expect(await git(cwd, "rev-parse", "HEAD")).toBe(before);
    expect(await readFile(join(cwd, "README.md"), "utf8")).toBe("first\n");
    expect(await readFile(join(cwd, "other.md"), "utf8")).toBe("second\n");
    expect(await readFile(join(third.gitPlan.cwd!, "README.md"), "utf8")).toBe("conflict\n");
  });
});

const sandbox = "dxsarango/zelqio-flow-s00-public-sandbox";
it.skipIf(!process.env.ZELQIO_GITHUB_SANDBOX_TEST)("publishes to the authorized GitHub sandbox and waits for review", async () => {
  const root = await folder();
  const source = join(root, "source");
  const state = join(root, "state");
  await git(root, "clone", "--branch", "main", "https://github.com/" + sandbox + ".git", source);
  await git(source, "config", "user.name", "Zelqio Flow Sandbox");
  await git(source, "config", "user.email", "fixture@example.invalid");
  await git(source, "config", "--local", "credential.https://github.com.helper", "!gh auth git-credential");
  const commonDir = await realpath(join(source, ".git"));
  const traced: GitRunner = async (command, args, cwd) => {
    try { return await runner(command, args, cwd); }
    catch (error) {
      if (command === "gh" || !args.includes("--get-regexp")) {
        console.info(command, command === "gh" ? args.slice(0, 5).join(" ") : args.slice(11, 14).join(" "), String(error).replaceAll(root, "[fixture]"));
      }
      throw error;
    }
  };
  const delivery = new GitDelivery(state, traced, async () => ({
    commonDir, base: "main", origin: sandbox,
    policy: { global: [], session: [], project: [
      { effect: "allow", action: "git.push", resource: sandbox + ":refs/heads/docs/*" },
      { effect: "allow", action: "pr.create", resource: sandbox + ":refs/heads/main" },
      { effect: "allow", action: "pr.merge", resource: sandbox + ":refs/heads/main" },
    ] },
  }));
  const run = await worktree(delivery, root, task("sandbox-" + Date.now(), source));
  const { branch, cwd } = run.gitPlan;
  await writeFile(join(cwd!, "delivery-fixture-" + run.id + ".md"), "GitHub sandbox delivery check.\n");
  const mode = process.env.ZELQIO_GITHUB_SANDBOX_TEST === "auto_merge" ? "auto_merge" : "review_first";
  const settings = { git: { workflow: "pull_request" }, mode, remoteAuthorization: "per_project" } as const;
  const gh = (...args: string[]) => runner("gh", args, source);
  let result;
  try {
    result = await delivery.deliver(run, settings);
    console.info(JSON.stringify({ branch, ...result }));
    if (mode === "review_first") {
      expect(result).toMatchObject({ state: "review", reason: "human_approval_required", prUrl: expect.stringContaining("/pull/") });
    } else {
      const end = Date.now() + 150_000;
      while (result.state === "checks" && Date.now() < end) {
        await new Promise(resolve => setTimeout(resolve, 5000));
        result = await delivery.deliver({ ...run, delivery: result }, settings);
        console.info(JSON.stringify(result));
      }
      expect(result).toMatchObject({ state: "merged", prUrl: expect.stringContaining("/pull/") });
    }
    const number = result.prUrl!.split("/").at(-1);
    const receipt = await gh("api", "repos/" + sandbox + "/pulls/" + number, "--jq",
      "{number, head: .head.sha, state, merged, merge_commit_sha, base: .base.ref}");
    console.info(receipt.trim());
  } finally {
    const prClosure = await gh("pr", "list", "--repo", sandbox, "--head", branch, "--state", "open", "--json", "number");
    for (const { number } of JSON.parse(prClosure)) await gh("pr", "close", String(number), "--repo", sandbox);
    if (await git(source, "ls-remote", "--heads", "origin", "refs/heads/" + branch)) {
      await git(source, "push", "origin", "--delete", branch);
    }
  }
}, 420_000);

describe("Git delivery recovery of an interrupted retirement", { timeout: 240_000 }, () => {
  it("settles a retirement interrupted after the worktree was removed, so it does not block later operations", async () => {
    let failing = true;
    const interrupted: GitRunner = async (command, args, cwd) => {
      if (failing && args.includes("worktree") && args.includes("remove")) throw new Error("interrupted before the removal was confirmed");
      return runner(command, args, cwd);
    };
    const { root, source, state, delivery } = await fixture(interrupted);
    const first = await worktree(delivery, root, task("first", source));
    await writeFile(join(first.gitPlan.cwd!, "README.md"), "first change\n");
    const delivered = await delivery.deliver(first, defaultSettings());
    expect(await delivery.retire({ ...first, delivery: delivered }, async () => true)).toBe(false);
    const retirement = async () => (JSON.parse(await readFile(join(state, "git-operation-intents.json"), "utf8")).data.operations as
      { intent: { id: string }; status: string }[]).find(entry => entry.intent.id === "first-retire");
    expect((await retirement())?.status).toBe("pending");
    // The removal did happen even though it was not confirmed.
    await git(source, "worktree", "remove", "--", first.gitPlan.cwd!);
    // A failed cleanup can leave residue behind: files without the ".git" link of a checkout.
    await mkdir(join(first.gitPlan.cwd!, "node_modules"), { recursive: true });
    await writeFile(join(first.gitPlan.cwd!, "README.md"), "residue\n");
    failing = false;

    const restarted = new GitDelivery(state, runner);
    expect(await restarted.retire({ ...first, delivery: delivered }, async () => true)).toBe(true);
    expect((await retirement())?.status).toBe("applied");
    // Only the reproducible dependency install of the residue is deleted.
    expect(await access(join(first.gitPlan.cwd!, "node_modules")).then(() => true, () => false)).toBe(false);
    expect(await readFile(join(first.gitPlan.cwd!, "README.md"), "utf8")).toBe("residue\n");

    const second = await worktree(restarted, root, task("second", source));
    await writeFile(join(second.gitPlan.cwd!, "README.md"), "second change\n");
    expect(await restarted.deliver(second, defaultSettings())).toMatchObject({ state: "local" });
  });
});

describe("pre-dispatch failures and uncertain polling", () => {
  const open = async () => {
    const state = await folder();
    return { state, delivery: new GitDelivery(state, runner) };
  };
  const proposed = { repository: "repo", targetRef: "refs/heads/work", previousSha: "a".repeat(40), expectedSha: "b".repeat(40) };

  it("aborts the intent when a check refuses before dispatch, so the next operation of the repository is not blocked", async () => {
    const { state, delivery } = await open();
    const effect = (id: string, observe: () => Promise<string>, apply: () => Promise<void>) =>
      (delivery as unknown as { effect: (...args: unknown[]) => Promise<unknown> }).effect(id, proposed, observe, apply);
    const status = async () => (JSON.parse(await readFile(join(state, "git-operation-intents.json"), "utf8")).data.operations as Array<{ status: string }>).map(entry => entry.status);

    // The target moved after the intent was recorded.
    await expect(effect("op-a", async () => "c".repeat(40), async () => undefined)).rejects.toThrow("operation_target_changed");
    expect(await status()).toEqual(["aborted"]);
    // The last check inside the operation refuses before the command runs.
    await expect(effect("op-b", async () => proposed.previousSha, async () => { throw new DeliveryBlocked("remote_changed"); })).rejects.toThrow("remote_changed");
    expect(await status()).toEqual(["aborted", "aborted"]);
    // A command that failed after dispatch stays pending: its outcome is unknown.
    await expect(effect("op-c", async () => proposed.previousSha, async () => { throw new Error("boom"); })).rejects.toThrow("operation_uncertain");
    expect(await status()).toEqual(["aborted", "aborted", "pending"]);
  });

  it("stops polling an uncertain outcome after the retry budget, blocked with a clear reason and no nextAt", async () => {
    const { delivery } = await open();
    const outcome = (run: RunRecord) =>
      (delivery as unknown as { outcome: (run: RunRecord, reason: string) => { reason: string; nextAt?: number; polls?: number } })
        .outcome(run, "operation_uncertain");
    let run = task("run-poll", await folder());
    let last = outcome(run);
    let looks = 0;
    while (last.nextAt !== undefined && looks < 100) {
      looks++;
      run = { ...run, delivery: { state: "blocked", ...last } };
      last = outcome(run);
    }
    expect(looks).toBe(10);
    expect(last.reason).toBe("uncertain_retries_exhausted");
    expect(last.nextAt).toBeUndefined();
  });
});
