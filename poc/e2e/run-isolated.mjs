import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// Runs every selected scenario of run.mjs in its own isolated daemon and home: quota samples, the plugin's usage cache
// and provider suspensions of one scenario can never reach another. Each run gets its own run id.
const [, , sandbox, runId, git, version = "0.20.2", ...selection] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/run-isolated.mjs <sandbox> <run-id> <git.exe> [version] [S1 S2 …]");
const scenarios = selection.length ? selection : ["S1", "S2", "S3", "S4", "S5", "S6", "S7", "S8"];
assert(scenarios.every(id => /^S[1-8]$/.test(id)), "Select scenarios S1–S8");
const script = fileURLToPath(new URL("./run.mjs", import.meta.url));

const verdicts = [];
for (const scenario of scenarios) {
  const child = spawnSync(process.execPath, [script, sandbox, `${runId}-${scenario.toLowerCase()}`, git, version, scenario], { encoding: "utf8", windowsHide: true });
  const lines = `${child.stdout}`.split("\n").filter(Boolean);
  const verdict = lines.map(line => { try { return JSON.parse(line); } catch { return null; } }).find(row => row?.scenario === scenario);
  // A scenario passes only with a PASS verdict and a clean exit: a crash after printing PASS (cleanup, daemon checks) fails it.
  const passed = verdict?.verdict === "PASS" && child.status === 0;
  verdicts.push({ scenario, verdict: passed ? "PASS" : "FAIL", exit: child.status, ...(passed ? {} : { reported: verdict?.verdict ?? null, tail: lines.slice(-3) }) });
  console.log(JSON.stringify(verdicts.at(-1)));
}
const failed = verdicts.filter(entry => entry.verdict !== "PASS");
console.log(JSON.stringify({ version, isolated: true, passed: verdicts.length - failed.length, failed: failed.map(entry => entry.scenario) }));
process.exitCode = failed.length ? 1 : 0;
