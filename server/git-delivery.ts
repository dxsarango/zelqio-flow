import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, opendir, readdir, readFile, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { z } from "zod";
import type { MergedPull } from "../shared/run-resolution";
import type { CoordinationBase } from "../shared/coordination";
import type { DeliveryDecisionInput } from "../shared/delivery-decision";
import { policyLayers, type ActionId } from "../shared/policy";
import type { RunAdoption, RunDelivery, RunGitPlan, RunRecord } from "../shared/runs";
import { anchorRef, integrationBaseRef } from "../shared/runs";
import type { ZelqioSettings } from "../shared/settings";
import { evaluateDeliveryDecision } from "./delivery-decision";
import type { ApprovalRequests } from "./approval-requests";
import { GitOperationJournal } from "./git-operation-journal";
import { inspectGitPreflight, isFullGitObjectId } from "./git-preflight";
import type { GitReconciliationOperation } from "./git-reconciliation";
import { GitCommandError, runGitCommand, type GitRunner } from "./git-runner";
import { inspectGitHubEvidence } from "./github-evidence";
import { githubCollaboratorPermission, githubReview, githubUser, inspectGitHubReviews } from "./github-review";
import { evaluate, validateLayers } from "./policy";
import { redactSecrets } from "./quota-signal";
import { VersionedStore } from "./store";
import type { CheckoutObservation } from "./work-environment";
import { inspectWorktreeRetirement } from "./worktree-retirement";
import { checkLocalPolicyPaths, localPolicyFile } from "./local-policy";
import { reviewEvidence } from "./independent-review";
import { classifyChange, parseRawDiff, touchesExperience, type ScannedFiles } from "./change-risk";

const sha = z.string().refine(isFullGitObjectId);
const githubReviewPageSize = 100;
const githubReviewPages = z.array(z.array(githubReview.extend({
  commit_id: sha.nullable(), author_association: z.string(),
})).max(githubReviewPageSize)).min(1);
const repositoryName = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/);
const branchName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/-]*$/);
const projectGrant = z.strictObject({
  commonDir: z.string().min(1),
  base: branchName,
  origin: z.string().min(1),
  upstream: repositoryName.optional(),
  policy: policyLayers,
  // A filesystem remote can opt in to Git's connectivity and fast-forward checks as its local policy.
  localDirect: z.boolean().optional(),
  requireOwnerReview: z.boolean().optional(),
  /**
   * Lets a local confirmation of the owner stand in for the merge click. Any client of the plugin RPC can send it and the
   * plugin cannot verify who, so it is off unless the owner turns it on for this destination.
   */
  localApproval: z.boolean().optional(),
  /**
   * Lets verified native GitHub approval satisfy Review First for this destination when enabled in git-projects.json.
   */
  githubApprovalSuffices: z.boolean().optional(),
  deferred: z.strictObject({
    taskId: z.string(), sha, destination: z.string(), expiresAt: z.int().positive(),
    independentReview: z.literal(true), validationEnvironment: z.literal(true),
  }).optional(),
});
type ProjectGrant = z.infer<typeof projectGrant>;
type GitSettings = Pick<ZelqioSettings, "git" | "mode" | "remoteAuthorization">;
type Effect = GitReconciliationOperation & { id: string; deferred?: true };
const effectPlans = z.strictObject({ plans: z.record(z.string(), z.strictObject({
  id: z.string(), repository: z.string(), targetRef: z.string(), previousSha: sha, expectedSha: sha, deferred: z.literal(true).optional(),
})) });

const githubRepo = z.object({
  full_name: repositoryName, default_branch: branchName, fork: z.boolean(),
  parent: z.object({ full_name: repositoryName }).optional(),
  allow_squash_merge: z.boolean().optional(),
  permissions: z.object({ push: z.boolean() }).optional(),
});
const pull = z.object({
  number: z.int().positive(), html_url: z.string(), state: z.enum(["open", "closed"]),
  merged_at: z.string().nullable(), merge_commit_sha: sha.nullable(), draft: z.boolean(),
  mergeable: z.boolean().nullable().optional(), mergeable_state: z.string().optional(),
  user: githubUser.pick({ login: true, id: true }).nullable().optional(),
  head: z.object({ ref: branchName, sha, repo: z.object({ full_name: repositoryName }).nullable() }),
  base: z.object({ ref: branchName, sha, repo: z.object({ full_name: repositoryName }) }),
});
type Pull = z.infer<typeof pull>;
const protection = z.object({
  required_status_checks: z.object({
    strict: z.boolean(), contexts: z.array(z.string()),
    checks: z.array(z.object({ context: z.string(), app_id: z.int().nullable() })),
  }).optional(),
  enforce_admins: z.object({ enabled: z.boolean() }),
  required_linear_history: z.object({ enabled: z.boolean() }),
  // Preserve GitHub's additional review policy fields in the policy revision.
  required_pull_request_reviews: z.looseObject({
    required_approving_review_count: z.int().nonnegative(),
    dismiss_stale_reviews: z.boolean(),
    require_code_owner_reviews: z.boolean(),
    require_last_push_approval: z.boolean(),
  }).optional(),
});
const checkPage = z.object({
  total_count: z.int().nonnegative(),
  check_runs: z.array(z.object({
    head_sha: sha, name: z.string(), status: z.string(),
    conclusion: z.string().nullable(), app: z.object({ id: z.int() }).nullable(),
  })),
});
const comparison = z.object({ status: z.enum(["ahead", "behind", "identical", "diverged"]) });
const queueStatus = z.object({ data: z.object({
  repository: z.object({ pullRequest: z.object({ isMergeQueueEnabled: z.boolean() }) }),
}) });

export class DeliveryBlocked extends Error {}
const block = (reason: string): never => { throw new DeliveryBlocked(reason); };
const errorCode = (error: unknown, code: number | string) =>
  error instanceof GitCommandError ? error.code === code : (error as NodeJS.ErrnoException)?.code === code;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const branchRef = (branch: string) => "refs/heads/" + branch;
const urlDigest = (url: string) => digest(url).slice(0, 16);
const nul = (value: string) => value.split("\0").filter(Boolean);
const canonical = (path: string) => process.platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path;
const samePath = (a: string, b: string) => canonical(a) === canonical(b);
const opaque = (label: string, object: string) => digest(label + ":" + object).slice(0, object.length);
const privatePath = /(?:^|\/)(?:\.env(?:[.-][^/]*)?|\.gitmodules|\.git|\.npmrc|\.netrc|\.pypirc|\.aws|\.ssh|id_(?:rsa|ed25519|ecdsa)|credentials(?:\.[^/]*)?|secrets?(?:\.[^/]*)?|[^/]+\.(?:pem|pfx|p12|key|jks|keystore))(?=\/|$)/i;
const privateText = /(?:[A-Za-z]:[\\/]|\\\\[^\s\\]+\\|\/(?:Users|home|private|tmp|var\/folders)\/|mailto:|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:ai[- ]generated|co-authored-by|generated (?:by|with)|chatgpt|claude code|copilot|codex)\b)/i;
const secretText = (line: string) => redactSecrets(line) !== line || /-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(line);

/**
 * Repository and worktree config can name programs that a later daemon Git call would start: content filters, merge and
 * diff drivers, transports, proxies, credential helpers, pagers, editors and URL rewrites. User and system config belong
 * to the owner and stay allowed.
 */
const unsafeConfigKey = new RegExp("^(?:" + [
  String.raw`filter\..+\.(?:clean|smudge|process)`, String.raw`merge\..+\.driver`,
  String.raw`diff\.(?:external|.+\.(?:textconv|command))`, String.raw`core\.(?:sshcommand|gitproxy|askpass|pager|editor)`,
  String.raw`sequence\.editor`, String.raw`gpg\.(?:.+\.)?program`, String.raw`credential\.(?:.+\.)?helper`,
  String.raw`remote\..+\.(?:proxy|uploadpack|receivepack|vcs)`, String.raw`url\..+\.(?:push)?insteadof`,
  String.raw`http\.(?:.+\.)?proxy`,
].join("|") + ")$");

/** Reads `git config --show-scope --show-origin --null --list`: every entry is `scope NUL origin NUL key LF value NUL`. */
function unsafeRepositoryConfig(listing: string) {
  const fields = listing.split(String.fromCharCode(0));
  for (let index = 0; index + 2 < fields.length; index += 3) {
    const scope = fields[index];
    if (scope !== "local" && scope !== "worktree") continue;
    if (unsafeConfigKey.test(fields[index + 2].split("\n", 1)[0].toLowerCase())) return true;
  }
  return false;
}

const conventionalHeader = /^(fix|feat|docs|refactor|test|chore|perf|build|ci|style|revert)(?:\(([^()\r\n]+)\))?(!)?:[ \t]+(\S.*)$/i;
const safeScope = /^[\p{L}\p{N}][\p{L}\p{N} ._/-]{0,50}$/u;
const safeSubject = (value: string) =>
  !!value && !privateText.test(value) && !secretText(value) && /^[\p{L}\p{N}][\p{L}\p{N} .,_()'-]{0,90}$/u.test(value);

function gitLabel(title: string | null, capability: RunRecord["capability"]) {
  const type = capability === "docs" ? "docs" : capability === "test" ? "test" : "feat";
  const first = (title ?? "").split(/\r?\n/, 1)[0].trim().replace(/^[a-z]+(?:\([^)]*\))?!?:\s+/i, "");
  return { type, subject: safeSubject(first) ? first : "deliver task changes" };
}

/**
 * The pull request title keeps an explicit leading Conventional Commit type instead of replacing it with the
 * capability default. Branch names and commit subjects keep using `gitLabel`.
 */
export function pullRequestTitle(title: string | null, capability: RunRecord["capability"]) {
  const first = (title ?? "").split(/\r?\n/, 1)[0].trim();
  const match = conventionalHeader.exec(first);
  if (!match) {
    const { type, subject } = gitLabel(title, capability);
    return type + ": " + subject;
  }
  const type = match[1]!.toLowerCase();
  const breaking = match[3] ? "!" : "";
  // A scope is newly public text: only emit it when it is plain and free of private or secret content.
  const scope = match[2] && safeScope.test(match[2]) &&
    !privateText.test(match[2]) && !secretText(match[2]) ? "(" + match[2] + ")" : "";
  const subject = match[4]!.trim();
  return type + scope + breaking + ": " + (safeSubject(subject) ? subject : "deliver task changes");
}

/** What Zelqio Flow itself recorded about the delegated tasks of a coordination. Structured facts only, never their text. */
export type TaskEvidence = { capability: RunRecord["capability"]; status: RunRecord["status"]; delivery: RunDelivery["state"] | null };

const taskNames: Record<string, string> = { implement: "Implementation", test: "QA", review: "Review", docs: "Documentation", coordinate: "Coordination" };

/**
 * The pull request description, composed only from structured facts Zelqio Flow recorded and the scanned file list. It never
 * copies the objective or any agent text, so nothing private or unverified is published, and it never claims a check result
 * that does not exist yet. No model writes it. The title already carries the objective.
 */
