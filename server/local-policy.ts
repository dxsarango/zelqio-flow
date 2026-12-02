import { normalizeProjectKey } from "../shared/scoped-settings";
import type { LocalExecutionPolicy, LocalExecutionScope, ZelqioSettings } from "../shared/settings";

/** Glob patterns describing paths a local execution policy never permits a write task to change. */
export const PROTECTED_LOCAL_PATH_PATTERNS = [
  "**/.git*",
  "**/.git*/**",
  "**/.github/**",
  "**/node_modules/**",
  "**/.env*",
  "**/package.json",
  "**/package-lock.json",
  "**/tsconfig*",
  "**/vitest.config*",
  "**/eslint.config*",
  "**/.eslintrc*",
  "tools/**",
  "poc/**",
  "planning/**",
  "docs/SECURITY.md",
  "docs/GIT-POLICY.md",
  "paseo-plugin.json",
  "index.server.ts",
  "index.client.tsx",
  "shared/settings.ts",
  "shared/scoped-settings.ts",
  "shared/policy.ts",
  "shared/runs.ts",
  "shared/roles.ts",
  "server/router.ts",
  "server/model-facts.ts",
  "server/selection-authority.ts",
  "server/funding-verification.ts",
  "server/fallback.ts",
  "server/run-manager.ts",
  "server/store.ts",
  "server/retention.ts",
  "server/export-retention.ts",
  "server/attempt-journal.ts",
  "server/coordination-journal.ts",
  "server/watchdog.ts",
  "server/power-*",
  "server/git-*.ts",
  "server/github-*.ts",
  "server/approval-*.ts",
  "server/local-*.ts",
  "server/policy.ts",
  "server/delivery-decision.ts",
  "server/quota-signal.ts",
  "server/paseo-agent-port.ts",
  "server/automatic-routing.ts",
  "server/delegation-tools.ts",
  "shared/delegation*",
  "client/**",
] as const;

const protectedPatterns = PROTECTED_LOCAL_PATH_PATTERNS.map(pattern => {
  let expression = "";
  for (let index = 0; index < pattern.length; index++) {
    const character = pattern[index]!;
    if (character === "*" && pattern[index + 1] === "*") {
      index++;
      if (pattern[index + 1] === "/") {
        expression += "(?:.*/)?";
        index++;
      } else expression += ".*";
    } else if (character === "*") expression += "[^/]*";
    else expression += /[|\\{}()[\]^$+?.]/.test(character) ? `\\${character}` : character;
  }
  return new RegExp(`^${expression}$`, "i");
});

/** Checks a repository-relative path against the exported policy patterns, without depending on host path rules. */
export function isProtectedPath(path: string): boolean {
  const normalized = path.replace(/\\/g, "/").replace(/\/{2,}/g, "/").replace(/^(?:\.\/)+/, "").replace(/^\/+/, "");
  return protectedPatterns.some(pattern => pattern.test(normalized));
}

export interface LocalPolicyRequest {
  cwd: string;
  target: { provider: string; model: string };
  role: string;
  capability: LocalExecutionScope["capabilities"][number];
  operations: "read_only" | "write_worktree";
  budgetMs: number;
  files?: string[];
}

const isUnderProject = (cwd: string, root: string): boolean => {
  const directory = normalizeProjectKey(cwd);
  const project = normalizeProjectKey(root);
  return directory === project || directory.startsWith(project.endsWith("/") ? project : project + "/");
};

const isDeclaredRelativeFile = (file: string): boolean => {
  const path = file.replace(/\\/g, "/");
  return path.length > 0 && path === path.trim() && !path.includes("\0") && !path.startsWith("/") &&
    !/^[A-Za-z]:/.test(path) && !path.split("/").includes("..");
};

/** Whether a request falls inside every declared project, target, role, capability and operation bound. */
export function localPolicyScopeMatches(scope: LocalExecutionScope, request: LocalPolicyRequest): boolean {
  if (!scope.projects.some(project => isUnderProject(request.cwd, project))) return false;
  if (!scope.targets.some(target => target.provider === request.target.provider && target.model === request.target.model)) return false;
  if (!scope.roles.includes(request.role) || !scope.capabilities.includes(request.capability)) return false;
  if (!scope.operations.includes(request.operations) || request.budgetMs > scope.maxBudgetMs) return false;
  if (request.operations === "write_worktree" && (!request.files || request.files.length < 1 || request.files.length > 5 ||
      request.files.some(file => !isDeclaredRelativeFile(file) || isProtectedPath(file)))) return false;
  return true;
}

export type LocalPolicyDecision =
  | { decision: "ask" }
  | { decision: "ask"; why: string }
  | { decision: "deny"; reason: string }
  | { decision: "auto"; policyId: string; expiresAt?: number; reason: string };

/** Pure policy resolver: it reads only the supplied settings, request, time and usage count. */
export function resolveLocalPolicy(
  settings: Pick<ZelqioSettings, "localExecution">,
  request: LocalPolicyRequest,
  now: number,
  usage: { runsGranted: number },
): LocalPolicyDecision {
  const policy = settings.localExecution;
  if (policy.mode === "deny") return { decision: "deny", reason: "Local execution is denied by the owner policy." };
  if (policy.mode === "ask_per_task") return { decision: "ask" };
  if (policy.grantedAt === undefined || !policy.scope || !policy.id) return { decision: "ask", why: "The local policy is incomplete." };
  if (now < policy.grantedAt) return { decision: "ask", why: "The local policy window has not started." };
  if (policy.expiresAt !== undefined && now >= policy.expiresAt) return { decision: "ask", why: "The local policy window has expired." };
  if (!localPolicyScopeMatches(policy.scope, request)) return { decision: "ask", why: "The request is outside the local policy scope." };
  if (usage.runsGranted >= policy.scope.maxRuns) return { decision: "ask", why: "The local policy run limit has been reached." };
  return {
    decision: "auto",
    policyId: policy.id,
    ...(policy.expiresAt === undefined ? {} : { expiresAt: policy.expiresAt }),
    reason: "The request matches the active local policy.",
  };
}

/** Whether an already-approved policy grant is still valid for this run; consumed grants are handled by the caller. */
export function localPolicyStillApplies(policy: LocalExecutionPolicy, policyId: string, request: LocalPolicyRequest, now: number): boolean {
  if ((policy.mode !== "allow_temporarily" && policy.mode !== "allow_always") || policy.id !== policyId ||
      policy.grantedAt === undefined || now < policy.grantedAt || !policy.scope) return false;
  if (policy.expiresAt !== undefined && now >= policy.expiresAt) return false;
  return localPolicyScopeMatches(policy.scope, request);
}