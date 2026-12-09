import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { isolate } from "./isolation.mjs";

// Which commit Paseo cuts a "branch-off" worktree from when the local branch and its remote branch differ, and
// whether a plan's exact base commit survives the local branch moving after planning. Zelqio passes baseSha.
// Every Git call uses the daemon's isolated profile (probe.git), never the user's configuration.
const [, , sandbox, runId, git, version = "0.20.3"] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/worktree-base.mjs <sandbox> <run-id> <git.exe> [version]");
const probe = isolate(sandbox, runId, git, version);
const run = probe.git;
let client;
try {
  probe.initialize();
  // A "remote" whose main differs from the local main.
  const remote = join(probe.cwd, "..", "wt-remote");
  mkdirSync(remote, { recursive: true });
  run(remote, "init", "-q", "-b", "main");
  writeFileSync(join(remote, "a.txt"), "remote\n"); run(remote, "add", "a.txt"); run(remote, "commit", "-q", "-m", "remote base");
  const local = join(probe.cwd, "..", "wt-local");
  run(join(probe.cwd, ".."), "clone", "-q", remote, local);
  writeFileSync(join(remote, "b.txt"), "remote only\n"); run(remote, "add", "b.txt"); run(remote, "commit", "-q", "-m", "remote ahead");
  run(local, "fetch", "-q", "origin");
  writeFileSync(join(local, "c.txt"), "local only\n"); run(local, "add", "c.txt"); run(local, "commit", "-q", "-m", "local ahead");
  const localMain = run(local, "rev-parse", "main"); const remoteMain = run(local, "rev-parse", "origin/main");
  assert.notEqual(localMain, remoteMain);
  console.log(JSON.stringify({ daemon: probe.start() }));
  let api; ({ client, api } = await probe.connect());
  const results = {};
  const cut = async (label, baseBranch) => {
    const source = { kind: "worktree", action: "branch-off", cwd: local, branchName: `probe-${label}`, worktreeSlug: `probe-${label}`, ...(baseBranch ? { baseBranch, refName: baseBranch } : {}) };
    try {
      const ws = await api.workspaces.create({ idempotencyKey: `probe-${label}`, title: `probe-${label}`, source });
      const dir = ws.directory ?? (await ws.refresh())?.workspaceDirectory;
      const head = run(dir, "rev-parse", "HEAD");
      results[label] = { head, equalsLocalMain: head === localMain, equalsRemoteMain: head === remoteMain };
    } catch (error) { results[label] = { error: String(error?.message ?? error).slice(0, 200) }; }
  };
  for (const [label, baseBranch] of [["explicit", "main"], ["implicit", undefined], ["localref", "refs/heads/main"], ["sha", localMain]]) await cut(label, baseBranch);
  // The local branch moves after the plan recorded its base: the pinned commit must still be the worktree's HEAD.
  writeFileSync(join(local, "d.txt"), "after planning\n"); run(local, "add", "d.txt"); run(local, "commit", "-q", "-m", "moved after planning");
  const movedMain = run(local, "rev-parse", "main");
  assert.notEqual(movedMain, localMain);
  await cut("pinned-after-move", localMain);
  results["pinned-after-move"].equalsMovedMain = results["pinned-after-move"].head === movedMain;
  console.log(JSON.stringify({ version, localMain, remoteMain, movedMain, results }));
  assert.equal(results.sha?.equalsLocalMain, true, "the plan's base commit must be the worktree's HEAD");
  assert.equal(results["pinned-after-move"]?.equalsLocalMain, true, "the pinned base commit must survive the local branch moving");
  assert.equal(results["pinned-after-move"]?.equalsMovedMain, false);
  console.log(JSON.stringify({ version, scenario: "worktree-base", verdict: "PASS" }));
} finally {
  try { if (client) await client.close(); } finally { try { probe.stop(); } finally { probe.verifyCleanup(); } }
}
