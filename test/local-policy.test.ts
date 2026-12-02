import { describe, expect, it } from "vitest";
import { isProtectedPath, PROTECTED_LOCAL_PATH_PATTERNS, resolveLocalPolicy } from "../server/local-policy";
import { localPolicyRpc } from "../shared/local-policy";
import { runLocalAuthorization } from "../shared/runs";
import { defaultSettings, zelqioSettings } from "../shared/settings";

const scope = {
  projects: ["/work/repo"],
  targets: [{ provider: "local-provider", model: "local-model" }],
  roles: ["developer"],
  capabilities: ["implement"],
  operations: ["read_only", "write_worktree"],
  maxBudgetMs: 300_000,
  maxRuns: 20,
  maxConcurrent: 1 as const,
};
const now = Date.parse("2026-12-01T12:00:00Z");
const settings = (overrides: Record<string, unknown> = {}) => zelqioSettings.parse({
  ...defaultSettings(),
  localExecution: {
    mode: "allow_temporarily", id: "window-1", scope, grantedAt: now, expiresAt: now + 60 * 60_000,
    ...overrides,
  },
});
const request = {
  cwd: "/work/repo/packages/app",
  target: { provider: "local-provider", model: "local-model" },
  role: "developer",
  capability: "implement" as const,
  operations: "read_only" as const,
  budgetMs: 60_000,
};

describe("local execution policy settings", () => {
  it("keeps old settings on the per-task authorization default", () => {
    expect(zelqioSettings.parse({}).localExecution).toMatchObject({ mode: "ask_per_task" });
    expect(defaultSettings().localExecution.mode).toBe("ask_per_task");
  });

  it("requires bounded temporary windows and explicit confirmation for always-on policies", () => {
    expect(zelqioSettings.safeParse({ localExecution: { mode: "allow_temporarily" } }).success).toBe(false);
    expect(zelqioSettings.safeParse({ localExecution: {
      mode: "allow_temporarily", id: "x", scope, grantedAt: now, expiresAt: now + 24 * 60 * 60_000 + 1,
    } }).success).toBe(false);
    expect(zelqioSettings.safeParse({ localExecution: {
      mode: "allow_always", id: "x", scope, grantedAt: now,
    } }).success).toBe(false);
    expect(zelqioSettings.safeParse({ localExecution: {
      mode: "allow_always", id: "x", scope, grantedAt: now, expiresAt: now + 60_000, confirmedAlways: true,
    } }).success).toBe(false);
    expect(zelqioSettings.safeParse({ localExecution: {
      mode: "allow_always", id: "x", scope, grantedAt: now, confirmedAlways: true,
    } }).success).toBe(true);
    expect(zelqioSettings.safeParse({ localExecution: {
      mode: "allow_temporarily", id: "x", scope: { ...scope, maxConcurrent: 2 }, grantedAt: now, expiresAt: now + 60_000,
    } }).success).toBe(false);
  });

  it("parses old per-task grants without policy metadata and validates the read-only RPC contract", () => {
    const oldGrant = runLocalAuthorization.parse({
      id: "local-old", state: "approved", target: { provider: "local-provider", model: "local-model" },
      operations: "read_only", budgetMs: 60_000, localOnly: false, scopeDigest: "a".repeat(64),
      objective: "Review", acceptance: "Report", proposedAt: now, decidedAt: now, expiresAt: now + 30 * 60_000,
    });
    expect(oldGrant.decidedBy).toBeUndefined();
    expect(oldGrant.policyId).toBeUndefined();
    expect(localPolicyRpc.input.safeParse({}).success).toBe(true);
    expect(localPolicyRpc.output.safeParse({ ok: true, data: {
      mode: "ask_per_task", id: null, scope: null, grantedAt: null, expiresAt: null, remainingMs: null,
      valid: false, runsGranted: 0, maxRuns: 20, activeLocalRuns: 0, protectedPaths: [...PROTECTED_LOCAL_PATH_PATTERNS],
    } }).success).toBe(true);
  });

  it("rejects excluded roles, capabilities, and non-normalized project keys", () => {
    for (const role of ["orchestrator", "senior_developer", "ui_developer"]) {
      expect(zelqioSettings.safeParse({ localExecution: { ...settings().localExecution, scope: { ...scope, roles: [role] } } }).success).toBe(false);
    }
    for (const capability of ["coordinate", "plan"]) {
      expect(zelqioSettings.safeParse({ localExecution: { ...settings().localExecution, scope: { ...scope, capabilities: [capability] } } }).success).toBe(false);
    }
    expect(zelqioSettings.safeParse({ localExecution: { ...settings().localExecution, scope: { ...scope, projects: ["/work/repo/"] } } }).success).toBe(false);
  });
});

describe("local execution policy resolution", () => {
  it("auto-authorizes only a matching request in a valid window", () => {
    expect(resolveLocalPolicy(settings(), request, now, { runsGranted: 0 })).toMatchObject({
      decision: "auto", policyId: "window-1", expiresAt: now + 60 * 60_000,
    });
  });

  it.each([
    ["project", { cwd: "/work/other" }],
    ["target", { target: { provider: "local-provider", model: "other" } }],
    ["role", { role: "reviewer" }],
    ["capability", { capability: "review" }],
    ["operations", { operations: "write_worktree" }],
    ["budget", { budgetMs: 300_001 }],
    ["missing write files", { operations: "write_worktree" }],
    ["too many write files", { operations: "write_worktree", files: ["a", "b", "c", "d", "e", "f"] }],
    ["invalid write path", { operations: "write_worktree", files: ["../src/app.ts"] }],
    ["protected write file", { operations: "write_worktree", files: ["src/app.ts", "server/run-manager.ts"] }],
  ])("asks rather than auto-authorizing a %s mismatch", (_name, change) => {
    expect(resolveLocalPolicy(settings(), { ...request, ...change } as typeof request, now, { runsGranted: 0 }).decision).toBe("ask");
  });

  it("asks after expiry and when the run limit is reached, and denies in deny mode", () => {
    expect(resolveLocalPolicy(settings(), request, now + 60 * 60_000, { runsGranted: 0 }).decision).toBe("ask");
    expect(resolveLocalPolicy(settings(), request, now, { runsGranted: 20 }).decision).toBe("ask");
    expect(resolveLocalPolicy(zelqioSettings.parse({ localExecution: { mode: "deny" } }), request, now, { runsGranted: 0 }).decision).toBe("deny");
  });

  it("recognizes protected paths case-insensitively after slash normalization", () => {
    expect(PROTECTED_LOCAL_PATH_PATTERNS.length).toBeGreaterThan(20);
    for (const path of [".GIT/config", "src\\.env.local", "client\\page.tsx", "server\\local-policy.ts", "docs/SECURITY.md", "packages/app/PaCkAgE.JsOn"]) {
      expect(isProtectedPath(path)).toBe(true);
    }
    expect(isProtectedPath("src\\feature.ts")).toBe(false);
  });
});