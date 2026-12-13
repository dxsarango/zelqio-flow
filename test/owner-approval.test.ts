import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile, readdir, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ApprovalRequests } from "../server/approval-requests";
import { GitDelivery } from "../server/git-delivery";
import { GitOperationJournal } from "../server/git-operation-journal";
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
async function scenario(merge = true, localApproval = true, extraGrant: object = {}) {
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
    user: { login: string; id: number };
    head: { ref: string; sha: string; repo: { full_name: string } };
    base: { ref: string; sha: string; repo: { full_name: string } };
  } | undefined;
  const reviewing = { required: false, count: 1 };
  const reviews: object[] = [];
  const people = {
    author: { login: "author", id: 1, type: "User" },
    actor: { login: "actor", id: 11, type: "User" },
    bot: { login: "helper[bot]", id: 31, type: "Bot" },
    reviewer: { login: "reviewer", id: 21, type: "User" },
    second: { login: "second", id: 22, type: "User" },
  };
  const permissions: Record<string, string> = Object.fromEntries(Object.values(people).map(({ login }) => [login, "write"]));
  const hooks: { onReviews?: (calls: number) => object[][] | void; onPull?: () => Promise<void>; reviewCalls: number; mergeable: string; compare: string } =
    { reviewCalls: 0, mergeable: "clean", compare: "ahead" };
  /** Every forge call, to show what a read-only look sends. */
  const forge: (readonly string[])[] = [];
  const commands: (readonly string[])[] = [];
  let branch = "";
  let base = "";
  const adapter: GitRunner = async (command, args, cwd) => {
    if (command === "git") {
      commands.push(args);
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
    forge.push(args);
    if (route.includes("/compare/")) return JSON.stringify({ status: hooks.compare });
    if (route === "graphql") return JSON.stringify({ data: { repository: { pullRequest: { isMergeQueueEnabled: false } } } });
    if (route === "repos/" + repository) return JSON.stringify({
      full_name: repository, default_branch: "main", fork: false, allow_squash_merge: true, permissions: { push: true },
    });
    if (route.endsWith("/rules/branches/main")) return "[]";
    if (route === "user") return JSON.stringify(people.actor);
    if (route.startsWith("repos/" + repository + "/pulls/7/reviews")) {
      expect(args.slice(4)).toEqual(["--paginate", "--slurp"]);
      hooks.reviewCalls++;
      return JSON.stringify(hooks.onReviews?.(hooks.reviewCalls) ?? [reviews]);
    }
    const collaborator = decodeURIComponent(/\/collaborators\/([^/]+)\/permission$/.exec(route)?.[1] ?? "");
    if (collaborator) {
      const user = Object.values(people).find(entry => entry.login === collaborator);
      if (!user || !permissions[collaborator]) throw new Error("HTTP 404");
      return JSON.stringify({ permission: permissions[collaborator], user });
    }
    if (route.endsWith("/branches/main/protection")) return JSON.stringify({
      required_status_checks: { strict: true, contexts: ["ci"], checks: [{ context: "ci", app_id: 1 }] },
      enforce_admins: { enabled: true }, required_linear_history: { enabled: true },
      ...(reviewing.required ? { required_pull_request_reviews: {
        required_approving_review_count: reviewing.count, dismiss_stale_reviews: true,
        require_code_owner_reviews: false, require_last_push_approval: false,
      } } : {}),
    });
    if (route.includes("/check-runs?")) return JSON.stringify([{ total_count: 1, check_runs: [
      { head_sha: pr?.head.sha, name: "ci", status: "completed", conclusion: "success", app: { id: 1 } }] }]);
    if (route === "repos/" + repository + "/pulls" && args.includes("POST")) {
      pr = { number: 7, html_url: "https://github.com/" + repository + "/pull/7", state: "open", merged_at: null, merge_commit_sha: null,
        draft: false, mergeable: true, mergeable_state: "clean", user: people.author,
        head: { ref: branch, sha: candidate, repo: { full_name: repository } },
        base: { ref: "main", sha: base, repo: { full_name: repository } } };
      return JSON.stringify(pr);
    }
    if (route.startsWith("repos/" + repository + "/pulls?")) return JSON.stringify([pr ? [pr] : []]);
    if (route === "repos/" + repository + "/pulls/7") {
      await hooks.onPull?.();
      return JSON.stringify(pr && { ...pr, mergeable_state: hooks.mergeable });
    }
    throw new Error("Unexpected forge operation " + route);
  };
  let candidate = "";
  const clock = { now: 1_800_000_000_000 };
  const open = () => new GitDelivery(state, adapter, undefined, () => clock.now, undefined, new ApprovalRequests(state, () => clock.now));
  let delivery = open();
  const commonDir = await realpath(join(source, ".git"));
  const grant = (extra: object[] = []) => writeFile(join(state, "git-projects.json"), JSON.stringify([{
    commonDir, base: "main", origin: repository, ...(localApproval ? { localApproval: true } : {}), ...extraGrant,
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
    cycle, grant, merges, candidate, clock, state, reviewing, reviews, permissions, hooks, people, source, remote, forge, commands,
    /** A person merges the pull request on the forge, optionally after other commits moved its head. */
    mergeOutside: (head?: string) => { pr = { ...pr!, state: "closed", merged_at: "2026-01-01T00:00:00Z", merge_commit_sha: "a".repeat(40),
      head: { ...pr!.head, sha: head ?? pr!.head.sha } }; },
    renameHead: (ref: string) => { pr!.head.ref = ref; },
    retarget: (ref: string) => { pr!.base.ref = ref; },
    /** The fake forge opens its pull request for this candidate on this base from now on. */
    follow: (head: string, onto: string) => { candidate = head; base = onto; },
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

describe("verified GitHub reviews", { timeout: 240_000 }, () => {
  type Scenario = Awaited<ReturnType<typeof scenario>>;
  let id = 100;
  const review = (s: Scenario, state: string, who: object = s.people.reviewer, over: object = {}) => {
    s.reviews.push({ id: ++id, user: who, state, commit_id: s.candidate, author_association: "MEMBER", ...over });
  };
  const required = async (flag: object = {}, localApproval = true) => {
    const s = await scenario(true, localApproval, flag);
    s.reviewing.required = true;
    return s;
  };
  // Outside Review First no local click is asked for, so the GitHub approval is the only human step left.
  const auto = async (s: Scenario) => {
    const result = await s.delivery.deliver(s.run, { ...settings, mode: "auto_merge" });
    s.run = { ...s.run, delivery: result };
    return result;
  };

  it("keeps an approval on an older commit in review as stale", async () => {
    const s = await required();
    review(s, "APPROVED", s.people.reviewer, { commit_id: moved });
    expect(await auto(s)).toMatchObject({ state: "review", reason: "github_approval_stale" });
    expect(s.merges).toHaveLength(0);
  });

  it("ignores approvals by the author, the gh actor, a bot, or an account without write access", async () => {
    const s = await required();
    review(s, "APPROVED", s.people.author);
    review(s, "APPROVED", s.people.actor);
    review(s, "APPROVED", s.people.bot);
    review(s, "APPROVED", s.people.second);
    s.permissions.second = "read";
    expect(await auto(s)).toMatchObject({ state: "review", reason: "awaiting_github_review" });
    expect(s.merges).toHaveLength(0);
  });

  it("drops a dismissed approval and reports a change request after an approval", async () => {
    const s = await required();
    review(s, "APPROVED");
    review(s, "DISMISSED");
    expect(await auto(s)).toMatchObject({ state: "review", reason: "awaiting_github_review" });
    review(s, "APPROVED");
    review(s, "CHANGES_REQUESTED", s.people.second);
    expect(await auto(s)).toMatchObject({ state: "review", reason: "github_changes_requested" });
    expect(s.merges).toHaveLength(0);
  });

  it("merges once with the exact head after a valid approval of a distinct account", async () => {
    const s = await required();
    review(s, "APPROVED");
    expect(await auto(s)).toMatchObject({ state: "merged", sha: s.candidate });
    expect(s.merges).toHaveLength(1);
    expect(s.merges[0]).toEqual(expect.arrayContaining(["--match-head-commit", s.candidate]));
  });

  it("needs the required approving count and GitHub's own clean state", async () => {
    const s = await required();
    s.reviewing.count = 2;
    review(s, "APPROVED");
    expect(await auto(s)).toMatchObject({ state: "review", reason: "awaiting_github_review" });
    review(s, "APPROVED", s.people.second);
    s.hooks.mergeable = "blocked";
    expect((await auto(s)).state).not.toBe("merged");
    expect(s.merges).toHaveLength(0);
    s.hooks.mergeable = "clean";
    expect(await auto(s)).toMatchObject({ state: "merged" });
  });

  it("treats an API failure as unverified", async () => {
    const s = await required();
    review(s, "APPROVED");
    delete s.permissions.reviewer;
    expect(await auto(s)).toMatchObject({ state: "review", reason: "protections_unverified" });
    expect(s.merges).toHaveLength(0);
  });

  it("fails closed on incomplete or overlapping pages", async () => {
    const s = await required();
    review(s, "APPROVED");
    const fullPage = Array.from({ length: 100 }, (_, index) => ({
      ...s.reviews[0], id: index + 1, state: "COMMENTED",
    }));
    s.hooks.onReviews = () => [];
    expect(await auto(s)).toMatchObject({ state: "review", reason: "protections_unverified" });
    s.hooks.onReviews = () => [fullPage.slice(1), s.reviews];
    expect(await auto(s)).toMatchObject({ state: "review", reason: "protections_unverified" });
    s.hooks.onReviews = () => [fullPage, [fullPage[99], ...s.reviews]];
    expect(await auto(s)).toMatchObject({ state: "review", reason: "protections_unverified" });
    expect(s.merges).toHaveLength(0);
    s.hooks.onReviews = () => [fullPage, s.reviews];
    expect(await auto(s)).toMatchObject({ state: "merged" });
  });

  it("keeps a failed review revalidation in review and retries after a restart", async () => {
    const s = await required();
    review(s, "APPROVED");
    s.hooks.onReviews = calls => { if (calls === 2) throw new Error("HTTP 503"); };
    expect(await auto(s)).toMatchObject({ state: "review", reason: "protections_unverified" });
    expect(s.merges).toHaveLength(0);
    s.restart();
    expect(await auto(s)).toMatchObject({ state: "merged" });
    expect(s.merges).toHaveLength(1);
  });

  it("blocks the merge when the approval is dismissed between the first read and the merge", async () => {
    const s = await required();
    review(s, "APPROVED");
    s.hooks.onReviews = calls => { if (calls === 2) review(s, "DISMISSED"); };
    expect(await auto(s)).toMatchObject({ state: "blocked", reason: "merge_evidence_changed" });
    expect(s.merges).toHaveLength(0);
  });

  it("still merges once when the same reviewer approves again on the same commit between the two reads", async () => {
    const s = await required();
    review(s, "APPROVED");
    s.hooks.onReviews = calls => {
      if (calls === 2) review(s, "APPROVED");
    };
    expect(await auto(s)).toMatchObject({ state: "merged" });
    expect(s.merges).toHaveLength(1);
  });

  it("merges nothing when the head moves after the approval", async () => {
    const s = await required();
    review(s, "APPROVED");
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "human_approval_required" });
    expect(await approve(s)).toBe(true);
    s.moveHead();
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "approval_invalidated" });
    expect(s.merges).toHaveLength(0);
  });

  it("stops for a person, without polling, when the known pull head moves without a local binding", async () => {
    const s = await required({ githubApprovalSuffices: true }, false);
    review(s, "APPROVED");
    s.hooks.mergeable = "blocked";
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "integration_unverified" });
    s.moveHead();
    const moved = await s.cycle();
    expect(moved).toMatchObject({ state: "blocked", reason: "pull_request_changed" });
    expect(moved.nextAt).toBeUndefined();
    expect(s.merges).toHaveLength(0);
  });

  it("merges once across a restart", async () => {
    const s = await required();
    review(s, "APPROVED");
    const waiting = s.run;
    expect(await auto(s)).toMatchObject({ state: "merged" });
    s.run = waiting;
    s.restart();
    expect(await auto(s)).toMatchObject({ state: "merged" });
    expect(s.merges).toHaveLength(1);
  });

  it("does not merge in Review First on a GitHub approval alone, nor on a local approval alone", async () => {
    const s = await required();
    review(s, "APPROVED");
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "human_approval_required", approval: expect.anything() });
    expect(s.merges).toHaveLength(0);
    // The reverse: a local approval without the GitHub one.
    expect(await approve(s)).toBe(true);
    s.reviews.length = 0;
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "awaiting_github_review" });
    expect(s.merges).toHaveLength(0);
    // Both together merge.
    review(s, "APPROVED");
    expect(await s.cycle()).toMatchObject({ state: "merged" });
    expect(s.merges).toHaveLength(1);
  });

  it("lets a verified GitHub approval stand in for the local click only with githubApprovalSuffices", async () => {
    const s = await required({ githubApprovalSuffices: true }, false);
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "awaiting_github_review" });
    review(s, "APPROVED");
    expect(await s.cycle()).toMatchObject({ state: "merged" });
    expect(s.merges).toHaveLength(1);
  });

  it("still requires the local grant and click when the destination explicitly requires owner review", async () => {
    const s = await required({ githubApprovalSuffices: true, requireOwnerReview: true }, false);
    review(s, "APPROVED");
    expect(await s.cycle()).toMatchObject({ state: "review", reason: "human_approval_required" });
    expect(s.merges).toHaveLength(0);
  });
});

