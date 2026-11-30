import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalRequests } from "../server/approval-requests";
import { GitDelivery } from "../server/git-delivery";
import { runGitCommand, type GitRunner } from "../server/git-runner";
import { deliveriesDecideRpc, runRecord, type RunDelivery } from "../shared/runs";
import { defaultSettings } from "../shared/settings";

const runner = runGitCommand(60_000);
const git = (cwd: string, ...args: string[]) => runner("git", args, cwd).then(out => out.trim());
const folders: string[] = [];
afterEach(async () => {
  for (const path of folders.splice(0)) await rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

const repository = "fixture/repo";
const url = "https://github.com/" + repository + ".git";
const settings = { git: { workflow: "pull_request" as const }, mode: "review_first" as const, remoteAuthorization: "per_project" as const };
const moved = "f".repeat(40);

/** Review First delivery against a real worktree and bare remote, with a fake GitHub. */
async function scenario(merge = true, localApproval = true) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "zelqio-approval-")));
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

  const merges: (readonly string[])[] = [];
  let pr: {
    number: number; html_url: string; state: string; merged_at: string | null; merge_commit_sha: string | null;
    draft: boolean; mergeable: boolean; mergeable_state: string;
    head: { ref: string; sha: string; repo: { full_name: string } };
    base: { ref: string; sha: string; repo: { full_name: string } };
  } | undefined;
  let branch = "";
  let base = "";
  const adapter: GitRunner = async (command, args, cwd) => {
    if (command === "git") {
      const remap = args.includes("push") || args.includes("ls-remote") && !args.includes("--get-url");
      return runner(command, remap ? [...args].map(arg => arg === url ? remote : arg) : args, cwd);
    }
    if (args[0] === "pr") {
      if (args[1] !== "merge" || !pr) throw new Error("Unexpected PR operation");
      merges.push(args);
      pr = { ...pr, state: "closed", merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: "a".repeat(40) };
      return "";
    }
    const route = args[3];
    if (route === "graphql") return JSON.stringify({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } });
    if (route === "repos/" + repository) return JSON.stringify({
      full_name: repository, default_branch: "main", fork: false, allow_squash_merge: true, permissions: { push: true },
    });
    if (route.endsWith("/rules/branches/main")) return "[]";
    if (route.endsWith("/branches/main/protection")) return JSON.stringify({
      required_status_checks: { strict: true, contexts: ["ci"], checks: [{ context: "ci", app_id: 1 }] },
      enforce_admins: { enabled: true }, required_linear_history: { enabled: true },
    });
    if (route.includes("/check-runs?")) return JSON.stringify([{ total_count: 1, check_runs: [
      { head_sha: pr?.head.sha, name: "ci", status: "completed", conclusion: "success", app: { id: 1 } }] }]);
    if (route === "repos/" + repository + "/pulls" && args.includes("POST")) {
      pr = { number: 7, html_url: "https://github.com/" + repository + "/pull/7", state: "open", merged_at: null, merge_commit_sha: null,
        draft: false, mergeable: true, mergeable_state: "clean",
        head: { ref: branch, sha: candidate, repo: { full_name: repository } },
        base: { ref: "main", sha: base, repo: { full_name: repository } } };
      return JSON.stringify(pr);
    }
    if (route.startsWith("repos/" + repository + "/pulls?")) return JSON.stringify([pr ? [pr] : []]);
    if (route === "repos/" + repository + "/pulls/7") return JSON.stringify(pr);
    throw new Error("Unexpected forge operation " + route);
  };
  let candidate = "";
  const clock = { now: 1_800_000_000_000 };
  const open = () => new GitDelivery(state, adapter, undefined, () => clock.now, undefined, new ApprovalRequests(state, () => clock.now));
  let delivery = open();
  const commonDir = await realpath(join(source, ".git"));
  const grant = (extra: object[] = []) => writeFile(join(state, "git-projects.json"), JSON.stringify([{
    commonDir, base: "main", origin: repository, ...(localApproval ? { localApproval: true } : {}),
    policy: { project: [
      { effect: "allow", action: "git.push", resource: repository + ":refs/heads/docs/*" },
      { effect: "allow", action: "pr.create", resource: repository + ":refs/heads/main" },
      ...(merge ? [{ effect: "allow", action: "pr.merge", resource: repository + ":refs/heads/main" }] : []),
      ...extra,
    ] },
  }]));

  const task = runRecord.parse({
    id: "approval", cwd: source, prompt: "Update the notes", title: "Update the notes", role: "developer", capability: "docs",
    complexity: null, current: null, status: "delivered", attempts: 1, suspended: {}, resumeAt: null, pending: null,
    handledError: null, userBaseline: null, attention: false, result: null, error: null, history: [], createdAt: 1, updatedAt: 1,
  });
  const plan = (await delivery.plan(source, task))!;
  const cwd = join(root, task.id);
  await git(source, "worktree", "add", "-b", plan.branch, cwd, plan.baseSha);
  let run = { ...task, gitPlan: await delivery.attach(plan, cwd, task.id) };
  await writeFile(join(cwd, "README.md"), "changed\n");
  candidate = (await delivery.deliver(run, defaultSettings())).sha!;
  branch = plan.branch;
  base = plan.baseSha;
  await grant();

  /** One delivery cycle, as the run manager does: the result becomes the run's delivery. */
  const cycle = async (using = delivery): Promise<RunDelivery> => {
    const result = await using.deliver(run, settings);
    run = { ...run, delivery: result };
    return result;
  };
  return {
    cycle, grant, merges, candidate, clock, state,
    get run() { return run; },
    set run(value) { run = value; },
    get delivery() { return delivery; },
    restart: () => { delivery = open(); return delivery; },
    moveHead: () => { pr!.head.sha = moved; },
  };
}

