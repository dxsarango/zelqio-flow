import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { isAbsolute, join, posix, win32 } from "node:path";
import { z } from "zod";
import { normalizeProjectKey } from "../shared/project-key";
import { VersionedStore } from "./store";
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
  "**/.npmrc",
  "**/.ssh/**",
  "**/.aws/**",
  "**/.agents/**",
  "**/.claude/**",
  "**/.codex/**",
  "**/.paseo/**",
  "**/AGENTS.md",
  "tools/**",
  "poc/**",
  "planning/**",
  "docs/SECURITY.md",
  "docs/GIT-POLICY.md",
  "paseo-plugin.json",
  "index.server.ts",
  "index.client.tsx",
  "shared/project-key.ts",
  "shared/local-policy.ts",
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

const exactProject = (cwd: string, root: string): boolean => {
  const raw = cwd.replaceAll("\\", "/");
  const path = normalizeProjectKey(raw);
  const absolute = /^[a-z]:\//i.test(path) ? win32 : posix;
  return absolute.isAbsolute(path) && !path.startsWith("//") &&
    !raw.split("/").some(part => part === "." || part === "..") && path === root;
};

export function localPolicyFile(file: string): string | undefined {
  const path = file.replaceAll("\\", "/");
  if (path.split("/").some(part => !/^[a-z0-9_.-]+$/i.test(part) || part.endsWith(".") ||
    /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(part))) return undefined;
  if (isProtectedPath(path)) return undefined;
  return path;
}

/** Check the actual directory and every existing path component, including Windows junctions. */
export async function checkLocalPolicyPaths(cwd: string, files: readonly string[] = []): Promise<boolean> {
  if (!isAbsolute(cwd) || cwd.startsWith("//") || cwd.startsWith("\\\\")) return false;
  const key = (path: string) => process.platform === "win32" ? normalizeProjectKey(path) : path;
  try {
    if (key(await realpath(cwd)) !== key(cwd) || !(await lstat(cwd)).isDirectory()) return false;
    for (const file of files) {
      const path = localPolicyFile(file);
      if (!path) return false;
      const parts = path.split("/");
      let current = cwd;
      for (const [index, part] of parts.entries()) {
        current = join(current, part);
        const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (!stat) break; // A new file or parent directory may be part of the task.
        if ((index === parts.length - 1 ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) ||
            key(await realpath(current)) !== key(current)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function localPolicyRevision(policy: LocalExecutionPolicy): string {
  return createHash("sha256").update(JSON.stringify(policy)).digest("hex");
}

const usageState = z.strictObject({ grants: z.record(z.string().regex(/^[a-f0-9]{64}$/), z.number().int().nonnegative()) });

/** Separate from disposable run history. A lost acknowledgement may spend a slot, never restore it. */
export class LocalPolicyUsage {
  private readonly store: VersionedStore<z.infer<typeof usageState>>;

  constructor(dir: string) {
    this.store = new VersionedStore({ dir, name: "local-policy-usage", version: 1, schema: usageState, defaults: () => ({ grants: {} }) });
  }

  private key(id: string): string {
    return createHash("sha256").update(id).digest("hex");
  }

  count(id: string): Promise<number> {
    const key = this.key(id);
    return this.store.update(state => ({ result: state.grants[key] ?? 0 }));
  }

  reserve(id: string, limit: number): Promise<boolean> {
    const key = this.key(id);
    return this.store.update(state => {
      const used = state.grants[key] ?? 0;
      return used >= limit ? { result: false } : { result: true, next: { grants: { ...state.grants, [key]: used + 1 } } };
    });
  }
}

/** Whether a request falls inside every declared project, target, role, capability and operation bound. */
export function localPolicyScopeMatches(scope: LocalExecutionScope, request: LocalPolicyRequest): boolean {
  if (!scope.projects.some(project => exactProject(request.cwd, project))) return false;
  if (!scope.targets.some(target => target.provider === request.target.provider && target.model === request.target.model)) return false;
  if (!scope.roles.includes(request.role) || !scope.capabilities.includes(request.capability)) return false;
  if (!scope.operations.includes(request.operations) || request.budgetMs > scope.maxBudgetMs) return false;
  if (request.operations === "write_worktree") {
    const allowed = new Set(scope.writeFiles?.map(localPolicyFile));
    if (!request.files || request.files.length < 1 || request.files.length > 5 || request.files.some(file => {
      const path = localPolicyFile(file);
      return !path || !allowed.has(path);
    })) return false;
  }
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
  if (!localPolicyStillApplies(policy, policy.id, request, now)) return { decision: "ask", why: "The request is outside the local policy scope." };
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
  if (policy.mode === "allow_temporarily" && (policy.expiresAt === undefined || now >= policy.expiresAt)) return false;
  if (policy.mode === "allow_always" && policy.confirmedAlways !== true) return false;
  return localPolicyScopeMatches(policy.scope, request);
}