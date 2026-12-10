import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isolate } from "./isolation.mjs";

// The managed coordination the New coordination panel starts, on an isolated daemon with synthetic providers: the preview,
// an idempotent runs.submit, authority at the coordinator's first call, two independent readers at once and one report.
const [, , sandbox, runId, git, version = "0.20.3"] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/coordination.mjs <sandbox> <run-id> <git.exe> [version]");
// No tick during the run: the first authority check must not depend on the periodic reconciliation.
process.env.ZELQIO_PREVIEW_TICK_MS ??= "600000";
const probe = isolate(sandbox, runId, git, version, { delegation: true });
const output = fields => console.log(JSON.stringify({ version, ...fields }));
const trace = () => {
  const path = join(probe.fixture, "trace.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1).filter(Boolean).map(JSON.parse) : [];
};
async function until(read, accept, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  for (;;) {
    const value = await read();
    if (accept(value)) return value;
    const failure = trace().findLast(row => row.kind === "fixture.error");
    if (failure) throw new Error(failure.message);
    if (Date.now() >= deadline) throw new Error(`Timed out: ${JSON.stringify(value)}`);
    await delay(100);
  }
}

let client;
try {
  probe.initialize();
  const workspace = (...args) => probe.git(probe.cwd, ...args);
  workspace("init", "-q");
  writeFileSync(join(probe.cwd, "README.md"), "fixture\n");
  workspace("add", "README.md");
  workspace("commit", "-q", "-m", "chore: fixture");
  output({ daemon: probe.start() });
  probe.checked("plugin", "install", fileURLToPath(new URL("./fixture/", import.meta.url)));
  probe.checked("plugin", "install", fileURLToPath(new URL("../../", import.meta.url)));
  let api;
  ({ client, api } = await probe.connect());
  const call = (method, input = {}) => client.invokePluginRpc("zelqio-flow", method, input);
  const zelqio = async (method, input) => {
    const result = await call(`zelqio.${method}`, input);
    assert.equal(result.ok, true, JSON.stringify(result));
    return result.data;
  };
  await until(() => api.providers.snapshot(), payload =>
    ["fixture-a", "fixture-b"].every(id => payload.entries.some(entry => entry.provider === id && entry.status === "ready")));
  const current = await call("settings.general.read");
  const saved = await call("settings.general.write", { revision: current.revision, values: { ...current.values, onboardingCompleted: true,
    consumptionOptIn: false, providers: { "fixture-a": { use: "primary", funding: "subscription" }, "fixture-b": { use: "auxiliary", funding: "free" } } } });
  assert.equal(saved.status, "saved", JSON.stringify(saved));

  await api.workspaces.create({ source: { kind: "directory", path: probe.cwd } });
  const listed = await zelqio("coordination.options", {});
  assert.equal(listed.projects.length, 1, JSON.stringify(listed));
  const options = await zelqio("coordination.options", { projectKey: listed.projects[0].key });
  const preview = options.selected.preview;
  assert.equal(preview.workspace, "worktree", JSON.stringify(preview));
  assert(preview.coordinator, JSON.stringify(preview));
  assert.equal((await zelqio("runs.list")).runs.length, 0, "the preview must create nothing");
  output({ step: "preview", coordinator: preview.coordinator, workspace: preview.workspace, permissions: preview.permissions });

  const request = { prompt: "[[delegation:authority]]", cwd: options.selected.cwd, role: "orchestrator", capability: "coordinate", key: "nc-e2e-1" };
  const [run, repeat] = await Promise.all([zelqio("runs.submit", request), zelqio("runs.submit", request)]);
  assert.equal(repeat.id, run.id);
  assert.equal(run.status, "running", JSON.stringify(run));
  assert.deepEqual([run.current.provider, run.current.model], [preview.coordinator.provider, preview.coordinator.model]);
  assert(run.gitPlan?.cwd, "the coordinator needs its own worktree");
  output({ step: "submit", status: run.status, repeatedKeySameRun: true });

  const logs = await until(trace, rows => rows.some(row => row.kind === "tool.result" && row.label === "zelqio_status"));
  const result = label => logs.find(row => row.kind === "tool.result" && row.label === label).result;
  const authority = result("zelqio_authority").content[0].text;
  output({ step: "authority", text: authority });
  assert.match(authority, /^Authority: authoritative\./, authority);
  assert.equal(result("review again").structuredContent.id, result("review").structuredContent.id);

  const children = await until(async () => (await zelqio("runs.list")).runs.filter(row => row.parentRunId === run.id),
    rows => rows.length === 2 && rows.every(row => row.status === "running"));
  output({ step: "parallel", running: children.map(row => ({ role: row.role, provider: row.current.provider })) });
  for (const name of ["review", "summary"]) writeFileSync(join(probe.fixture, `release-${name}`), "");

  const final = await until(async () => (await zelqio("runs.list")).runs.find(row => row.id === run.id), row => row.status === "delivered", 60_000);
  const reports = trace().filter(row => row.kind === "prompt" && row.text.startsWith("The delegated tasks finished."));
  assert.equal(reports.length, 1);
  assert.equal((await api.agents.list({ filter: { includeBackground: true } })).entries.filter(entry => entry.agent.id === run.current.agentId).length, 1);
  assert.equal(final.outcome.state, "ok", JSON.stringify(final.outcome));
  output({ step: "delivered", reports: reports.length, outcome: final.outcome.state, delivery: final.delivery?.state });
  output({ scenario: "managed-coordination", verdict: "PASS" });
} catch (error) {
  output({ scenario: "managed-coordination", verdict: "FAIL", error: error.message });
  process.exitCode = 1;
} finally {
  await client?.close();
  probe.stop();
  probe.verifyCleanup();
}