describe("Autopilot after the base moved before the pull request exists", { timeout: 240_000 }, () => {
  const mode = (name: "autopilot" | "auto_merge" | "review_first") => ({ ...settings, mode: name });
  /** The base branch of the remote moves ahead of the committed candidate. */
  const moveBase = async (s: Awaited<ReturnType<typeof scenario>>) => {
    await writeFile(join(s.source, "other.md"), "other\n");
    await git(s.source, "add", "--", "other.md");
    await git(s.source, "commit", "-m", "docs: upstream");
    await git(s.source, "push", s.remote, "main");
    return git(s.source, "rev-parse", "HEAD");
  };

  it("builds one new candidate on the new base and merges that exact head once", async () => {
    const s = await scenario();
    const newBase = await moveBase(s);
    const first = await s.delivery.deliver(s.run, mode("autopilot"));
    expect(first).toMatchObject({ state: "pending", iteration: 1 });
    expect(first.sha).not.toBe(s.candidate);
    expect(first.prUrl).toBeUndefined();
    expect(s.merges).toHaveLength(0);
    s.run = { ...s.run, delivery: first };
    s.follow(first.sha!, newBase);
    const second = await s.delivery.deliver(s.run, mode("autopilot"));
    expect(second).toMatchObject({ state: "merged", sha: first.sha, iteration: 1 });
    expect(s.merges).toHaveLength(1);
    expect(s.merges[0]).toContain(first.sha);
    expect(s.merges[0]).not.toContain(s.candidate);
  });

  it.each(["auto_merge", "review_first"] as const)("leaves %s blocked on the moved base", async name => {
    const s = await scenario();
    await moveBase(s);
    const result = await s.delivery.deliver(s.run, mode(name));
    expect(result).toMatchObject({ state: "blocked", reason: "remote_base_changed", sha: s.candidate });
    expect(result.iteration).toBeUndefined();
    expect(s.merges).toHaveLength(0);
  });
});