const approve = (s: Awaited<ReturnType<typeof scenario>>, outcome: "approved" | "rejected" = "approved", over: object = {}) =>
  s.delivery.decideApproval(s.run, { outcome, candidateSha: s.candidate, policyRevision: s.run.delivery!.approval!.policyRevision, approvalId: s.run.delivery!.approval!.id, ...over });

describe("local owner approval for a Review First merge", { timeout: 240_000 }, () => {
  it("never merges without an approval and asks for one bound to the candidate", async () => {
    const s = await scenario();
    const first = await s.cycle();
    expect(first).toMatchObject({ state: "review", reason: "human_approval_required", sha: s.candidate, approval: { id: expect.any(String) } });
    expect(await s.cycle()).toMatchObject({ state: "review", approval: first.approval });
    expect(s.merges).toHaveLength(0);
  });

  it("offers no local approval and never merges without the explicit grant", async () => {
    const s = await scenario(true, false);
    const result = await s.cycle();
    expect(result).toMatchObject({ state: "review", reason: "human_approval_required", sha: s.candidate });
    expect(result.approval).toBeUndefined();
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "human_approval_required" });
    expect(s.merges).toHaveLength(0);
  });

  it("merges once with the exact head after the owner approves", async () => {
    const s = await scenario();
    await s.cycle();
    expect(await approve(s)).toBe(true);
    expect(await s.cycle()).toMatchObject({ state: "merged", sha: s.candidate });
    expect(s.merges).toHaveLength(1);
    expect(s.merges[0]).toEqual(expect.arrayContaining(["--match-head-commit", s.candidate]));
  });

  it("does not authorize an approval for another SHA or policy revision", async () => {
    const s = await scenario();
    await s.cycle();
    expect(await approve(s, "approved", { candidateSha: moved })).toBe(false);
    expect(await approve(s, "approved", { policyRevision: "other" })).toBe(false);
    expect(await approve(s, "approved", { approvalId: "an-earlier-request" })).toBe(false);
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "human_approval_required" });
    expect(s.merges).toHaveLength(0);
  });

  it("invalidates an approval when the policy changes and asks again", async () => {
    const s = await scenario();
    await s.cycle();
    await approve(s);
    await s.grant([{ effect: "allow", action: "pr.create", resource: repository + ":refs/heads/other" }]);
    const result = await s.cycle();
    expect(result).toMatchObject({ state: "review", reason: "approval_invalidated" });
    expect(result.approval).toBeUndefined();
    expect(s.merges).toHaveLength(0);
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "human_approval_required", approval: expect.anything() });
  });

  it("merges nothing when the head moves after approval", async () => {
    const s = await scenario();
    await s.cycle();
    await approve(s);
    const pending = s.run.delivery!.approval!;
    s.moveHead();
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "approval_invalidated", approval: undefined });
    const saved = JSON.parse(await readFile(join(s.state, "approval-requests.json"), "utf8"));
    expect(saved).toMatchObject({ data: { entries: [{ id: pending.id, closure: {
      reason: "invalidated", observation: { candidateSha: moved },
    } }] } });
    expect(s.merges).toHaveLength(0);
  });

  it("expires after 24 hours and goes back to review", async () => {
    const s = await scenario();
    const first = await s.cycle();
    await approve(s);
    s.clock.now += 24 * 3_600_000;
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "approval_expired" });
    const renewed = await s.cycle();
    expect(renewed.approval).toMatchObject({ id: expect.any(String), expiresAt: s.clock.now + 24 * 3_600_000 });
    expect(renewed.approval?.id).not.toBe(first.approval?.id);
    expect(s.merges).toHaveLength(0);
  });

  it("merges at most once when restarted after approval", async () => {
    const s = await scenario();
    await s.cycle();
    await approve(s);
    const waiting = s.run;
    expect(await s.cycle(s.restart())).toMatchObject({ state: "merged" });
    // The saved delivery was lost before the restart: the effect journal still prevents a second merge.
    s.run = waiting;
    expect(await s.cycle(s.restart())).toMatchObject({ state: "merged" });
    expect(s.merges).toHaveLength(1);
  });

  it("treats a rejection as terminal", async () => {
    const s = await scenario();
    await s.cycle();
    const waiting = s.run;
    expect(await approve(s, "rejected")).toBe(true);
    expect(await s.cycle()).toMatchObject({ state: "blocked", reason: "rejected_by_owner" });
    expect(await s.delivery.decideApproval(waiting, { outcome: "approved", candidateSha: s.candidate,
      policyRevision: waiting.delivery!.approval!.policyRevision, approvalId: waiting.delivery!.approval!.id })).toBe(false);
    expect(await s.cycle()).toMatchObject({ state: "blocked", reason: "rejected_by_owner" });
    expect(s.merges).toHaveLength(0);
  });

  it("lets a policy deny win over an approval, and creates no approval without the merge grant", async () => {
    const s = await scenario();
    await s.cycle();
    await approve(s);
    await s.grant([{ effect: "deny", action: "pr.merge", resource: repository + ":refs/heads/main" }]);
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "merge_not_authorized", approval: undefined });
    expect(s.merges).toHaveLength(0);

    const denied = await scenario(false);
    const result = await denied.cycle();
    expect(result).toMatchObject({ state: "review", reason: "merge_not_authorized" });
    expect(result.approval).toBeUndefined();
  });

  it("rejects an approver reference in the RPC input", () => {
    const valid = { runId: "approval", outcome: "approved", candidateSha: "a".repeat(40), policyRevision: "r1", approvalId: "a1" };
    expect(deliveriesDecideRpc.input.safeParse(valid).success).toBe(true);
    expect(deliveriesDecideRpc.input.safeParse({ ...valid, approverRef: "someone" }).success).toBe(false);
  });
});