export function pullRequestBody(input: { files: string[]; candidate: string; reviews: RunRecord["reviews"]; tasks: TaskEvidence[] }) {
  const sections: string[] = [];
  // Bounded: the body travels on the command line, and a very long path or list must not stop the request after the push.
  const shown = input.files.filter(file => file.length <= 120 && !privateText.test(file) && !secretText(file));
  const list = shown.slice(0, 20).map(file => "- `" + file.replace(/`/g, "") + "`");
  if (shown.length > 20) list.push("- and " + (shown.length - 20) + " more");
  sections.push("## Changes\n\n" + (list.length ? input.files.length + (input.files.length === 1 ? " file changed:" : " files changed:") + "\n\n" + list.join("\n") : "No file list is available."));
  const reviews = (input.reviews ?? []).filter(entry => entry.sha === input.candidate);
  const approved = reviews.some(entry => entry.verdict === "approved" && entry.independent) ? "An independent review approved this exact commit."
    : reviews.some(entry => entry.verdict === "approved") ? "A review approved this commit, but Zelqio Flow could not confirm that it was independent."
    : "";
  const review = [approved, reviews.some(entry => entry.verdict === "changes_requested") ? "A review requested changes to this commit." : ""]
    .filter(Boolean).join(" ") || "No review is recorded for this commit.";
  const tasks = input.tasks.map(task => (taskNames[task.capability] ?? "Task") + ": " + task.status.replace(/_/g, " ") +
    (task.delivery ? " (" + task.delivery.replace(/_/g, " ") + ")" : ""));
  sections.push("## Verification\n\nVerified by Zelqio Flow:\n\n- " + review + "\n- Published commit: `" + input.candidate + "`" +
    (tasks.length ? "\n\nRecorded by Zelqio Flow for the delegated tasks (their own reports are not repeated here):\n\n" + tasks.map(line => "- " + line).join("\n") : "") +
    "\n\nThe required checks run on this pull request; no result is recorded at publication time.");
  // Only printable text reaches the command line: a control character would stop the request after the push.
  const text = sections.join("\n\n").split("").filter(character => { const code = character.charCodeAt(0); return code === 10 || code === 13 || (code > 31 && code !== 127); }).join("");
  return text.length > 6000 ? text.slice(0, 6000) : text;
}

function githubRemote(url: string) {
  return /^(?:https:\/\/github\.com\/|git@github\.com:)([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(url)?.[1].toLowerCase();
}

/** Reads operator policy from plugin state, never from the checkout or an agent-supplied RPC. */
export function readGitProjectGrants(directory: string) {
  return async (commonDir: string): Promise<ProjectGrant | null> => {
    const file = join(directory, "git-projects.json");
    try {
      if (!(await lstat(file)).isFile()) return null;
      const grants = z.array(projectGrant).parse(JSON.parse(await readFile(file, "utf8")));
      const matches = grants.filter(grant => samePath(grant.commonDir, commonDir));
      return matches.length === 1 && validateLayers(matches[0].policy).ok ? matches[0] : null;
    } catch {
      return null;
    }
  };
}

interface Checkout {
  cwd: string;
  commonDir: string;
  gitDir: string;
  repository: string;
  ref: string;
  head: string;
  tracked: string[];
  untracked: string[];
  operation: boolean;
}

interface Destination {
  url: string;
  origin: string;
  repository: string;
  base: string;
  /** What a plan taken from this destination's integration branch records, from the very URL read here. */
  integration: string;
  local: boolean;
  grant: ProjectGrant;
}

function remoteIdentity(repository: string, target: Destination) {
  return digest(JSON.stringify([repository, target.url, target.origin, target.repository, target.base]));
}

/** How many times in a row an uncertain delivery is looked at again (one per minute) before it stays blocked. */
const MAX_UNCERTAIN_POLLS = 10;

/** How many new candidates Autopilot produces for one delivery after the remote base moved, before it stops for review. */
const MAX_AUTOPILOT_ITERATIONS = 3;

export class GitDelivery {
  private readonly journal: GitOperationJournal;
  private readonly plans: VersionedStore<z.infer<typeof effectPlans>>;

  constructor(
    private readonly directory: string,
    private readonly run: GitRunner = runGitCommand(),
    private readonly readGrant = readGitProjectGrants(directory),
    private readonly clock = Date.now,
    /** The current values for this run: the settings its scopes resolve to, not only the global ones. */
    private readonly readSettings?: (run: RunRecord) => Promise<GitSettings | null>,
    /** Local owner approvals. Without it, Review First keeps waiting for a human outside the plugin. */
    private readonly approvals?: ApprovalRequests,
  ) {
    this.journal = new GitOperationJournal(directory);
    this.plans = new VersionedStore({
      dir: directory, name: "git-delivery-plans", version: 1, schema: effectPlans, defaults: () => ({ plans: {} }),
    });
  }

  private gitVersion?: Promise<[number, number]>;

  /** `git --version`, read once per instance (a failed read is not remembered). */
  private installedGit(cwd: string) {
    return this.gitVersion ??= this.run("git", ["--version"], cwd).then(output => {
      const match = /^git version (\d+)\.(\d+)/.exec(output.trim());
      if (!match) throw new Error("git version unreadable");
      return [Number(match[1]), Number(match[2])] as [number, number];
    }).catch(error => {
      this.gitVersion = undefined;
      throw error;
    });
  }

  private git(cwd: string, ...args: string[]) {
    // Avoid hooks, replacement objects, and arbitrary Git remote helpers in daemon-owned commands.
    return this.run("git", ["--no-replace-objects", "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
      "-c", "core.fsmonitor=false",
      "-c", "protocol.allow=never", "-c", "protocol.https.allow=always", "-c", "protocol.ssh.allow=always",
      "-c", "protocol.file.allow=always", ...args], cwd);
  }

  /** Reads objects already present: no transport is allowed, so a partial clone cannot download on demand. */
  private gitLocal(cwd: string, ...args: string[]) {
    return this.run("git", ["--no-replace-objects", "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
      "-c", "core.fsmonitor=false", "-c", "protocol.allow=never", ...args], cwd, { GIT_NO_LAZY_FETCH: "1" });
  }

  /** Runs Git with a private index so the checkout's own staging area is never touched. */
  private gitIndex(cwd: string, index: string, ...args: string[]) {
    return this.run("git", ["--no-replace-objects", "-c", "core.hooksPath=" + (process.platform === "win32" ? "NUL" : "/dev/null"),
      // A split index would leave a shared file in the repository after the private one is removed.
      "-c", "core.fsmonitor=false", "-c", "core.splitIndex=false", ...args], cwd, { GIT_INDEX_FILE: index });
  }

  private async api<T>(cwd: string, schema: z.ZodType<T>, route: string, ...args: string[]): Promise<T> {
    return schema.parse(JSON.parse(await this.run("gh", ["api", "--hostname", "github.com", route, ...args], cwd)));
  }

  private async revision(cwd: string, ref: string) {
    return sha.parse((await this.git(cwd, "rev-parse", "--verify", "--end-of-options", ref + "^{commit}")).trim());
  }

  /** The commit of exactly this ref: `rev-parse` would fall back to another ref whose name ends the same way. */
  private async tip(cwd: string, ref: string) {
    return sha.parse((await this.gitLocal(cwd, "show-ref", "--verify", "--hash", "--", ref)).trim());
  }

  /** `local`: no transport at all, so looking at a partial clone downloads and writes nothing. */
  private async checkout(path: string, local = false): Promise<Checkout> {
    const git = (cwd: string, ...args: string[]) => local ? this.gitLocal(cwd, ...args) : this.git(cwd, ...args);
    const root = (await git(path, "rev-parse", "--show-toplevel")).trim();
    const cwd = await realpath(root);
    // Before any command that can run a configured filter, driver or transport (status, add, merge, push...).
    // The listing is read as the daemon sees it, so the `-c` overrides of git() are deliberately absent.
    if (unsafeRepositoryConfig(await this.run("git", ["config", "--show-scope", "--show-origin", "--null", "--list"], cwd))) block("unsafe_git_config");
    const [common, dir, ref, head, tracked, untracked] = await Promise.all([
      git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
      git(cwd, "rev-parse", "--absolute-git-dir"),
      git(cwd, "symbolic-ref", "-q", "HEAD").catch(error => {
        if (errorCode(error, 1)) return "";
        throw error;
      }),
      git(cwd, "rev-parse", "--verify", "--end-of-options", "HEAD^{commit}").then(out => sha.parse(out.trim())),
      // Status can refresh the index under an optional lock. Concurrent snapshots must stay read-only.
      git(cwd, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=no", "--ignore-submodules=none"),
      git(cwd, "ls-files", "-z", "--others", "--exclude-standard"),
    ]);
    const [commonDir, gitDir] = await Promise.all([realpath(common.trim()), realpath(dir.trim())]);
    const operations = await Promise.all(["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply",
      "sequencer", "BISECT_START", "index.lock"].map(name => lstat(join(gitDir, name)).then(() => true, error => {
      if (errorCode(error, "ENOENT")) return false;
      throw error;
    })));
    return { cwd, commonDir, gitDir, repository: digest(canonical(commonDir)), ref: ref.trim(), head,
      tracked: nul(tracked), untracked: nul(untracked), operation: operations.some(Boolean) };
  }

  private async ancestor(cwd: string, before: string, after: string) {
    return this.git(cwd, "merge-base", "--is-ancestor", before, after).then(() => true, error => {
      if (errorCode(error, 1)) return false;
      throw error;
    });
  }

  private async insideWorktree(cwd: string) {
    const inside = await this.git(cwd, "rev-parse", "--is-inside-work-tree").catch(error => {
      // Distinguish a non-repository from a missing/broken Git executable or an inaccessible checkout.
      const discoveryFailure = /^git failed: fatal: not a git repository \(or any (?:of the parent directories|parent up to mount point)\b/i;
      if (error instanceof GitCommandError && error.code === 128 && discoveryFailure.test(error.message)) return "";
      throw error;
    });
    return inside.trim();
  }

  /** Read the directory and Git identity even when the checkout has no usable branch tip. */
  async workspaceRepository(cwd: string) {
    try {
      if (!isAbsolute(cwd)) return { kind: "unverifiable" } as const;
      await (await opendir(cwd)).close();
      cwd = await realpath(cwd);
    } catch {
      return { kind: "inaccessible" } as const;
    }
    try {
      const inside = await this.insideWorktree(cwd);
      if (!inside) return { kind: "directory", cwd } as const;
      // A bare repository and paths inside Git metadata return false.
      if (inside !== "true") return { kind: "unverifiable" } as const;
      const [common, dir, top] = await Promise.all([
        this.git(cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"),
        this.git(cwd, "rev-parse", "--absolute-git-dir"),
        this.git(cwd, "rev-parse", "--show-toplevel"),
      ]);
      const [commonDir, gitDir, root] = await Promise.all([common, dir, top].map(path => realpath(path.trim())));
      const linked = !samePath(gitDir, commonDir);
      if (linked && !await this.registeredWorktree(cwd, root)) return { kind: "unverifiable" } as const;
      return { kind: "git", cwd, root, repository: digest(canonical(commonDir)), linked } as const;
    } catch {
      return { kind: "unverifiable" } as const;
    }
  }

  private async registeredWorktree(source: string, cwd: string) {
    return nul(await this.git(source, "worktree", "list", "--porcelain", "-z"))
      .some(line => line.startsWith("worktree ") && samePath(line.slice(9), cwd));
  }

  async plan(cwd: string, run: Pick<RunRecord, "id" | "title" | "capability">): Promise<RunGitPlan | undefined> {
    if (await this.insideWorktree(cwd) !== "true") return undefined;
    const base = await this.checkout(cwd);
    this.preflight(base, base.ref, base.head, base, true);
    const { type, subject } = gitLabel(run.title, run.capability);
    const slug = subject.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-|-$/g, "");
    return { repository: base.repository, source: base.cwd, baseRef: base.ref, baseSha: base.head,
      branch: type + "/" + (slug || "task") + "-" + run.id.replace(/^run-/, "") };
  }

  /**
   * What `plan` would start from in this checkout, and how that compares with the branch the project integrates into, as
   * last fetched: on the remote delivery would target (`upstream` for a fork, else `origin`), the base of the delivery
   * grant or else that remote's default branch. Reads only; it never fetches.
   */
  async describeBase(cwd: string, workflow: GitSettings["git"]["workflow"]): Promise<CoordinationBase> {
    const tree = await this.checkout(cwd);
    // An unreadable grant only leaves the comparison to the remote default: delivery still refuses on its own.
    const grant = await this.readGrant(tree.commonDir).catch(() => undefined);
    const declared = grant && samePath(grant.commonDir, tree.commonDir) && branchName.safeParse(grant.base).success ? grant : null;
    const absent = (error: unknown) => {
      if (errorCode(error, 1)) return "";
      throw error;
    };
    const name = workflow === "fork" ? "upstream" : "origin";
    const remote = "refs/remotes/" + name + "/";
    const ref = declared ? remote + declared.base
      : (await this.gitLocal(tree.cwd, "symbolic-ref", "-q", remote + "HEAD").catch(absent)).trim();
    // A remote HEAD pointing outside that remote's refs is not an integration branch.
    const known = ref.startsWith(remote) && await this.tip(tree.cwd, ref).catch(error => {
      if (errorCode(error, 128)) return "";
      throw error;
    });
    let integration: CoordinationBase["integration"] = null;
    const url = known && (await this.gitLocal(tree.cwd, "remote", "get-url", "--all", name).catch(() => "")).trim();
    if (known && url) {
      const [ahead, behind] = (await this.gitLocal(tree.cwd, "rev-list", "--left-right", "--count", tree.head + "..." + known)).trim().split(/\s+/).map(Number);
      integration = { ref: ref.replace(/^refs\/remotes\//, ""), sha: known, remote: urlDigest(url), ahead: ahead!, behind: behind! };
    }
    return { ref: tree.ref, sha: tree.head, directory: tree.cwd, uncommitted: tree.tracked.length + tree.untracked.length, integration };
  }

  private preflight(checkout: Checkout, baseRef: string, baseSha: string, base: Checkout, allowDirty = false) {
    const result = inspectGitPreflight({ repository: base.repository, baseRef, baseSha }, {
      repository: checkout.repository, headSha: checkout.head,
      refs: new Map([[base.ref, base.head]]),
      worktree: allowDirty || !checkout.tracked.length && !checkout.untracked.length ? "clean" : "dirty",
      operation: checkout.operation ? "in_progress" : "none",
    });
    if (result.status !== "snapshot_ready") block(result.status);
  }

  /** Records HEAD and the files already modified when an agent created natively is adopted. Never changes the checkout. */
  async baseline(cwd: string): Promise<RunAdoption | null> {
    try {
      if ((await this.git(cwd, "rev-parse", "--is-inside-work-tree")).trim() !== "true") return null;
      const tree = await this.checkout(cwd);
      const changed = nul(await this.git(tree.cwd, "--no-optional-locks", "diff", "--no-renames", "--name-only", "-z", "HEAD", "--"));
      return { repository: tree.repository, head: tree.head, ref: tree.ref, dirty: [...new Set([...changed, ...tree.untracked])].slice(0, 50) };
    } catch {
      return null;
    }
  }

  /**
   * Observes a checkout for work-environment validation. Read-only and never throws: anything Git cannot confirm is
   * reported as missing, so the validator blocks instead of assuming.
   */
  async inspectCheckout(cwd: string, expectedBase: string | null): Promise<CheckoutObservation> {
    const observed: CheckoutObservation = { path: cwd, isGitCheckout: false, entryCount: 0, head: null, baseReachable: false,
      registered: false, dirtyEntries: 0, claimedByOther: false };
    try {
      observed.entryCount = (await readdir(cwd)).filter(name => name !== ".git").length;
      const root = await realpath((await this.git(cwd, "rev-parse", "--show-toplevel")).trim());
      const same = (a: string, b: string) => a.replaceAll("\\", "/").toLowerCase() === b.replaceAll("\\", "/").toLowerCase();
      if (!same(root, await realpath(cwd))) return observed;
      observed.isGitCheckout = true;
      observed.head = (await this.git(root, "rev-parse", "--verify", "HEAD")).trim();
      observed.baseReachable = expectedBase === null || await this.git(root, "merge-base", "--is-ancestor", expectedBase, observed.head)
        .then(() => true, () => false);
      observed.registered = nul(await this.git(root, "worktree", "list", "--porcelain", "-z"))
        .some(entry => entry.startsWith("worktree ") && same(entry.slice(9), root));
      observed.dirtyEntries = nul(await this.git(root, "--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=all")).length;
    } catch {
      // Whatever Git could not confirm stays at its blocking default.
    }
    return observed;
  }

  /**
   * Delivers the work of an adopted agent without moving its checkout. Only a linked worktree whose changes are
   * attributable to the run (clean at adoption, still on the recorded history) is committed, on a new branch created
   * from the exact tree with a private index. A new worktree checks that branch out for publication. The user's main
   * checkout is never committed to or published from: the result is a manual delivery with the exact next step.
   */
  async adopt(run: RunRecord, title: string | null): Promise<{ plan?: RunGitPlan; delivery: RunDelivery }> {
    const baseline = run.adopted!;
    const { type, subject } = gitLabel(title, run.capability);
    const slug = subject.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").slice(0, 40).replace(/^-|-$/g, "");
    let branch = type + "/" + (slug || "task") + "-" + run.id.replace(/^run-/, "");
    const manual = (reason: string, dirty: boolean): { delivery: RunDelivery } => ({ delivery: { state: "manual", reason,
      next: dirty ? `git switch -c ${branch} && git add -A && git commit -m "${type}: ${subject}"` : `git branch ${branch}` } });
    const id = run.id + "-adopt";
    try {
      const tree = await this.checkout(run.cwd);
      if (tree.repository !== baseline.repository) return manual("checkout_moved", false);
      const saved = await this.plans.update(state => ({ result: state.plans[id] }));
      let candidate = saved?.expectedSha;
      if (saved) branch = saved.targetRef.slice("refs/heads/".length);
      else {
        if (tree.operation) return { delivery: { state: "blocked", reason: "operation_in_progress", nextAt: this.clock() + 60_000 } };
        const dirty = tree.tracked.length > 0 || tree.untracked.length > 0;
        if (!dirty && tree.head === baseline.head) return { delivery: { state: "no_changes", sha: tree.head } };
        if (samePath(tree.gitDir, tree.commonDir)) return manual("main_checkout", dirty);
        if (baseline.dirty.length) return manual("baseline_dirty", dirty);
        if (!await this.ancestor(tree.cwd, baseline.head, tree.head)) return manual("checkout_moved", dirty);
        candidate = tree.head;
        if (dirty) {
          const changed = [...tree.untracked, ...nul(await this.git(tree.cwd, "diff", "--no-renames", "--name-only", "-z", "HEAD", "--"))];
          if (changed.some(path => privatePath.test(path))) block("sensitive_content");
          const index = join(tree.gitDir, "zelqio-" + run.id + ".index");
          try {
            await this.gitIndex(tree.cwd, index, "read-tree", tree.head);
            await this.gitIndex(tree.cwd, index, "--literal-pathspecs", "add", "-A", "--", ".");
            const contents = sha.parse((await this.gitIndex(tree.cwd, index, "write-tree")).trim());
            if ((await this.scan(tree.cwd, [tree.head, contents], false)).length) {
              candidate = sha.parse((await this.git(tree.cwd, "commit-tree", contents, "-p", tree.head, "-m", type + ": " + subject)).trim());
            }
          } finally {
            await rm(index, { force: true });
          }
        }
        if (candidate === baseline.head) return { delivery: { state: "no_changes", sha: candidate } };
      }
      const ref = branchRef(branch);
      const absent = opaque("absent " + ref, candidate!);
      const intent = await this.effect(id, { repository: tree.repository, targetRef: ref, previousSha: absent, expectedSha: candidate! },
        async () => this.revision(tree.cwd, ref).catch(() => absent),
        async operation => {
          await this.git(tree.cwd, "update-ref", "-m", "deliver run", ref, operation.expectedSha, "0".repeat(operation.expectedSha.length));
        });
      if (await this.revision(tree.cwd, ref) !== intent.expectedSha) block("worktree_changed");

      const path = join(this.directory, "adopted", run.id);
      const registered = nul(await this.git(tree.cwd, "worktree", "list", "--porcelain", "-z"))
        .some(line => line.startsWith("worktree ") && samePath(line.slice(9).replaceAll("\\", "/"), path.replaceAll("\\", "/")));
      if (!registered) {
        await mkdir(dirname(path), { recursive: true });
        await this.git(tree.cwd, "worktree", "add", "--", path, branch).catch(() => block("isolation_unverified"));
      }
      const delivery = await this.checkout(path);
      if (delivery.repository !== tree.repository || delivery.ref !== ref || delivery.head !== intent.expectedSha ||
          samePath(delivery.cwd, tree.cwd) || samePath(delivery.gitDir, delivery.commonDir) ||
          delivery.operation || delivery.tracked.length || delivery.untracked.length) block("isolation_unverified");
      return {
        plan: { repository: tree.repository, source: tree.cwd, baseRef: baseline.ref.startsWith("refs/heads/") ? baseline.ref : ref,
          baseSha: baseline.head, branch, cwd: delivery.cwd, workspaceId: "adopted-" + run.id },
        delivery: { state: "pending", sha: intent.expectedSha },
      };
    } catch (error) {
      const reason = error instanceof DeliveryBlocked ? error.message : "git_evidence_unavailable";
      return { delivery: { state: "blocked", ...this.outcome(run, reason) } };
    }
  }

  /**
   * Reason and schedule of a blocked delivery. An uncertain outcome is looked at again every minute, but only
   * `MAX_UNCERTAIN_POLLS` times in a row: after that it stays blocked with a clear reason and no `nextAt`.
   */
  private outcome(run: RunRecord, reason: string): { reason: string; nextAt?: number; polls?: number } {
    if (!["operation_uncertain", "git_evidence_unavailable"].includes(reason)) return { reason };
    const polls = (run.delivery?.polls ?? 0) + 1;
    return polls > MAX_UNCERTAIN_POLLS ? { reason: "uncertain_retries_exhausted", polls } : { reason, nextAt: this.clock() + 60_000, polls };
  }

  /**
   * Delivery needs the base branch. Asked before a worktree is created, so that a branch removed or rewritten since
   * planning, or an integration branch that a selection made now would no longer offer, stops the run without leaving
   * anything behind.
   */
  async requireBase(plan: RunGitPlan, workflow?: GitSettings["git"]["workflow"]): Promise<void> {
    const ref = anchorRef(plan.baseRef);
    let anchor: string | null = null;
    if (ref === plan.baseRef) anchor = await this.tip(plan.source, ref).catch(() => null);
    else {
      // One reading, the same that offered it: grant, remote default, remote URL, workflow and commit may all have changed.
      const found = workflow && (await this.describeBase(plan.source, workflow)).integration;
      if (found && integrationBaseRef(found.ref, found.remote) === plan.baseRef) anchor = found.sha;
    }
    if (!anchor || !await this.ancestor(plan.source, plan.baseSha, anchor)) block("base_diverged");
  }

  async attach(plan: RunGitPlan, path: string, workspaceId: string): Promise<RunGitPlan> {
    const tree = await this.checkout(path);
    if (!workspaceId || tree.repository !== plan.repository || tree.ref !== branchRef(plan.branch) ||
        tree.head !== plan.baseSha || samePath(tree.cwd, plan.source) || samePath(tree.gitDir, tree.commonDir) ||
        tree.operation || tree.tracked.length || tree.untracked.length) block("isolation_unverified");
    return { ...plan, cwd: tree.cwd, workspaceId };
  }

  private async managed(plan: RunGitPlan, local = false): Promise<Checkout> {
    if (!plan.cwd || !plan.workspaceId) return block("isolation_unverified");
    const tree = await this.checkout(plan.cwd, local);
    if (tree.repository !== plan.repository || tree.ref !== branchRef(plan.branch) ||
        !samePath(tree.cwd, plan.cwd) || samePath(tree.cwd, plan.source) || samePath(tree.gitDir, tree.commonDir)) {
      return block("isolation_unverified");
    }
    const range = ["rev-list", "--left-right", "--count", plan.baseSha + "..." + tree.head];
    const [behind, ahead] = (await (local ? this.gitLocal(tree.cwd, ...range) : this.git(tree.cwd, ...range))).trim().split(/\s+/).map(Number);
    if (behind !== 0 || !Number.isSafeInteger(ahead) || ahead < 0) block("base_diverged");
    return tree;
  }

  /**
   * Persist the known transition before invoking the CLI. An existing intent is observation-only.
   * Remote effects with an unknown output SHA use a receipt ref whose observation is specific to the exact
   * candidate (a verified PR tuple, merge receipt or missing registered checkout).
   */
  private async effect(
    id: string, proposed: Omit<Effect, "id">,
    observe: (intent: Effect) => Promise<string | null>,
    apply: (intent: Effect) => Promise<void>,
  ): Promise<Effect> {
    const intent = await this.plans.update<Effect>(state => {
      if (Object.hasOwn(state.plans, id)) return { result: state.plans[id] };
      const pending = { id, ...proposed };
      return { result: pending, next: { plans: { ...state.plans, [id]: pending } } };
    });
    if (intent.repository !== proposed.repository || intent.targetRef !== proposed.targetRef) return block("operation_target_changed");
    const reconcile = async () => {
      const current = await observe(intent);
      return this.journal.reconcile(id, {
        repository: intent.repository, ref: intent.targetRef,
        observation: current ? { status: "present", sha: current, object: "verified" } : { status: "unreadable" },
      });
    };
    const started = await this.journal.recordIntent({
      id, repository: intent.repository, targetRef: intent.targetRef, previousSha: intent.previousSha, expectedSha: intent.expectedSha,
    });
    if (started === "blocked") return block("operation_pending");
    if (started === "recorded") {
      if (await observe(intent) !== intent.previousSha) {
        if ((await reconcile()).status === "applied") return intent;
        // Refused before anything was dispatched: release the repository instead of leaving the intent pending.
        await this.journal.abort(id);
        return block("operation_target_changed");
      }
      try { await apply(intent); } catch (error) {
        if ((await reconcile()).status === "applied") return intent;
        // A pre-dispatch check refused (the command never ran): abort. A failed command stays uncertain.
        if (error instanceof DeliveryBlocked && error.message !== "operation_uncertain") {
          await this.journal.abort(id);
          throw error;
        }
        return block("operation_uncertain");
      }
    }
    const completion = await reconcile();
    if (completion.status !== "applied" && completion.status !== "already_applied") return block("operation_uncertain");
    return intent;
  }

  private async scan(cwd: string, args: string[], publication: boolean): Promise<ScannedFiles> {
    const files = parseRawDiff(await this.git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--raw", "-z", ...args, "--"));
    if (files.some(path => privatePath.test(path) || [...path].some(character => character.charCodeAt(0) < 32))) block("sensitive_content");
    if (!files.length) return files;
    const patch = await this.git(cwd, "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--no-color", "-U0", ...args, "--");
    if (/^(?:new file mode (?:120000|160000)|new mode (?:120000|160000)|\+Subproject commit )/m.test(patch) ||
        patch.split("\n").some(line => /^\+(?!\+\+)/.test(line) && secretText(line.slice(1)))) block("sensitive_content");
    if (publication && /^Binary files .* differ$/m.test(patch)) block("unverified_content");
    return files;
  }

  private async checkPolicyDelivery(run: RunRecord, cwd: string, paths: string[]) {
    const allowed = new Set(run.local?.files?.map(localPolicyFile));
    if (paths.some(path => path.includes("\\") || !localPolicyFile(path) || !allowed.has(path)) ||
        !await checkLocalPolicyPaths(cwd, paths)) block("local_scope_violation");
  }

  private async checkPolicyTree(run: RunRecord, cwd: string, base: string, candidate: string) {
    const delta = nul(await this.git(cwd, "diff", "--raw", "--no-renames", "-z", base, candidate, "--"));
    const paths = [];
    for (let i = 0; i < delta.length; i += 2) {
      const mode = /^:(?:000000|100644|100755) (?:000000|100644|100755) /.test(delta[i]);
      if (!mode || delta[i + 1] === undefined) block("local_scope_violation");
      paths.push(delta[i + 1]);
    }
    await this.checkPolicyDelivery(run, cwd, paths);
  }

  private async commit(run: RunRecord, plan: RunGitPlan) {
    const tree = await this.managed(plan);
    const base = await this.tip(tree.cwd, anchorRef(plan.baseRef));
    const recorded = await this.revision(tree.cwd, plan.baseSha);
    if (!await this.ancestor(tree.cwd, recorded, base)) block("base_diverged");
    const anchor = "refs/zelqio/base/" + run.id;
    this.preflight(tree, anchor, plan.baseSha, { ...tree, ref: anchor, head: recorded }, true);
    const id = run.id + "-commit";
    const saved = await this.plans.update(state => ({ result: state.plans[id] }));
    const policy = !!run.local?.policyId;
    if (policy && tree.head !== plan.baseSha && tree.head !== saved?.expectedSha) block("local_scope_violation");
    if (!saved && !tree.tracked.length && !tree.untracked.length) return tree.head;
    let expected = saved?.expectedSha;
    if (!expected) {
      const changed = [
        ...tree.untracked,
        ...nul(await this.git(tree.cwd, "diff", "--no-renames", "--name-only", "-z", "HEAD", "--")),
        ...nul(await this.git(tree.cwd, "diff", "--cached", "--no-renames", "--name-only", "-z", "HEAD", "--")),
      ];
      if (changed.some(path => privatePath.test(path))) block("sensitive_content");
      if (policy) await this.checkPolicyDelivery(run, tree.cwd, changed);
      await this.git(tree.cwd, "--literal-pathspecs", "add", "-A", "--", ...(policy ? [...new Set(changed)] : ["."]));
      const index = sha.parse((await this.git(tree.cwd, "write-tree")).trim());
      if (policy) await this.checkPolicyTree(run, tree.cwd, plan.baseSha, index);
      if (!(await this.scan(tree.cwd, [tree.head, index], false)).length) return tree.head;
      const { type, subject } = gitLabel(run.title, run.capability);
      expected = sha.parse((await this.git(tree.cwd, "commit-tree", index, "-p", tree.head, "-m", type + ": " + subject)).trim());
    }
    if (policy) await this.checkPolicyTree(run, tree.cwd, plan.baseSha, expected);
    const intent = await this.effect(id, { repository: tree.repository, targetRef: tree.ref, previousSha: tree.head, expectedSha: expected },
      () => this.revision(tree.cwd, tree.ref), async operation => {
        const fresh = await this.managed(plan);
        if (fresh.operation || fresh.head !== operation.previousSha) block("operation_target_changed");
        const contents = (await this.git(tree.cwd, "rev-parse", operation.expectedSha + "^{tree}")).trim();
        if ((await this.git(tree.cwd, "write-tree")).trim() !== contents) block("worktree_changed");
        if (policy) await this.checkPolicyTree(run, tree.cwd, plan.baseSha, operation.expectedSha);
        await this.git(tree.cwd, "update-ref", "-m", "deliver run", tree.ref, operation.expectedSha, operation.previousSha);
      });
    if (await this.revision(tree.cwd, tree.ref) !== intent.expectedSha) block("worktree_changed");
    return intent.expectedSha;
  }

  /**
   * Whether the checkout of an adopted agent, which is not the one the delivery publishes from, holds anything that neither
   * the baseline nor the expected commit has: files that differ from the expected commit, entries staged with other content,
   * or commits, however they are dated. A fetched remote ref proves nothing here: its branch may be gone from the remote.
   * What cannot be read counts. The working files are compared through a private index; no object is written.
   */
  private async adoptedWork(run: RunRecord, expected: string): Promise<boolean> {
    const baseline = run.adopted!;
    try {
      const tree = await this.checkout(run.cwd, true);
      if (tree.repository !== baseline.repository || tree.operation) return true;
      if (tree.tracked.length || tree.untracked.length) {
        // The real index can hold content that the files no longer show.
        const staged = async (against: string) => nul(await this.gitLocal(tree.cwd, "diff-index", "--cached", "--no-renames",
          "--ignore-submodules=none", "--name-only", "-z", against, "--"));
        const unexpected = new Set(await staged(expected));
        if ((await staged(tree.head)).some(path => unexpected.has(path))) return true;
        const index = join(tree.gitDir, "zelqio-" + run.id + ".open-index");
        try {
          await this.gitIndex(tree.cwd, index, "read-tree", expected);
          await this.gitIndex(tree.cwd, index, "update-index", "-q", "--refresh").catch(error => { if (!errorCode(error, 1)) throw error; });
          if (nul(await this.gitIndex(tree.cwd, index, "--no-optional-locks", "diff-files", "--ignore-submodules=none",
              "--name-only", "-z")).length ||
              nul(await this.gitIndex(tree.cwd, index, "ls-files", "-z", "--others", "--exclude-standard")).length) return true;
        } finally {
          await rm(index, { force: true });
        }
      }
      return !!(await this.gitLocal(tree.cwd, "rev-list", "-n", "1", "HEAD", "--not", baseline.head, expected)).trim();
    } catch {
      return true;
    }
  }

  /** A published or merged run expects its commit; any other, the one it started from. */
  private expectedCommit(run: RunRecord): string | undefined {
    const delivery = run.delivery;
    return delivery?.sha && (delivery.prUrl || ["merged", "direct", "integrated"].includes(delivery.state))
      ? delivery.sha : run.gitPlan?.baseSha ?? run.adopted?.head;
  }

  /** openWork, and also the checkout of an adopted agent: what a person asks to stop seeing must hold nothing in either. */
  async heldWork(run: RunRecord): Promise<"operation_pending" | "unpublished_work" | null> {
    const open = await this.openWork(run);
    if (open || !run.adopted) return open;
    return await this.adoptedWork(run, this.expectedCommit(run)!) ? "unpublished_work" : null;
  }

  /**
   * Without any transport and changing nothing of the run: what of it is still open in Git. A pending operation, or work
   * beyond the expected commit that exists only in its delivery checkout or branch.
   */
  async openWork(run: RunRecord, expected?: string): Promise<"operation_pending" | "unpublished_work" | null> {
    if ((await this.journal.read()).operations.some(entry => entry.status === "pending" && entry.intent.id.startsWith(run.id + "-"))) {
      return "operation_pending";
    }
    const plan = run.gitPlan;
    if (!plan) return null;
    const head = expected ?? this.expectedCommit(run)!;
    // Only the planned checkout may hold the branch: any other holds it because it was moved, or is another copy, and what
    // is in it cannot be told from the branch. A retired checkout leaves no registration.
    const real = (path: string) => realpath(path).catch(() => path);
    const planned = plan.cwd ? await real(plan.cwd) : undefined;
    let listed = "", held = false;
    for (const line of nul(await this.gitLocal(plan.source, "worktree", "list", "--porcelain", "-z"))) {
      if (line.startsWith("worktree ")) listed = line.slice(9);
      else if (line === "branch " + branchRef(plan.branch)) {
        if (!planned || !samePath((await real(listed)).replaceAll("\\", "/"), planned.replaceAll("\\", "/"))) return "unpublished_work";
        held = true;
      }
    }
    if (plan.cwd && await lstat(plan.cwd).catch(error => { if (errorCode(error, "ENOENT")) return null; throw error; })) {
      // A directory that cannot be proven to be the clean checkout counts as open.
      const work = await this.managed(plan, true).catch(() => null);
      return !work || work.head !== head || work.operation || work.tracked.length || work.untracked.length ? "unpublished_work" : null;
    }
    if (held) return "unpublished_work";
    const tip = (await this.gitLocal(plan.source, "for-each-ref", "--format=%(objectname)", branchRef(plan.branch))).trim();
    return tip && tip !== head ? "unpublished_work" : null;
  }

  /**
   * Read-only: whether the pull request this run published was merged, and how the merged head relates to the published
   * commit. Null when nothing is provable or when something of the run is still open: the project no longer authorizes that
   * publication; the publication was not recorded to this destination and base; an operation of the run is pending; its
   * checkout or branch holds work beyond the commit; not merged; another repository, base or branch; or a head that no
   * longer holds the commit (rewritten or rebased before the merge).
   */
  async observeMerged(run: RunRecord, settings: GitSettings): Promise<MergedPull | null> {
    const plan = run.gitPlan, candidate = run.delivery?.sha, prUrl = run.delivery?.prUrl;
    const number = prUrl?.match(/\/pull\/([1-9]\d*)$/)?.[1];
    if (!plan || !candidate || !prUrl || !number || run.local || run.parentRunId) return null;
    // Only where delivery itself would follow a pull request, and never once a person took the checkout over.
    if (settings.git.workflow !== "pull_request" && settings.git.workflow !== "fork") return null;
    if (run.delivery!.reason === "checkout_taken_over") return null;
    const tree = await this.checkout(plan.source, true);
    if (tree.repository !== plan.repository) return null;
    const target = await this.destination(tree, settings);
    if (!target || prUrl.toLowerCase() !== "https://github.com/" + target.repository + "/pull/" + number) return null;
    // Reading needs what publishing needed, and an explicit refusal to fetch is honoured.
    const fetch = evaluate(target.grant.policy, { action: "git.fetch", resource: this.resource(target, "git.fetch", target.base) });
    if (!this.allowed(target, "git.push", plan.branch) || !this.allowed(target, "pr.create", target.base) ||
        fetch.reason.startsWith("denied_by_")) return null;
    // The base is the one the commit was published to, not whatever the grant names now.
    const identity = remoteIdentity(plan.repository, target);
    const { plans } = await this.plans.snapshot();
    if (!Object.values(plans).some(entry => entry.id.startsWith(run.id + "-push") && entry.repository === identity &&
        entry.targetRef === branchRef(plan.branch) && entry.expectedSha === candidate)) return null;
    if (await this.openWork(run, candidate)) return null;
    const pr = await this.api(tree.cwd, pull, "repos/" + target.repository + "/pulls/" + number);
    if (!pr.merged_at || !pr.merge_commit_sha || pr.head.ref !== plan.branch || pr.head.repo?.full_name.toLowerCase() !== target.origin ||
        pr.base.repo.full_name.toLowerCase() !== target.repository || pr.base.ref !== target.base) return null;
    if (pr.head.sha !== candidate) {
      const { status } = await this.api(tree.cwd, comparison, "repos/" + target.repository + "/compare/" + candidate + "..." + pr.head.sha);
      if (status !== "ahead") return null;
    }
    // Looked at again after the remote reads: the checkout may have changed while they ran.
    if (await this.openWork(run, candidate)) return null;
    return { prUrl, publishedSha: candidate, mergedHeadSha: pr.head.sha, mergeSha: pr.merge_commit_sha, relation: pr.head.sha === candidate ? "same" : "contained" };
  }

  private async destination(tree: Checkout, settings: GitSettings): Promise<Destination | null> {
    if (settings.remoteAuthorization !== "per_project") return null;
    const grant = await this.readGrant(tree.commonDir);
    if (!grant || !samePath(grant.commonDir, tree.commonDir) || !branchName.safeParse(grant.base).success ||
        !validateLayers(grant.policy).ok) return null;
    await this.git(tree.cwd, "check-ref-format", branchRef(grant.base));
    const readRemote = async (name: string) => {
      const raw = (await this.git(tree.cwd, "remote", "get-url", "--all", name)).trim();
      const push = (await this.git(tree.cwd, "remote", "get-url", "--push", "--all", name)).trim();
      if (raw !== push || /[\r\n]/.test(raw)) return block("remote_changed");
      // Verify the exact transport that an explicit URL argument would use.
      const effective = (await this.git(tree.cwd, "ls-remote", "--get-url", raw)).trim();
      if (effective !== raw) return block("remote_changed");
      const rewrites = await this.git(tree.cwd, "config", "--get-regexp", "^url\\..*\\.(pushinsteadof|insteadof)$")
        .catch(error => { if (errorCode(error, 1)) return ""; throw error; });
      if (rewrites) return block("remote_rewrite_unverified");
      return raw;
    };
    const url = await readRemote("origin");
    const origin = githubRemote(url);
    if (!origin && settings.git.workflow === "direct" && grant.localDirect && isAbsolute(url) && samePath(url, grant.origin) &&
        samePath(await realpath(url), url) && (await this.git(url, "rev-parse", "--is-bare-repository")).trim() === "true") {
      return { url, origin: "local", repository: "local", base: grant.base, integration: integrationBaseRef("origin/" + grant.base, urlDigest(url)), local: true, grant };
    }
    if (!origin || origin !== grant.origin.toLowerCase()) return block("remote_changed");
    if (settings.git.workflow !== "fork") {
      return { url, origin, repository: origin, base: grant.base, integration: integrationBaseRef("origin/" + grant.base, urlDigest(url)), local: false, grant };
    }
    const upstreamUrl = await readRemote("upstream");
    const upstream = githubRemote(upstreamUrl);
    if (!upstream || upstream !== grant.upstream?.toLowerCase() || upstream === origin) return block("fork_unverified");
    return { url, origin, repository: upstream, base: grant.base, integration: integrationBaseRef("upstream/" + grant.base, urlDigest(upstreamUrl)), local: false, grant };
  }

  private resource(destination: Destination, action: ActionId, branch: string) {
    const target = destination.local ? destination.grant.origin : action === "git.push" ? destination.origin : destination.repository;
    return target + ":" + branchRef(branch);
  }

  private allowed(destination: Destination, action: ActionId, branch: string) {
    return evaluate(destination.grant.policy, { action, resource: this.resource(destination, action, branch) }).effect === "allow";
  }

  private async remoteSha(cwd: string, url: string, ref: string) {
    const lines = (await this.git(cwd, "ls-remote", "--refs", "--", url, ref)).trim();
    if (!lines) return null;
    const [object, name] = lines.split("\t");
    if (name !== ref) return block("remote_ref_unverified");
    return sha.parse(object);
  }

  private async revalidate(run: RunRecord, plan: RunGitPlan, candidate: string, settings: GitSettings, expected: Destination) {
    const tree = await this.managed(plan);
    if (tree.head !== candidate || tree.operation || tree.tracked.length || tree.untracked.length) return block("worktree_changed");
    const now = this.readSettings ? await this.readSettings(run) : settings;
    if (!now || now.git.workflow !== settings.git.workflow || now.mode !== settings.mode ||
        now.remoteAuthorization !== settings.remoteAuthorization) return block("delivery_settings_changed");
    const fresh = await this.destination(tree, now);
    if (!fresh || JSON.stringify(fresh) !== JSON.stringify(expected)) return block("remote_changed");
    return tree;
  }

  /**
   * Git has no non-force compare-and-swap for `push` (`--force-with-lease` is a force option and this project forbids those),
   * so the push itself cannot be conditioned on the remote SHA that was validated. This narrows the window instead: the
   * remote ref is read again right before the push (and before the intent is recorded) and must still equal the validated
   * previous SHA, or still be absent when absence was validated, and after the push it must equal the candidate with the
   * validated previous SHA as an ancestor. It cannot eliminate the window: another actor can still move the ref between
   * the last read and the push. The branch protection of the receiving side is the real backstop for that.
   */
  private async push(run: RunRecord, plan: RunGitPlan, candidate: string, settings: GitSettings, target: Destination, branch: string, before: string | null, id = run.id + "-push") {
    const cwd = plan.cwd!;
    const ref = branchRef(branch);
    const absent = opaque("absent " + ref, candidate);
    const observe = async () => (await this.remoteSha(cwd, target.url, ref)) ?? absent;
    const previous = before ?? absent;
    // A remote that already holds the candidate is a push applied earlier: the intent below reconciles it.
    const now = await observe();
    if (now !== previous && now !== candidate) block("remote_ref_changed");
    const intent = await this.effect(id, {
      repository: remoteIdentity(plan.repository, target), targetRef: ref, previousSha: previous, expectedSha: candidate,
    }, observe, async pending => {
      await this.revalidate(run, plan, candidate, settings, target);
      if (!this.allowed(target, "git.push", branch)) block("remote_changed");
      if (await observe() !== pending.previousSha) block("remote_ref_changed");
      await this.git(cwd, "push", "--porcelain", "--no-follow-tags", "--recurse-submodules=no", "--", target.url, candidate + ":" + ref);
    });
    if (intent.expectedSha !== candidate || await observe() !== candidate) block("remote_ref_changed");
    if (intent.previousSha !== absent && !await this.ancestor(cwd, intent.previousSha, candidate)) block("remote_ref_changed");
  }

  private async exactPull(cwd: string, target: Destination, branch: string, candidate: string, observedUrl?: string) {
    const head = target.origin.split("/")[0] + ":" + branch;
    const params = new URLSearchParams({ state: "all", head, base: target.base, per_page: "100" });
    const pages = await this.api(cwd, z.array(z.array(pull)), "repos/" + target.repository + "/pulls?" + params, "--paginate", "--slurp");
    const entries = pages.flat().filter(pr => pr.head.repo?.full_name.toLowerCase() === target.origin && pr.head.ref === branch &&
      pr.base.repo.full_name.toLowerCase() === target.repository && pr.base.ref === target.base);
    if (entries.length > 1 || entries.some(pr => pr.head.sha !== candidate && pr.html_url.toLowerCase() !== observedUrl?.toLowerCase())) {
      return block("pull_request_changed");
    }
    return entries[0] ?? null;
  }

  private async prEvidence(cwd: string, target: Destination, candidate: string) {
    const baseRef = branchRef(target.base);
    const root = "repos/" + target.repository;
    const [rules, classic, pages] = await Promise.all([
      this.api(cwd, z.array(z.unknown()), root + "/rules/branches/" + encodeURIComponent(target.base)),
      this.api(cwd, protection, root + "/branches/" + encodeURIComponent(target.base) + "/protection"),
      this.api(cwd, z.array(checkPage), root + "/commits/" + candidate + "/check-runs?filter=latest&per_page=100", "--paginate", "--slurp"),
    ]);
    const checks = classic.required_status_checks;
    const required = checks?.checks.map(check => ({ name: check.context, appId: check.app_id ?? 0 })) ?? [];
    const complete = !!checks && rules.length === 0 && pages.length > 0 &&
      pages.every(page => page.total_count === pages[0].total_count) &&
      pages.flatMap(page => page.check_runs).length === pages[0].total_count &&
      JSON.stringify([...checks.contexts].sort()) === JSON.stringify(required.map(check => check.name).sort());
    const runs = pages.flatMap(page => page.check_runs).map(check => ({
      headSha: check.head_sha, name: check.name, appId: check.app?.id ?? 0,
      status: check.status === "completed" ? "completed" as const : check.status === "queued" ? "queued" as const : "in_progress" as const,
      conclusion: check.conclusion,
    }));
    const scope = { repository: target.repository, baseRef, headSha: candidate, required };
    return {
      reviewRequired: classic.required_pull_request_reviews !== undefined,
      reviewCount: classic.required_pull_request_reviews?.required_approving_review_count,
      revision: digest(JSON.stringify([target.grant, classic, rules])),
      result: inspectGitHubEvidence(scope, { ...scope, complete, runs, protections: {
        strict: checks?.strict === true, enforceAdmins: classic.enforce_admins.enabled,
        linearHistory: classic.required_linear_history.enabled, bypassAllowed: !classic.enforce_admins.enabled,
      } }),
    };
  }

  /** Reads the native reviews of the pull request and evaluates them for the exact candidate. Any failure throws. */
  private async githubReviews(cwd: string, target: Destination, current: Pull, candidate: string, requiredCount: number) {
    const root = "repos/" + target.repository;
    const authorId = current.user?.id;
    if (!authorId) throw new Error("pull request author unverified");
    const [pages, actor] = await Promise.all([
      this.api(cwd, githubReviewPages,
        root + "/pulls/" + current.number + "/reviews?per_page=" + githubReviewPageSize, "--paginate", "--slurp"),
      this.api(cwd, githubUser, "user"),
    ]);
    const reviews = pages.flat();
    if (pages.slice(0, -1).some(page => page.length !== githubReviewPageSize) ||
        pages.length > 1 && pages.at(-1)?.length === 0 ||
        new Set(reviews.map(review => review.id)).size !== reviews.length) throw new Error("reviews incomplete");
    // Only an account that could count is asked for its permission: the latest decisive review is an approval and the
    // account is a person-type account that is neither the author nor the one this plugin acts as.
    const latest = new Map<number, (typeof reviews)[number]>();
    for (const review of reviews) {
      if (!review.user || !["APPROVED", "CHANGES_REQUESTED", "DISMISSED"].includes(review.state)) continue;
      const known = latest.get(review.user.id);
      if (!known || review.id > known.id) latest.set(review.user.id, review);
    }
    const reviewers = new Map([...latest.values()].flatMap(({ user, state }) =>
      user && state === "APPROVED" && user.type === "User" && !/[bot]$/i.test(user.login) && user.id !== authorId && user.id !== actor.id
        ? [[user.id, user.login] as const] : []));
    const permissions = await Promise.all([...reviewers].map(async ([id, login]) => {
      const permission = await this.api(cwd, githubCollaboratorPermission, root + "/collaborators/" + encodeURIComponent(login) + "/permission");
      if (permission.user.id !== id) throw new Error("reviewer permission unverified");
      return permission;
    }));
    return inspectGitHubReviews({ reviews, permissions }, { candidate, authorId, actorId: actor.id, requiredCount });
  }

  private async mergeQueueEnabled(cwd: string, repository: string, number: number) {
    const [owner, name] = repository.split("/");
    const query = "query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){isMergeQueueEnabled}}}";
    const result = await this.api(cwd, queueStatus, "graphql", "-f", "query=" + query,
      "-f", "owner=" + owner, "-f", "name=" + name, "-F", "number=" + number);
    return result.data.repository.pullRequest.isMergeQueueEnabled;
  }

  private decision(
    run: RunRecord, target: Destination, candidate: string, settings: GitSettings, files: string[],
    evidence: { ready: boolean; checked: boolean; human: boolean; revision: string; approvalExpiresAt?: number; githubApproved?: boolean }, action: "pr.merge" | "git.push",
  ) {
    const now = this.clock();
    const destination = this.resource(target, action, target.base);
    const scope = { projectId: run.gitPlan!.repository, taskId: run.id, destination, candidateSha: candidate,
      policyRevision: evidence.revision };
    const risk: DeliveryDecisionInput["risk"] = classifyChange(files, settings.mode);
    const experience = touchesExperience(files, settings.mode);
    const deferred = target.grant.deferred;
    const bound = deferred?.taskId === run.id && deferred.sha === candidate && deferred.destination === destination && deferred.expiresAt > now
      ? { scope, state: "active" as const, expiresAt: deferred.expiresAt } : null;
    return evaluateDeliveryDecision({
      mode: settings.mode, scope, risk, ownerReviewRequested: target.grant.requireOwnerReview === true,
      restrictions: { integrationDenied: false, humanApprovalRequired: evidence.human, independentReviewRequired: !!bound },
      evidence: { scope, protections: evidence.checked ? "verified" : "unknown",
        checks: evidence.checked ? "passed" : "unknown", acceptance: evidence.checked ? "met" : "unknown",
        integration: evidence.ready ? "ready" : "unknown", independentReview: bound ? reviewEvidence(run.reviews, candidate) : "unknown",
        validationEnvironment: experience ? bound ? "ready" : "unknown" : "not_required" },
      authorization: this.allowed(target, action, target.base) ? {
        scope, kind: evidence.approvalExpiresAt === undefined && !evidence.githubApproved ? "automatic" : "human",
        expiresAt: Math.min(now + 30_000, evidence.approvalExpiresAt ?? Infinity),
      } : null,
      deferredReview: bound,
    }, this.clock);
  }

  /**
   * An Autopilot iteration moves the branch to a new candidate commit on the moved base. The branch is unpublished and the
   * checkout is clean, so only the local ref and files change. The plan is recorded before it is applied.
   */
  private rebaseEffect(plan: RunGitPlan, tree: Checkout, id: string, previousSha: string, expectedSha: string) {
    return this.effect(id, { repository: tree.repository, targetRef: tree.ref, previousSha, expectedSha },
      () => this.revision(tree.cwd, tree.ref), async operation => {
        const fresh = await this.managed(plan);
        if (fresh.operation || fresh.head !== operation.previousSha || fresh.tracked.length || fresh.untracked.length) block("operation_target_changed");
        // --keep refuses to overwrite any local change that appeared after the check (it never discards work).
        await this.git(tree.cwd, "reset", "--keep", operation.expectedSha);
      });
  }

  /** The remote base moved ahead of a candidate that was never published: it can be rebuilt on top of the new base. */
  private async baseAdvanced(cwd: string, url: string, ref: string, since: string, candidate: string, remoteBase: string) {
    if (!await this.git(cwd, "cat-file", "-e", remoteBase + "^{commit}").then(() => true, () => false)) {
      await this.git(cwd, "fetch", "--no-tags", "--no-recurse-submodules", "--no-write-fetch-head", "--", url, ref);
    }
    return !await this.ancestor(cwd, remoteBase, candidate) && await this.ancestor(cwd, since, remoteBase);
  }

  /**
   * Autopilot only. Produces ONE new candidate: a single commit with the same net change on top of the new base, computed
   * with merge-tree so the checkout stays untouched until it moves. Nothing is forced and no published ref is rewritten
   * (nothing was published). A conflict stops for review with the checkout as it was; a restart never repeats the rebase.
   */
  private async rebase(run: RunRecord, plan: RunGitPlan, tree: Checkout, candidate: string, since: string, remoteBase: string, remoteUrl: string): Promise<RunDelivery> {
    const stop = (reason: string): RunDelivery => ({ state: "review", sha: candidate, reason });
    // `merge-tree --write-tree --merge-base` needs Git 2.40: a hard stop with no polling, other modes never get here.
    const [major, minor] = await this.installedGit(tree.cwd);
    if (major < 2 || major === 2 && minor < 40) return block("git_too_old");
    const dispatched = await this.plans.update(state => ({
      result: ["-push", "-pr", "-merge"].some(suffix => Object.hasOwn(state.plans, run.id + suffix)),
    }));
    if (dispatched) return block("remote_base_changed");
    // The candidate must be unpublished in every mode: a branch that exists on the remote is never rewritten.
    if (await this.remoteSha(tree.cwd, remoteUrl, branchRef(plan.branch))) return block("remote_ref_changed");
    const iteration = run.delivery?.iteration ?? 0;
    if (iteration >= MAX_AUTOPILOT_ITERATIONS) return stop("autopilot_exhausted");
    const id = run.id + "-rebase-" + (iteration + 1);
    const saved = await this.plans.update(state => ({ result: state.plans[id] }));
    if (saved && saved.previousSha !== candidate) return block("operation_target_changed");
    // A recorded plan built on a base that has moved again is not applied: a person decides.
    if (saved && (await this.git(tree.cwd, "rev-parse", "--verify", "--end-of-options", saved.expectedSha + "^").catch(() => "")).trim() !== remoteBase) {
      return stop("autopilot_stale_plan");
    }
    let expected = saved?.expectedSha;
    if (!expected) {
      const contents = await this.git(tree.cwd, "merge-tree", "--write-tree", "--merge-base=" + since, remoteBase, candidate)
        .catch(error => {
          if (errorCode(error, 1)) return null;
          throw error;
        });
      if (contents === null) return stop("autopilot_conflict");
      const merged = sha.parse(contents.trim());
      // The net change is already in the new base: nothing is left to deliver.
      if (merged === sha.parse((await this.git(tree.cwd, "rev-parse", remoteBase + "^{tree}")).trim())) return { state: "no_changes", sha: candidate };
      const { type, subject } = gitLabel(run.title, run.capability);
      expected = sha.parse((await this.git(tree.cwd, "commit-tree", merged, "-p", remoteBase, "-m", type + ": " + subject)).trim());
    }
    await this.rebaseEffect(plan, tree, id, candidate, expected);
    if (await this.revision(tree.cwd, tree.ref) !== expected) return block("worktree_changed");
    // A new candidate has no approval, authorization or evidence yet: the next cycle runs the whole pipeline for it.
    return { state: "pending", sha: expected, iteration: iteration + 1 };
  }

  async deliver(run: RunRecord, settings: GitSettings, tasks?: TaskEvidence[]): Promise<RunDelivery> {
    const result = await this.attempt(run, run.local ? { ...settings, git: { workflow: "local_only" } } : settings, tasks);
    const { iteration, fix } = run.delivery ?? {};
    return { ...result, ...(iteration !== undefined && result.iteration === undefined ? { iteration } : {}),
      ...(fix && !result.fix ? { fix } : {}) };
  }

  private async attempt(run: RunRecord, settings: GitSettings, tasks?: TaskEvidence[]): Promise<RunDelivery> {
    if (run.delivery?.state === "blocked" && run.delivery.reason === "rejected_by_owner") return run.delivery;
    const plan = run.gitPlan!;
    let candidate = run.delivery?.sha;
    let prUrl = run.delivery?.prUrl;
    const autopilot = settings.mode === "autopilot";
    try {
      const cwd = plan.cwd!;
      candidate ??= await this.commit(run, plan);
      const tree = await this.managed(plan);
      if (autopilot && tree.head !== candidate && !tree.operation && !tree.tracked.length && !tree.untracked.length) {
        // The rebase was applied but its result was not saved: continue from the recorded plan instead of repeating it.
        const iteration = (run.delivery?.iteration ?? 0) + 1;
        const id = run.id + "-rebase-" + iteration;
        const saved = await this.plans.update(state => ({ result: state.plans[id] }));
        if (saved?.previousSha === candidate && saved.expectedSha === tree.head) {
          await this.rebaseEffect(plan, tree, id, saved.previousSha, saved.expectedSha);
          return { state: "pending", sha: saved.expectedSha, iteration };
        }
      }
      if (tree.head !== candidate || tree.operation || tree.tracked.length || tree.untracked.length) return block("worktree_changed");
      if (candidate === plan.baseSha) return { state: "no_changes", sha: candidate };
      if (run.local?.policyId) {
        if ((await this.git(cwd, "show", "-s", "--format=%P", candidate)).trim() !== plan.baseSha) block("local_scope_violation");
        await this.checkPolicyTree(run, cwd, plan.baseSha, candidate);
      }
      // The base this candidate sits on: the recorded one, the one fixed for a fix of failed checks (the candidate may hold
      // several commits), or for an Autopilot iteration the parent of its single commit.
      let since = plan.baseSha;
      const fix = autopilot ? run.delivery?.fix : undefined;
      if (fix) {
        since = fix.since;
        if (!await this.ancestor(cwd, plan.baseSha, since) || !await this.ancestor(cwd, since, candidate)) return block("base_diverged");
      } else if (run.delivery?.iteration) {
        since = sha.parse((await this.git(cwd, "rev-parse", "--verify", "--end-of-options", candidate + "^")).trim());
        if (!await this.ancestor(cwd, plan.baseSha, since)) return block("base_diverged");
      }
      if (run.parentRunId || settings.git.workflow === "local_only") {
        if (prUrl) return { state: "review", sha: candidate, prUrl, reason: "delivery_settings_changed" };
        return { state: "local", sha: candidate };
      }
      const target = await this.destination(tree, settings);
      if (!target) return prUrl ? { state: "review", sha: candidate, prUrl, reason: "remote_access_denied", approval: run.delivery?.approval }
        : { state: "remote_denied", sha: candidate };
      // A base taken from the integration branch is delivered into that branch, not into whatever the grant names later.
      if (anchorRef(plan.baseRef) !== plan.baseRef && plan.baseRef !== target.integration) return block("integration_target_changed");
      const direct = settings.git.workflow === "direct";
      if (prUrl && (direct || !prUrl.startsWith("https://github.com/" + target.repository + "/pull/"))) {
        return { state: "review", sha: candidate, prUrl, reason: "delivery_settings_changed" };
      }
      const pushBranch = direct ? target.base : plan.branch;
      if (!this.allowed(target, "git.push", pushBranch) || !direct && !this.allowed(target, "pr.create", target.base)) {
        return prUrl ? { state: "review", sha: candidate, prUrl, reason: "remote_access_denied", approval: run.delivery?.approval }
          : { state: "remote_denied", sha: candidate };
      }
      const files = await this.scan(cwd, [since, candidate], true);
      // Inspect each published commit, including content added and subsequently removed inside the run.
      const commits = (await this.git(cwd, "rev-list", "--max-count=201", since + ".." + candidate)).trim().split("\n");
      if (commits.length > 200) return block("unverified_content");
      for (const object of commits) {
        const line = (await this.git(cwd, "show", "-s", "--format=%P%n%B", sha.parse(object))).trim();
        const [parentLine, ...message] = line.split("\n");
        const parents = parentLine.split(" ");
        if (!parents.every(isFullGitObjectId) || privateText.test(message.join("\n")) || secretText(message.join("\n"))) return block("unverified_content");
        await this.scan(cwd, [parents[0], object], true);
      }
      const baseRef = branchRef(target.base);
      const origin = target.local ? null : await this.api(cwd, githubRepo, "repos/" + target.origin);
      if (origin && (origin.full_name.toLowerCase() !== target.origin || origin.permissions?.push !== true)) return block("remote_permissions_unverified");
      if (origin && settings.git.workflow === "fork" &&
          (!origin.fork || origin.parent?.full_name.toLowerCase() !== target.repository)) return block("fork_unverified");
      if (!direct && (plan.branch === origin?.default_branch || plan.branch === target.base)) return block("publication_branch_unverified");
      const baseUrl = target.repository === target.origin ? target.url : "https://github.com/" + target.repository + ".git";
      const remoteBase = await this.remoteSha(cwd, baseUrl, baseRef);
      if (direct && remoteBase === candidate) {
        const saved = await this.plans.update(state => ({ result: state.plans[run.id + "-push"] }));
        if (!saved || saved.expectedSha !== candidate) return block("remote_ref_changed");
        await this.push(run, plan, candidate, settings, target, target.base, saved.previousSha);
        return { state: "direct", sha: candidate };
      }
      if (direct) {
        if (!remoteBase || remoteBase !== since || !await this.ancestor(cwd, remoteBase, candidate)) {
          if (autopilot && remoteBase && remoteBase !== since && await this.baseAdvanced(cwd, baseUrl, baseRef, since, candidate, remoteBase)) {
            return await this.rebase(run, plan, tree, candidate, since, remoteBase, baseUrl);
          }
          return block("remote_base_changed");
        }
        const evidence = target.local
          ? { result: { status: "checks_verified" }, reviewRequired: false, revision: digest(JSON.stringify(target.grant)) }
          : await this.prEvidence(cwd, target, candidate);
        if (target.local) await this.git(cwd, "fsck", "--connectivity-only", "--no-dangling", candidate);
        const decision = this.decision(run, target, candidate, settings, files, {
          ready: true, checked: evidence.result.status === "checks_verified", human: evidence.reviewRequired, revision: evidence.revision,
        }, "git.push");
        if (decision.status !== "allowed") return { state: "review", sha: candidate, reason: decision.reasons[0] };
        await this.push(run, plan, candidate, settings, target, target.base, remoteBase);
        return { state: "direct", sha: candidate };
      }

      let pr = await this.exactPull(cwd, target, plan.branch, candidate, prUrl);
      if (prUrl && (!pr || pr.html_url.toLowerCase() !== prUrl.toLowerCase())) return block("pull_request_changed");
      const previous = await this.remoteSha(cwd, target.url, branchRef(plan.branch));
      if (pr && fix?.previousSha && candidate !== fix.previousSha && (pr.head.sha !== candidate || previous !== candidate)) {
        // A fix commit on top of the published candidate: the pull request must still be open and point to the previous
        // candidate (or already to this one), and the remote branch must be an ancestor. The push is a plain fast-forward and
        // an approval of the previous SHA is discarded. Once the pull request and the remote hold the candidate this is skipped.
        if (pr.state !== "open" || pr.merged_at) return block("pull_request_changed");
        if (pr.head.sha !== candidate && pr.head.sha !== fix.previousSha) return block("pull_request_changed");
        if (!await this.ancestor(cwd, fix.previousSha, candidate)) return block("base_diverged");
        if (!previous || (previous !== fix.previousSha && previous !== candidate)) return block("remote_ref_changed");
        // Also when the remote already holds the candidate: the push intent reconciles an earlier, unconfirmed push.
        await this.push(run, plan, candidate, settings, target, plan.branch, fix.previousSha, run.id + "-push-" + candidate);
        const stored = run.delivery?.approval;
        if (stored) {
          await this.approvals?.reconcile({ id: stored.id, scope: this.approvalScope(run, prUrl!), candidateSha: candidate, policyRevision: stored.policyRevision });
          run = { ...run, delivery: { ...run.delivery!, approval: undefined } };
        }
        pr = await this.exactPull(cwd, target, plan.branch, candidate, prUrl);
        if (!pr) return block("pull_request_changed");
        // GitHub can show the old head for a moment after the push: look again instead of stopping.
        if (pr.head.sha !== candidate) return { state: "review", sha: candidate, prUrl, reason: "awaiting_pull_request_head", nextAt: this.clock() + 60_000, fix };
      }
      if (!pr) {
        if (!remoteBase || remoteBase !== since) {
          if (autopilot && remoteBase && !previous && await this.baseAdvanced(cwd, baseUrl, baseRef, since, candidate, remoteBase)) {
            return await this.rebase(run, plan, tree, candidate, since, remoteBase, baseUrl);
          }
          return block("remote_base_changed");
        }
        if (previous && previous !== candidate) return block("remote_ref_changed");
        await this.push(run, plan, candidate, settings, target, plan.branch, null);
        const ref = "refs/zelqio/pr/" + run.id;
        const before = opaque(ref + ":missing", candidate);
        await this.effect(run.id + "-pr", { repository: remoteIdentity(tree.repository, target), targetRef: ref, previousSha: before, expectedSha: candidate },
          async () => await this.exactPull(cwd, target, plan.branch, candidate!) ? candidate! : before,
          async () => {
            await this.revalidate(run, plan, candidate!, settings, target);
            if (!this.allowed(target, "pr.create", target.base) ||
                await this.remoteSha(cwd, target.url, branchRef(plan.branch)) !== candidate) block("remote_changed");
            const label = pullRequestTitle(run.title, run.capability);
            await this.api(cwd, pull, "repos/" + target.repository + "/pulls", "--method", "POST",
              "-f", "head=" + target.origin.split("/")[0] + ":" + plan.branch,
              "-f", "head_repo=" + target.origin.split("/")[1], "-f", "base=" + target.base,
              "-f", "title=" + label, "-f", "body=" + pullRequestBody({ files, candidate: candidate!, reviews: run.reviews, tasks: tasks ?? [] }));
          });
        pr = await this.exactPull(cwd, target, plan.branch, candidate);
      }
      if (!pr) return block("pull_request_unverified");
      prUrl = "https://github.com/" + target.repository + "/pull/" + pr.number;
      if (pr.html_url.toLowerCase() !== prUrl.toLowerCase()) return block("pull_request_unverified");
      return await this.finishPull(run, plan, settings, target, pr, files, candidate, prUrl, remoteBase, since);
    } catch (error) {
      const reason = error instanceof DeliveryBlocked ? error.message
        : error instanceof GitCommandError && /permission denied|authentication required|HTTP (?:401|403)/i.test(error.message)
          ? "remote_access_denied" : "git_evidence_unavailable";
      const next = this.outcome(run, reason);
      return { state: "blocked", sha: candidate, prUrl, ...next,
        ...(next.nextAt !== undefined ? { approval: run.delivery?.approval } : {}),
        ...(reason === "local_scope_violation" ? { retained: true } : {}) };
    }
  }

  private async finishPull(
    run: RunRecord, plan: RunGitPlan, settings: GitSettings, target: Destination, pr: Pull, files: string[],
    candidate: string, prUrl: string, remoteBase: string | null, since: string,
  ): Promise<RunDelivery> {
    const cwd = plan.cwd!;
    const at = this.clock() + 60_000;
    const stored = run.delivery?.approval;
    const review = (reason: string): RunDelivery =>
      ({ state: "review", sha: candidate, prUrl, reason, nextAt: at, ...(stored ? { approval: stored } : {}) });
    const rejected = (approval: NonNullable<RunDelivery["approval"]>): RunDelivery =>
      ({ state: "blocked", sha: candidate, prUrl, reason: "rejected_by_owner", approval });
    const ref = "refs/zelqio/merge/" + run.id;
    const before = opaque(ref + ":open", candidate);
    const proposed = { repository: remoteIdentity(plan.repository, target), targetRef: ref, previousSha: before, expectedSha: candidate };
    const observe = async () => {
      const current = await this.exactPull(cwd, target, plan.branch, candidate);
      if (current?.number !== pr.number) return null;
      return current.merged_at && current.merge_commit_sha ? candidate : current.state === "open" ? before : null;
    };
    if (pr.head.sha !== candidate) {
      if (stored) {
        // The changed head alone is enough to close the binding.
        const entry = await this.approvals?.reconcile({ id: stored.id, scope: this.approvalScope(run, prUrl),
          candidateSha: pr.head.sha, policyRevision: stored.policyRevision });
        if (entry?.decision?.outcome === "rejected") return rejected(stored);
        return { ...review("approval_invalidated"), approval: undefined };
      }
      // Nobody approved this head and the branch of the pull request no longer matches the candidate: a person decides.
      return { state: "blocked", sha: candidate, prUrl, reason: "pull_request_changed" };
    }
    const pending = await this.plans.update(state => ({ result: state.plans[run.id + "-merge"] }));
    // Only a confirmed pre-dispatch abort can return to the full authorization and evidence checks.
    if (pending && !(await this.journal.read()).operations.some(entry => entry.intent.id === pending.id && entry.status === "aborted")) {
      const intent = await this.effect(run.id + "-merge", proposed, observe, async () => block("operation_uncertain"));
      return { state: "merged", sha: candidate, prUrl, reason: intent.deferred ? "review_deferred" : undefined };
    }
    if (pr.merged_at && pr.merge_commit_sha) return { state: "merged", sha: candidate, prUrl };
    if (pr.state !== "open") return { state: "blocked", sha: candidate, prUrl, reason: "pull_request_closed" };
    const owner = settings.mode === "review_first" || target.grant.requireOwnerReview === true;
    if (!this.allowed(target, "pr.merge", target.base)) {
      if (!this.approvals) return review("human_approval_required");
      if (!stored) return review("merge_not_authorized");
      const evidence = await this.prEvidence(cwd, target, candidate).catch(() => null);
      if (!evidence) return review("merge_not_authorized");
      const entry = await this.approvals.reconcile({ id: stored.id, scope: this.approvalScope(run, prUrl),
        candidateSha: pr.head.sha, policyRevision: evidence.revision });
      if (entry?.decision?.outcome === "rejected") return rejected(stored);
      return { ...review("merge_not_authorized"), approval: undefined };
    }
    if (pr.draft || pr.mergeable === false || !remoteBase || pr.base.sha !== remoteBase ||
        !await this.ancestor(cwd, remoteBase, candidate)) return review("integration_unverified");
    const [evidence, detailed, repository, queued] = await Promise.all([
      this.prEvidence(cwd, target, candidate),
      this.api(cwd, pull, "repos/" + target.repository + "/pulls/" + pr.number),
      this.api(cwd, githubRepo, "repos/" + target.repository),
      this.mergeQueueEnabled(cwd, target.repository, pr.number),
    ]).catch(() => [null, null, null, null] as const);
    if (!evidence || !detailed || detailed.number !== pr.number || !repository || queued === null) return review("protections_unverified");
    const github = evidence.reviewCount !== undefined
      ? await this.githubReviews(cwd, target, detailed, candidate, evidence.reviewCount).catch(() => null) : undefined;
    if (github === null) return review("protections_unverified");
    const githubWaiting = github && github.status !== "approved"
      ? github.status === "changes_requested" ? "github_changes_requested"
        : github.status === "stale" ? "github_approval_stale" : "awaiting_github_review"
      : undefined;
    // A verified GitHub approval stands in for the local click only in Review First and only with the explicit grant.
    const suffices = github?.status === "approved" && settings.mode === "review_first" &&
      target.grant.githubApprovalSuffices === true && target.grant.requireOwnerReview !== true;
    let approval: RunDelivery["approval"];
    // Reconcile any existing local binding, including a rejection, and request a new one when it can authorize delivery.
    const localGranted = target.grant.localApproval === true;
    if (this.approvals && owner && (stored || (localGranted && !suffices && !githubWaiting))) {
      const asked = await this.ownerApproval(run, prUrl, candidate, detailed.head.sha, evidence.revision);
      if (asked.state === "rejected") return rejected(asked.approval);
      if (localGranted && asked.state === "approved") approval = asked.approval;
      if (localGranted && !suffices && asked.state !== "approved") {
        return { ...review(githubWaiting ?? asked.reason), approval: asked.approval };
      }
    }
    if (githubWaiting) return review(githubWaiting);
    if (owner && !suffices && !approval) return review("human_approval_required");
    if (queued) return review("merge_queue_required");
    if (evidence.result.status === "checks_blocked") {
      const waiting = evidence.result.checks.some(check => check.status === "pending" || check.status === "missing") &&
        evidence.result.checks.every(check => ["missing", "pending", "passed"].includes(check.status));
      if (waiting) return { state: "checks", sha: candidate, prUrl, nextAt: at, approval };
      // Autopilot: only terminated checks (passed or failed) with at least one failure are a failure to fix. Only the name and
      // status of each required check are read: no log, annotation or output summary ever reaches the state.
      const done = evidence.result.checks.every(check => check.status === "passed" || check.status === "failed");
      if (settings.mode === "autopilot" && done && evidence.result.checks.length <= 50) {
        const checks = evidence.result.checks.map(check => ({ name: check.name, status: check.status as "passed" | "failed" }));
        // Names are data that a later prompt may quote: only plain, short names are kept, never a rewritten one.
        if (checks.every(check => /^[\w ./():,@+-]{1,100}$/.test(check.name) && check.name.trim() === check.name)) {
          return { ...review("checks_failed"), fix: { attempts: run.delivery?.fix?.attempts ?? 0, since: run.delivery?.fix?.since ?? since, checks } };
        }
      }
      return review("checks_unverified");
    }
    const mergeReady = (current: Pull) => current.number === pr.number && current.head.sha === candidate &&
      current.head.repo?.full_name.toLowerCase() === target.origin && current.head.ref === plan.branch &&
      current.base.repo.full_name.toLowerCase() === target.repository && current.base.ref === target.base &&
      current.base.sha === remoteBase && current.state === "open" && !current.draft &&
      current.mergeable === true && current.mergeable_state === "clean";
    if (detailed.mergeable === null && evidence.result.status === "checks_verified") return { state: "checks", sha: candidate, prUrl, nextAt: at, approval };
    const decision = this.decision(run, target, candidate, settings, files, {
      ready: mergeReady(detailed) && repository.allow_squash_merge === true && repository.permissions?.push === true,
      checked: evidence.result.status === "checks_verified", human: false, revision: evidence.revision,
      approvalExpiresAt: suffices ? undefined : approval?.expiresAt,
      githubApproved: suffices,
    }, "pr.merge");
    if (decision.status !== "allowed") return review(decision.reasons[0]);
    const merged = await this.effect(run.id + "-merge", { ...proposed, deferred: decision.review === "deferred" ? true : undefined }, observe, async () => {
      await this.revalidate(run, plan, candidate, settings, target);
      const [fresh, current, queue] = await Promise.all([
        this.prEvidence(cwd, target, candidate),
        this.api(cwd, pull, "repos/" + target.repository + "/pulls/" + pr.number),
        this.mergeQueueEnabled(cwd, target.repository, pr.number),
      ]).catch(() => block("protections_unverified"));
      if (fresh.revision !== evidence.revision || fresh.result.status !== "checks_verified" ||
          queue || fresh.reviewCount !== evidence.reviewCount || !mergeReady(current)) block("merge_evidence_changed");
      if (github && fresh.reviewCount !== undefined) {
        // A dismissal, a new change request or a lost permission between the first read and the merge removes the evidence.
        const again = await this.githubReviews(cwd, target, current, candidate, fresh.reviewCount)
          .catch(() => block("protections_unverified"));
        const kept = (before: readonly number[], after: readonly number[]) => before.every(id => after.includes(id));
        // Qualifying reviewers must still qualify; a reviewer who approved again on the same commit has a new review id.
        if (again.status !== "approved" || !kept(github.reviewerIds, again.reviewerIds)) {
          block("merge_evidence_changed");
        }
      }
      if (this.clock() >= decision.validUntil) block("merge_evidence_changed");
      await this.run("gh", ["pr", "merge", prUrl, "--repo", target.repository, "--squash", "--match-head-commit", candidate], cwd);
    }).catch(error => {
      if (error instanceof DeliveryBlocked && error.message === "protections_unverified") return null;
      throw error;
    });
    if (!merged) return review("protections_unverified");
    return { state: "merged", sha: candidate, prUrl, reason: decision.review === "deferred" ? "review_deferred" : undefined };
  }

  private approvalScope(run: RunRecord, prUrl: string) {
    return { project: run.gitPlan!.repository, task: run.id, action: "pr.merge", target: digest(prUrl) };
  }

  /** Records the local owner's decision for the approval this delivery is waiting on. False when it no longer matches. */
  async decideApproval(run: RunRecord, input: { outcome: "approved" | "rejected"; candidateSha: string; policyRevision: string; approvalId: string }): Promise<boolean> {
    const { delivery } = run;
    const stored = delivery?.approval;
    if (!this.approvals || !run.gitPlan || delivery?.state !== "review" || delivery.reason !== "human_approval_required" ||
        !stored || !delivery.prUrl || delivery.sha !== input.candidateSha ||
        stored.policyRevision !== input.policyRevision || stored.id !== input.approvalId) return false;
    const entry = await this.approvals.decide({
      id: stored.id, scope: this.approvalScope(run, delivery.prUrl), candidateSha: input.candidateSha, policyRevision: input.policyRevision,
      outcome: input.outcome, approverRef: "owner", observation: { candidateSha: input.candidateSha, policyRevision: input.policyRevision },
    });
    return !!entry && !entry.closure;
  }

  /** Owner approval for one merge, bound to the exact candidate SHA and policy revision. It is local and does not verify the decider. */
  private async ownerApproval(run: RunRecord, prUrl: string, candidate: string, observedSha: string, revision: string): Promise<
    { state: "approved"; approval: NonNullable<RunDelivery["approval"]> } |
    { state: "rejected"; approval: NonNullable<RunDelivery["approval"]> } |
    { state: "waiting" | "closed"; reason: string; approval?: NonNullable<RunDelivery["approval"]> }
  > {
    const approvals = this.approvals!;
    const scope = this.approvalScope(run, prUrl);
    const stored = run.delivery?.approval;
    if (stored) {
      const entry = await approvals.reconcile({ id: stored.id, scope, candidateSha: observedSha, policyRevision: revision });
      if (entry?.decision?.outcome === "rejected") return { state: "rejected", approval: stored };
      if (entry && !entry.closure) {
        return entry.decision?.outcome === "approved" ? { state: "approved", approval: stored }
          : { state: "waiting", reason: "human_approval_required", approval: stored };
      }
      // Invalidated or expired: the next cycle asks again for the current candidate.
      return { state: "closed", reason: entry?.closure?.reason === "expired" ? "approval_expired" : "approval_invalidated" };
    }
    if (observedSha !== candidate) return { state: "closed", reason: "approval_invalidated" };
    const now = this.clock();
    const approval = { id: randomUUID(), policyRevision: revision, expiresAt: now + 24 * 3_600_000 };
    const created = await approvals.create({ id: approval.id, scope, candidateSha: candidate, policyRevision: revision,
      requesterRef: "zelqio-flow", expiresAt: approval.expiresAt });
    return created.status === "blocked" ? { state: "closed", reason: "approval_unavailable" }
      : { state: "waiting", reason: "human_approval_required", approval };
  }

  /** The coordinator branch head produced by this task's integration, only once that operation is confirmed applied. */
  async integratedHead(childId: string): Promise<string | null> {
    const operation = (await this.journal.snapshot()).operations.find(entry => entry.intent.id === childId + "-integrate");
    return operation?.status === "applied" ? operation.intent.expectedSha : null;
  }

  async integrate(child: RunRecord, parent: RunRecord): Promise<RunDelivery> {
    if (child.local) return { state: "blocked", reason: "local_delivery_only", retained: true };
    const plan = child.gitPlan!;
    const candidate = child.delivery?.sha;
    try {
      if (!candidate || candidate === plan.baseSha) return child.delivery ?? { state: "no_changes" };
      const source = await this.managed(plan);
      const parentPlan = parent.gitPlan!;
      const target = await this.managed(parentPlan);
      if (!samePath(target.cwd, plan.source) || source.repository !== target.repository || source.head !== candidate) return block("integration_target_changed");
      if (target.operation || target.tracked.length || target.untracked.length) return block("integration_worktree_dirty");
      const id = child.id + "-integrate";
      const saved = await this.plans.update(state => ({ result: state.plans[id] }));
      let expected = saved?.expectedSha;
      if (!expected) {
        if (await this.ancestor(target.cwd, candidate, target.head)) return { state: "integrated", sha: candidate };
        if (!await this.ancestor(target.cwd, plan.baseSha, target.head)) return block("base_diverged");
        if (target.head === plan.baseSha) expected = candidate;
        else {
          const contents = await this.git(target.cwd, "merge-tree", "--write-tree", target.head, candidate)
            .catch(async error => {
              if (!errorCode(error, 1)) throw error;
              // merge-tree leaves the checkout alone. Verify both refs and the clean target before reporting the conflict.
              const [after, childHead] = await Promise.all([
                this.checkout(target.cwd),
                this.revision(source.cwd, source.ref),
              ]);
              if (after.repository !== target.repository || after.ref !== target.ref || after.head !== target.head ||
                  after.operation || after.tracked.length || after.untracked.length || childHead !== candidate) {
                return block("integration_target_changed");
              }
              return block("integration_conflict");
            });
          expected = sha.parse((await this.git(target.cwd, "commit-tree", sha.parse(contents.trim()), "-p", target.head,
            "-p", candidate, "-m", "chore: integrate delegated task")).trim());
        }
      }
      const intent = await this.effect(id, { repository: target.repository, targetRef: target.ref, previousSha: target.head, expectedSha: expected },
        () => this.revision(target.cwd, target.ref), async operation => {
          const fresh = await this.managed(parentPlan);
          if (fresh.head !== operation.previousSha || fresh.operation || fresh.tracked.length || fresh.untracked.length) block("integration_worktree_dirty");
          // Fast-forward to a precomputed merge commit so Git updates both the ref and checkout without a conflict state.
          await this.git(target.cwd, "merge", "--ff-only", "--no-edit", "--no-overwrite-ignore", operation.expectedSha);
        });
      if (!await this.ancestor(target.cwd, intent.expectedSha, await this.revision(target.cwd, target.ref))) return block("integration_target_changed");
      return { state: "integrated", sha: candidate };
    } catch (error) {
      return { state: "blocked", sha: candidate, reason: error instanceof DeliveryBlocked ? error.message : "integration_unverified" };
    }
  }

  /**
   * On Windows a removed checkout can leave its dependency install behind (long paths, locks). Once the retirement is
   * settled and the directory is no longer a checkout (no ".git" link), only its top-level node_modules is deleted:
   * a reproducible install the retirement check already accepted. Nothing else in the directory is touched.
   */
  private async dropDependencyResidue(cwd: string): Promise<void> {
    try {
      // A reused path may be a junction or symlink to another project: only real directories are ever walked.
      const root = await lstat(cwd);
      if (!root.isDirectory() || root.isSymbolicLink()) return;
      const entries = await readdir(cwd);
      if (entries.includes(".git") || !entries.includes("node_modules")) return;
      const modules = await lstat(join(cwd, "node_modules"));
      if (!modules.isDirectory() || modules.isSymbolicLink()) return;
      await rm(join(cwd, "node_modules"), { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch { /* the residue stays; it never blocks the retirement */ }
  }

  async retire(run: RunRecord, inactive: () => Promise<boolean>): Promise<boolean> {
    const plan = run.gitPlan;
    const deliveryState = run.delivery?.state;
    const pendingValidation = !!run.delivery?.prUrl && deliveryState !== "merged" ||
      deliveryState === "review" || deliveryState === "checks" ||
      run.delivery?.reason === "review_deferred" ||
      !!run.parentRunId && deliveryState === "local";
    if (!plan?.cwd || !plan.workspaceId || pendingValidation) return false;
    const registration = () => this.registeredWorktree(plan.source, plan.cwd!);
    const ref = "refs/zelqio/retire/" + run.id;
    const check = async () => {
      const tree = await this.managed(plan);
      // A top-level node_modules is a reproducible dependency install; any other ignored entry keeps the worktree.
      const ignored = nul(await this.git(tree.cwd, "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory"))
        .filter(entry => !entry.startsWith("node_modules/"));
      const scope = { repository: plan.repository, workspace: plan.workspaceId!, worktree: plan.cwd! };
      const result = inspectWorktreeRetirement(scope, {
        ...scope, kind: "managed", ownership: "verified", changes: tree.tracked.length ? "present" : "clear",
        untracked: tree.untracked.length ? "present" : "clear", ignored: ignored.length ? "present" : "clear",
        operations: tree.operation ? "present" : "clear", activeReferences: await inactive() ? "clear" : "present",
        pendingValidations: pendingValidation ? "present" : "clear",
        commitsPreserved: await this.revision(tree.cwd, tree.ref) === tree.head &&
          (!run.delivery?.sha || run.delivery.sha === tree.head) ? "verified" : "unknown",
        nonForceRemoval: "verified",
      });
      return result.status === "retirement_candidate" ? tree : null;
    };
    try {
      const id = run.id + "-retire";
      const saved = await this.plans.update(state => ({ result: state.plans[id] }));
      const tree = await registration() ? await check() : null;
      if (!saved && !tree) return false;
      const candidate = saved?.expectedSha ?? tree!.head;
      const before = opaque(ref, candidate);
      await this.effect(id, { repository: plan.repository, targetRef: ref, previousSha: before, expectedSha: candidate },
        async () => {
          if (await registration()) return before;
          // Once Git has removed the registration, what a failed cleanup leaves in the directory (on Windows a lock can
          // stop it) is residue, not a checkout: it has no ".git" link. A directory that is still a checkout keeps it.
          const live = await lstat(plan.cwd!).then(async () => (await readdir(plan.cwd!)).includes(".git"), error => {
            if (errorCode(error, "ENOENT")) return false;
            throw error;
          });
          if (live) return null;
          return await this.revision(plan.source, branchRef(plan.branch)) === candidate ? candidate : null;
        },
        async () => {
          if (!await check()) block("retirement_unverified");
          await this.git(plan.source, "worktree", "remove", "--", plan.cwd!);
        });
      await this.dropDependencyResidue(plan.cwd!);
      return true;
    } catch {
      return false;
    }
  }
}
