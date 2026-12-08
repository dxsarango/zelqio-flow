import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolate } from "./isolation.mjs";

// Which commit Paseo cuts a "branch-off" worktree from when the local branch and its remote-tracking branch differ.
// Zelqio names the local ref (refs/heads/<name>): its plan's base is the local branch at baseSha, and attach verifies it.
const [, , sandbox, runId, git, version = "0.20.2"] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/worktree-base.mjs <sandbox> <run-id> <git.exe> [version]");
const probe = isolate(sandbox, runId, git, version);
const run = (cwd, ...args) => execFileSync(git, ["-C", cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { encoding: "utf8", windowsHide: true }).trim();
let client;
try {
  probe.initialize();
  // A "remote" whose main differs from the local main.
  const remote = join(probe.cwd, "..", "wt-remote");
  mkdirSync(remote, { recursive: true });
  run(remote, "init", "-q", "-b", "main");
  writeFileSync(join(remote, "a.txt"), "remote\n"); run(remote, "add", "a.txt"); run(remote, "commit", "-q", "-m", "remote base");
  const local = join(probe.cwd, "..", "wt-local");
  execFileSync(git, ["clone", "-q", remote, local], { windowsHide: true });
  writeFileSync(join(remote, "b.txt"), "remote only\n"); run(remote, "add", "b.txt"); run(remote, "commit", "-q", "-m", "remote ahead");
  run(local, "fetch", "-q", "origin");
  writeFileSync(join(local, "c.txt"), "local only\n"); run(local, "add", "c.txt"); run(local, "commit", "-q", "-m", "local ahead");
  const localMain = run(local, "rev-parse", "main"); const remoteMain = run(local, "rev-parse", "origin/main");
  assert.notEqual(localMain, remoteMain);
  console.log(JSON.stringify({ daemon: probe.start() }));
  let api; ({ client, api } = await probe.connect());
  const results = {};
  for (const [label, baseBranch] of [["explicit", "main"], ["implicit", undefined], ["localref", "refs/heads/main"]]) {
    const source = { kind: "worktree", action: "branch-off", cwd: local, branchName: `probe-${label}`, worktreeSlug: `probe-${label}`, ...(baseBranch ? { baseBranch, refName: baseBranch } : {}) };
    try {
      const ws = await api.workspaces.create({ idempotencyKey: `probe-${label}`, title: `probe-${label}`, source });
      const dir = ws.directory ?? (await ws.refresh())?.workspaceDirectory;
      const head = run(dir, "rev-parse", "HEAD");
      results[label] = { head, equalsLocalMain: head === localMain, equalsRemoteMain: head === remoteMain };
    } catch (error) { results[label] = { error: String(error?.message ?? error).slice(0, 200) }; }
  }
  console.log(JSON.stringify({ version, localMain, remoteMain, results }));
  assert.equal(results.localref?.equalsLocalMain, true, "refs/heads/main must cut the worktree from the local branch");
  console.log(JSON.stringify({ version, scenario: "worktree-base", verdict: "PASS" }));
} finally {
  try { if (client) await client.close(); } finally { try { probe.stop(); } finally { probe.verifyCleanup(); } }
}