describe("a pull request merged outside Zelqio Flow", () => {
  const merged = "a".repeat(40);

  it("ties the merge to the published commit, when the head is that commit or still holds it, by reading only", async () => {
    const s = await scenario(false);
    const published = await s.cycle();
    expect(published).toMatchObject({ state: "review", sha: s.candidate, prUrl: expect.stringContaining("/pull/7") });
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();

    // As in a branch updated from the base before merging: the delivery stops on the changed head and never looks again.
    s.moveHead();
    expect(await s.cycle()).toMatchObject({ state: "blocked", reason: "pull_request_changed" });
    expect(s.run.delivery!.nextAt).toBeUndefined();
    s.mergeOutside(moved);
    const recorded = structuredClone(s.run.delivery);
    const sent = s.forge.length;
    expect(await s.delivery.observeMerged(s.run, settings)).toEqual({ prUrl: published.prUrl, publishedSha: s.candidate,
      mergedHeadSha: moved, mergeSha: merged, relation: "contained" });
    expect(s.forge.slice(sent).flat()).not.toContain("--method");
    expect(s.merges).toHaveLength(0);
    expect(s.run.delivery).toEqual(recorded);
    s.mergeOutside(s.candidate);
    expect(await s.delivery.observeMerged(s.run, settings)).toMatchObject({ relation: "same", mergedHeadSha: s.candidate });
  });

  it("proves nothing from a rewritten head, another branch, a local delivery or a project without remote access", async () => {
    const s = await scenario(false);
    await s.cycle();
    s.mergeOutside(moved);
    for (const status of ["diverged", "behind", "identical"]) {
      s.hooks.compare = status;
      expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    }
    s.hooks.compare = "ahead";
    const sent = s.forge.length;
    expect(await s.delivery.observeMerged(s.run, { ...settings, remoteAuthorization: "denied" })).toBeNull();
    expect(await s.delivery.observeMerged({ ...s.run, delivery: { state: "local", sha: s.candidate } }, settings)).toBeNull();
    expect(await s.delivery.observeMerged({ ...s.run, delivery: { ...s.run.delivery!, prUrl: "https://github.com/other/repo/pull/7" } }, settings)).toBeNull();
    expect(s.forge).toHaveLength(sent);
    s.renameHead("docs/another");
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
  });

  const published = async () => {
    const s = await scenario(false);
    await s.cycle();
    s.mergeOutside(moved);
    expect(await s.delivery.observeMerged(s.run, settings)).not.toBeNull();
    return s;
  };

  it("keeps to the base the commit was published to, when the pull request and the grant are moved to another", async () => {
    const s = await published();
    s.retarget("release");
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    const file = join(s.state, "git-projects.json");
    const grants = JSON.parse(await readFile(file, "utf8"));
    grants[0].base = "release";
    grants[0].policy.project.push({ effect: "allow", action: "pr.create", resource: repository + ":refs/heads/release" });
    await writeFile(file, JSON.stringify(grants));
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
  });

  it("reads nothing once the project no longer authorizes that publication or refuses fetching", async () => {
    const s = await published();
    const sent = s.forge.length;
    for (const action of ["git.fetch", "pr.create"]) {
      await s.grant([{ effect: "deny", action, resource: repository + ":refs/heads/main" }]);
      expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    }
    expect(s.forge).toHaveLength(sent);
  });

  it("reads nothing for a project that is now local only, or once a person took the checkout over", async () => {
    const s = await published();
    const sent = s.forge.length;
    for (const workflow of ["local_only", "direct"] as const) {
      expect(await s.delivery.observeMerged(s.run, { ...settings, git: { workflow } })).toBeNull();
    }
    expect(await s.delivery.observeMerged({ ...s.run, delivery: { ...s.run.delivery!, reason: "checkout_taken_over" } }, settings)).toBeNull();
    expect(s.forge).toHaveLength(sent);
    expect(await s.delivery.observeMerged(s.run, { ...settings, git: { workflow: "fork" } }).catch(() => null)).toBeNull();
  });

  it("inspects the checkout without any transport, and again after the remote reads", async () => {
    const s = await published();
    const from = s.commands.length;
    await s.delivery.observeMerged(s.run, settings);
    const reading = s.commands.slice(from).filter(args => ["status", "ls-files", "rev-parse", "rev-list", "for-each-ref"].some(verb => args.includes(verb)));
    expect(reading.length).toBeGreaterThan(0);
    expect(reading.filter(args => args.some(arg => arg.startsWith("protocol.") && arg.endsWith("=always")))).toEqual([]);
    s.hooks.onPull = () => writeFile(join(s.state, "..", "approval", "notes.txt"), "written while reading\n");
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
  });

  it("reports open work against the published commit, or against the base when nothing was published", async () => {
    const s = await published();
    expect(await s.delivery.openWork(s.run)).toBeNull();
    expect(await s.delivery.openWork({ ...s.run, delivery: undefined })).toBe("unpublished_work");
    await writeFile(join(s.state, "..", "approval", "notes.txt"), "not published\n");
    expect(await s.delivery.openWork(s.run)).toBe("unpublished_work");
  });

  it("reports work left in the checkout of an adopted agent, which is not the one the delivery publishes from", async () => {
    const s = await published();
    // An adopted run that stopped on the main checkout: nothing was planned for it.
    const adopted = (await s.delivery.baseline(s.source))!;
    const run = { ...s.run, id: "run-adopted", cwd: s.source, adopted, gitPlan: undefined, delivery: { state: "manual" as const, reason: "main_checkout" } };
    expect(await s.delivery.heldWork(run)).toBeNull();
    await writeFile(join(s.source, "left.txt"), "not committed\n");
    expect(await s.delivery.heldWork(run)).toBe("unpublished_work");
    await git(s.source, "add", "--", "left.txt");
    await git(s.source, "commit", "-m", "docs: left here");
    expect(await s.delivery.heldWork(run)).toBe("unpublished_work");
    // The branch may be gone from the remote since it was last fetched.
    await git(s.source, "update-ref", "refs/remotes/origin/left", "HEAD");
    expect(await s.delivery.heldWork(run)).toBe("unpublished_work");
    await git(s.source, "reset", "--hard", adopted.head);
    expect(await s.delivery.heldWork(run)).toBeNull();
    // Following a merge does not depend on the adopted agent's own checkout.
    expect(await s.delivery.openWork({ ...run, cwd: join(s.source, "gone") })).toBeNull();
    expect(await s.delivery.heldWork({ ...run, cwd: join(s.source, "gone") })).toBe("unpublished_work");
  });

  it("misses nothing staged or committed with an old date in an adopted checkout, and leaves no file in its repository", async () => {
    const s = await published();
    await writeFile(join(s.source, "kept.txt"), "as committed\n");
    await git(s.source, "add", "--", "kept.txt");
    await git(s.source, "commit", "-m", "docs: kept");
    await git(s.source, "update-ref", "refs/remotes/origin/kept", "HEAD");
    const adopted = (await s.delivery.baseline(s.source))!;
    const run = { ...s.run, id: "run-adopted", cwd: s.source, adopted, gitPlan: undefined, delivery: { state: "manual" as const, reason: "main_checkout" } };

    // Only the index differs: the file was put back without unstaging.
    await writeFile(join(s.source, "kept.txt"), "staged\n");
    await git(s.source, "add", "--", "kept.txt");
    await writeFile(join(s.source, "kept.txt"), "as committed\n");
    expect(await s.delivery.heldWork(run)).toBe("unpublished_work");
    await git(s.source, "reset", "--", "kept.txt");
    expect(await s.delivery.heldWork(run)).toBeNull();

    await git(s.source, "config", "core.splitIndex", "true");
    await writeFile(join(s.source, "kept.txt"), "edited\n");
    const shared = async () => (await readdir(join(s.source, ".git"))).filter(name => name.startsWith("sharedindex.")).sort();
    const before = await shared();
    expect(await s.delivery.heldWork(run)).toBe("unpublished_work");
    expect(await shared()).toEqual(before);
    await git(s.source, "checkout", "--", "kept.txt");

    // A patch applied with its own date: the commit is new although it reads as older than the run.
    process.env.GIT_COMMITTER_DATE = "2001-01-01T00:00:00Z";
    try {
      await git(s.source, "commit", "--allow-empty", "-m", "docs: applied patch");
    } finally {
      delete process.env.GIT_COMMITTER_DATE;
    }
    expect(await s.delivery.heldWork(run)).toBe("unpublished_work");
  });

  it("inspects a submodule of an adopted checkout without rewriting its index", async () => {
    const s = await published();
    const library = join(s.state, "..", "library");
    await mkdir(library);
    await git(library, "init", "--quiet");
    await writeFile(join(library, "lib.txt"), "library\n");
    await git(library, "add", "--", "lib.txt");
    await git(library, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-m", "docs: library");
    await git(s.source, "-c", "protocol.file.allow=always", "submodule", "add", "--", library, "vendored");
    await git(s.source, "config", "submodule.vendored.ignore", "all");
    await git(s.source, "commit", "-m", "chore: vendored library");
    const adopted = (await s.delivery.baseline(s.source))!;
    const run = { ...s.run, id: "run-adopted", cwd: s.source, adopted, gitPlan: undefined, delivery: { state: "manual" as const, reason: "main_checkout" } };
    await writeFile(join(s.source, "left.txt"), "not committed\n");
    // Same content with another time: a status that may take locks would refresh the submodule's index.
    const later = new Date(Date.now() + 60_000);
    await utimes(join(s.source, "vendored", "lib.txt"), later, later);
    const index = join(s.source, ".git", "modules", "vendored", "index");
    const before = await readFile(index);
    expect(await s.delivery.heldWork(run)).toBe("unpublished_work");
    expect((await readFile(index)).equals(before)).toBe(true);
  });

  it("leaves the run as it is while its checkout or branch holds more work or an operation is pending", async () => {
    const s = await published();
    const cwd = join(s.state, "..", "approval");
    await writeFile(join(cwd, "notes.txt"), "not published\n");
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    await git(cwd, "add", "--", "notes.txt");
    await git(cwd, "commit", "-m", "docs: more work");
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    await git(cwd, "reset", "--hard", s.candidate);
    expect(await s.delivery.observeMerged(s.run, settings)).not.toBeNull();

    // A retired checkout leaves the branch, which must not hold more than the commit either.
    await git(s.source, "worktree", "remove", "--", cwd);
    expect(await s.delivery.observeMerged(s.run, settings)).not.toBeNull();
    const branch = s.run.gitPlan!.branch;
    // Moved elsewhere with a change in it, the branch alone says nothing about what it holds.
    const moved_to = join(s.state, "..", "moved");
    await git(s.source, "worktree", "add", "--", cwd, branch);
    await git(s.source, "worktree", "move", "--", cwd, moved_to);
    await writeFile(join(moved_to, "notes.txt"), "not published\n");
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    // The old path made again as an empty folder proves nothing about the moved one.
    await mkdir(cwd);
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    await rm(cwd, { recursive: true });
    await rename(moved_to, moved_to + "-by-hand");
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    await git(s.source, "worktree", "prune");
    const ahead = await git(s.source, "commit-tree", s.candidate + "^{tree}", "-p", s.candidate, "-m", "docs: later");
    await git(s.source, "update-ref", "refs/heads/" + branch, ahead);
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
    await git(s.source, "update-ref", "refs/heads/" + branch, s.candidate);

    expect(await new GitOperationJournal(s.state).recordIntent({ id: "approval-merge", repository: "r", targetRef: "refs/zelqio/merge/approval",
      previousSha: s.candidate, expectedSha: moved })).toBe("recorded");
    expect(await s.delivery.observeMerged(s.run, settings)).toBeNull();
  });
});
