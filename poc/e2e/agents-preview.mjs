import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolate } from "./isolation.mjs";

// Visual-review environment for Agents and Resources at a realistic volume: an isolated daemon whose Zelqio Flow state holds
// three projects, more than 150 historical runs in coordinations of several tasks (reassignments, failures, attention, missing
// titles) and one live coordination served by fixture agents that stay running. Fixture providers only: nothing external is
// consumed. Pass `--empty` for a state without runs. The daemon stays up; stop it with `paseo daemon stop --home <home>`.
const args = process.argv.slice(2).filter(arg => arg !== "--empty");
const emptyState = process.argv.includes("--empty");
const [sandbox, runId, git, version = "0.21.0"] = args;
assert(sandbox && runId && git, "Usage: node poc/e2e/agents-preview.mjs <sandbox> <run-id> <git.exe> [version] [--empty]");
const probe = isolate(sandbox, runId, git, version, { delegation: false, fixtureTools: false });
const repository = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture/", import.meta.url));
const home = dirname(probe.cwd);
const state = join(home, "zelqio-state");

probe.initialize();
probe.checked("daemon", "config", "set", "daemon.cors.allowedOrigins", JSON.stringify(["http://127.0.0.1:16792", "http://localhost:16792"]));
mkdirSync(state, { recursive: true });
const daemon = probe.start();
probe.checked("plugin", "install", fixture);
probe.checked("plugin", "install", repository);
const { client, api } = await probe.connect();
const call = (method, input = {}) => client.invokePluginRpc("zelqio-flow", method, input);
try {
  const current = await call("settings.general.read");
  const saved = await call("settings.general.write", {
    revision: current.revision,
    values: { ...current.values, onboardingCompleted: true, consumptionOptIn: false,
      providers: { "fixture-a": { use: "primary", funding: "subscription" }, "fixture-b": { use: "auxiliary", funding: "free" } } },
  });
  assert.equal(saved.status, "saved", JSON.stringify(saved));
  const runs = [];
  if (!emptyState) {
    const now = Date.now();
    const hour = 3_600_000;
    const projects = ["zelqio-flow", "billing-service", "docs-site"].map(name => join(probe.cwd, name).replaceAll("\\", "/").toLowerCase());
    for (const path of projects) mkdirSync(path, { recursive: true });
    const roles = [["assistant", "plan"], ["developer", "implement"], ["reviewer", "review"], ["qa", "test"], ["developer", "implement"]];
    const run = (id, over) => ({
      id, prompt: `Synthetic ${id}`, role: "developer", capability: "implement", complexity: null, cwd: probe.cwd, status: "delivered",
      current: { agentId: `agent-${id}`, provider: "fixture-a", model: "fixture-a-model", startedAt: over.createdAt ?? now }, attempts: 1, suspended: {}, resumeAt: null,
      pending: null, handledError: null, userBaseline: null, title: null, parentRunId: null, projectKey: projects[0], dependsOn: [], reported: true,
      outcome: { state: "ok", notes: [] }, attention: false, result: "done", error: null,
      history: [{ at: now, kind: "queued" }, { at: now, kind: "started" }, { at: now, kind: "delivered" }], createdAt: now, updatedAt: now, ...over,
    });
    // 34 historical coordinations, 3–5 tasks each, spread over 24 days (inside the default 30-day retention).
    for (let index = 0; index < 34; index++) {
      const projectKey = projects[index % 3];
      const at = now - (index * 17 + 3) * hour;
      const root = `coord-${index}`;
      runs.push(run(root, { role: "orchestrator", capability: "coordinate", projectKey, createdAt: at, updatedAt: at + hour,
        title: index % 5 === 4 ? null : `Coordination ${index}: ${["Add health checks", "Refactor billing export", "Document the API", "Fix flaky tests"][index % 4]}` }));
      const size = 3 + (index % 3);
      for (let child = 0; child < size; child++) {
        const [role, capability] = roles[child % roles.length];
        const id = `${root}-t${child}`;
        const reassigned = index % 7 === 0 && child === 1;
        const failed = index % 11 === 0 && child === size - 1;
        runs.push(run(id, {
          role, capability, projectKey, parentRunId: root, createdAt: at + child, updatedAt: at + hour - child,
          title: child === 2 && index % 3 === 0 ? null : `${role} task ${child + 1}`,
          dependsOn: child > 0 ? [`${root}-t${child - 1}`] : [], attempts: reassigned ? 2 : 1,
          status: failed ? "failed" : "delivered", result: failed ? null : "done", error: failed ? "Synthetic failure" : null,
          attention: index === 2 && child === 0,
          current: { agentId: `agent-${id}`, provider: reassigned || child % 2 ? "fixture-b" : "fixture-a", model: reassigned || child % 2 ? "fixture-b-model" : "fixture-a-model", startedAt: at },
          history: [{ at, kind: "queued" }, { at, kind: "started" }, ...(reassigned ? [{ at, kind: "exhausted" }, { at, kind: "reassigned" }] : []), { at, kind: failed ? "failed" : "delivered" }],
        }));
      }
    }
    // Runs that show the inspector's richer states: a merged delivery with evidence, a result to review, a wait and a stopped delivery.
    const sha = value => value.repeat(40).slice(0, 40);
    const at = now - 2 * hour;
    runs.push(
      run("rich-merged", { title: "Add the health endpoint", projectKey: projects[0], createdAt: at, updatedAt: at + hour,
        result: ["Added GET /health returning the build revision.", "Updated the route table and two tests.", "All required checks passed on the pull request."].join("\n"),
        delivery: { state: "merged", sha: sha("a"), prUrl: "https://github.com/example/zelqio-flow/pull/412", reason: "Merged after required checks passed" },
        gitPlan: undefined, history: [{ at, kind: "queued" }, { at, kind: "started" }, { at: at + hour / 2, kind: "progress", note: "Tests written" }, { at: at + hour, kind: "delivered" }] }),
      run("rich-review", { title: "Rewrite the export job", projectKey: projects[1], createdAt: at, updatedAt: at + hour,
        outcome: { state: "needs_review", notes: ["The job changes the CSV column order", "No test covers the new order"] },
        result: "Rewrote the export job to stream rows. Column order changed.",
        delivery: { state: "review", sha: sha("b"), reason: "Review requested before publishing" } }),
      run("rich-wait", { title: "Generate the API reference", projectKey: projects[2], status: "waiting_quota", createdAt: now - hour, updatedAt: now - 600_000,
        resumeAt: now + 2 * hour, attempts: 2, result: null, reported: false, outcome: null,
        history: [{ at: now - hour, kind: "queued" }, { at: now - hour, kind: "started" }, { at: now - 900_000, kind: "exhausted", provider: "fixture-a" }, { at: now - 600_000, kind: "waiting", note: "Waiting for the limit to reset" }] }),
      run("rich-blocked", { title: "Update the deploy script", projectKey: projects[0], createdAt: at, updatedAt: at + hour, attention: true,
        delivery: { state: "blocked", sha: sha("c"), reason: "sensitive_content" } }),
    );
    // One live coordination: a coordinator and a task served by fixture agents that keep running.
    const make = async (title, hold) => (await api.agents.create({
      config: { provider: "fixture-a/fixture-a-model", title }, cwd: probe.cwd, prompt: `Synthetic live ${title} [[hold:${hold}]]`,
    })).id;
    const coordinator = await make("Live coordinator", "agents-live-root");
    const task = await make("Live task", "agents-live-task");
    runs.push(run("live", { role: "orchestrator", capability: "coordinate", status: "running", title: "Live: migrate the queue worker", projectKey: projects[0],
      current: { agentId: coordinator, provider: "fixture-a", model: "fixture-a-model", startedAt: now }, reported: false, outcome: null, result: null,
      history: [{ at: now, kind: "queued" }, { at: now, kind: "started" }] }));
    runs.push(run("live-t0", { role: "developer", status: "running", title: "Implement the worker", parentRunId: "live", projectKey: projects[0],
      current: { agentId: task, provider: "fixture-a", model: "fixture-a-model", startedAt: now }, reported: false, outcome: null, result: null,
      history: [{ at: now, kind: "queued" }, { at: now, kind: "started" }] }));
    runs.push(run("live-t1", { role: "reviewer", status: "queued", title: "Review the worker", parentRunId: "live", projectKey: projects[0], dependsOn: ["live-t0"],
      current: null, reported: false, outcome: null, result: null, history: [{ at: now, kind: "queued" }] }));
  }
  writeFileSync(join(state, "runs.json"), JSON.stringify({ schemaVersion: 1, data: { runs } }));
  const listed = await call("zelqio.runs.list");
  assert.equal(listed.ok, true, JSON.stringify(listed));
  console.log(JSON.stringify({ daemon, seededRuns: listed.data.runs.length }));
} finally {
  await client.close();
}
console.log(JSON.stringify({ home, endpoint: daemon.endpoint }));
