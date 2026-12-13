import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolate } from "./isolation.mjs";

// Visual-review environment: an isolated daemon whose Zelqio Flow state is seeded with a synthetic run tree (a coordinator,
// delegated tasks with dependencies, a reassignment and a task whose parent is outside the data). Terminal runs only, so
// no agent is created and nothing external is consumed. The daemon stays up: stop it with `paseo daemon stop --home <home>`.
const [, , sandbox, runId, git, version = "0.21.0"] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/preview.mjs <sandbox> <run-id> <git.exe> [version]");
const probe = isolate(sandbox, runId, git, version, { delegation: false, fixtureTools: false });
const repository = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture/", import.meta.url));

probe.initialize();
// The web build is served from a loopback origin that the isolated daemon must accept.
probe.checked("daemon", "config", "set", "daemon.cors.allowedOrigins", JSON.stringify(["http://127.0.0.1:16792", "http://localhost:16792"]));
const base = Date.parse("2026-12-05T09:00:00Z");
const cwd = probe.cwd;
const projectKey = cwd.replaceAll("\\", "/").toLowerCase();
const run = (id, over) => ({
  id, prompt: `Synthetic task ${id}`, role: "developer", capability: "implement", complexity: null, cwd, status: "delivered",
  current: { agentId: `agent-${id}`, provider: "fixture-a", model: "fixture-a-model", startedAt: base }, attempts: 1, suspended: {}, resumeAt: null,
  pending: null, handledError: null, userBaseline: null, title: id, parentRunId: null, projectKey, dependsOn: [], reported: true, outcome: { state: "ok", notes: [] },
  attention: false, result: "done", error: null, history: [{ at: base, kind: "queued" }, { at: base + 1000, kind: "started" }, { at: base + 60_000, kind: "delivered" }],
  createdAt: base, updatedAt: base + 60_000, ...over,
});
const runs = [
  run("coordinator", { title: "Coordinator: ship the feature", role: "orchestrator", capability: "coordinate" }),
  run("explore", { title: "Explore the code", parentRunId: "coordinator", role: "assistant", capability: "plan" }),
  run("implement", { title: "Implement the change", parentRunId: "coordinator", dependsOn: ["explore"], attempts: 2,
    history: [{ at: base, kind: "queued" }, { at: base + 1000, kind: "started" }, { at: base + 5000, kind: "exhausted" }, { at: base + 5100, kind: "reassigned" }, { at: base + 60_000, kind: "delivered" }],
    current: { agentId: "agent-implement-2", provider: "fixture-b", model: "fixture-b-model", startedAt: base + 5100 } }),
  run("review", { title: "Review the change", parentRunId: "coordinator", role: "reviewer", capability: "review", dependsOn: ["implement"], status: "failed", result: null, error: "Synthetic failure" }),
  run("qa", { title: "QA the change", parentRunId: "coordinator", role: "qa", capability: "test", dependsOn: ["implement", "missing-task"] }),
  run("sub", { title: "Follow-up of an earlier session", parentRunId: "parent-outside-the-view" }),
];
const home = dirname(probe.cwd);
const state = join(home, "zelqio-state");
mkdirSync(state, { recursive: true });
writeFileSync(join(state, "runs.json"), JSON.stringify({ schemaVersion: 1, data: { runs } }));

const daemon = probe.start();
console.log(JSON.stringify({ daemon }));
probe.checked("plugin", "install", fixture);
probe.checked("plugin", "install", repository);
const { client } = await probe.connect();
try {
  const call = (method, input = {}) => client.invokePluginRpc("zelqio-flow", method, input);
  const current = await call("settings.general.read");
  const saved = await call("settings.general.write", {
    revision: current.revision,
    values: { ...current.values, onboardingCompleted: true, consumptionOptIn: false,
      providers: { "fixture-a": { use: "primary", funding: "subscription" }, "fixture-b": { use: "auxiliary", funding: "subscription" } } },
  });
  assert.equal(saved.status, "saved", JSON.stringify(saved));
  const listed = await call("zelqio.runs.list");
  assert.equal(listed.ok, true, JSON.stringify(listed));
  console.log(JSON.stringify({ seededRuns: listed.data.runs.length, statuses: listed.data.runs.map(item => `${item.id}:${item.status}`) }));
} finally {
  await client.close();
}
console.log(JSON.stringify({ home, endpoint: daemon.endpoint }));
