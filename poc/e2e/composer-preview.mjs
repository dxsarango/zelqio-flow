import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isolate } from "./isolation.mjs";

// Visual-review environment for the Composer session indicator: an isolated daemon with synthetic fixture conversations,
// one per state the indicator can show. Fixture providers only: nothing external is consumed. The daemon stays up; stop it
// with `paseo daemon stop --home <home>`. Writes the title -> agent id map to <home>/composer-preview.json.
const [, , sandbox, runId, git, version = "0.20.3"] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/composer-preview.mjs <sandbox> <run-id> <git.exe> [version]");
const probe = isolate(sandbox, runId, git, version, { delegation: false, fixtureTools: false });
const repository = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture/", import.meta.url));
const home = dirname(probe.cwd);
const state = join(home, "zelqio-state");
const provider = "fixture-b";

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
      providers: { "fixture-a": { use: "primary", funding: "subscription" }, "fixture-b": { use: "auxiliary", funding: "subscription" } } },
  });
  assert.equal(saved.status, "saved", JSON.stringify(saved));

  const make = async (title, metadata, hold) => {
    const created = await api.agents.create({
      config: { provider: `${provider}/${provider}-model`, title }, cwd: probe.cwd, prompt: `Synthetic conversation: ${title}${hold ? ` [[hold:${hold}]]` : ""}`,
      ...(metadata ? { metadata } : {}),
    });
    return created.id;
  };
  const automatic = { "zelqio-flow.orchestration": { version: 1, mode: "automatic" } };
  const ids = {
    unmanaged: await make("Unmanaged conversation"),
    unconfirmed: await make("Automatic, authority unconfirmed", automatic),
    unknown: await make("Run record missing", { ...automatic, "zelqio.run": "run-missing" }),
    linked: await make("Linked, no verified authority", { ...automatic, "zelqio.run": "run-linked" }, "composer-linked"),
    waiting: await make("Waiting for quota", { ...automatic, "zelqio.run": "run-waiting" }),
    finished: await make("Finished run", { ...automatic, "zelqio.run": "run-finished" }),
    active: await make("Active with authority", { ...automatic, "zelqio.run": "run-active" }, "composer-active"),
  };
  // The run must name the provider, model and session the agent really reports, or the authority check reads a switch.
  const reported = await api.agents.ref(ids.active).refresh();
  const actual = reported.agent;
  const activeSession = actual.persistence?.sessionId ?? `agent:${ids.active}`;
  assert(actual.provider && actual.model, "the fixture agent does not report its provider and model");

  const now = Date.now();
  const cwd = probe.cwd;
  const projectKey = cwd.replaceAll("\\", "/").toLowerCase();
  const target = (agentId, extra = {}) => ({ agentId, provider: actual.provider, model: actual.model, startedAt: now, ...extra });
  const run = (id, over) => ({
    id, prompt: `Synthetic ${id}`, role: "orchestrator", capability: "coordinate", complexity: null, cwd, status: "running",
    current: null, attempts: 1, suspended: {}, resumeAt: null, pending: null, handledError: null, userBaseline: null, title: id,
    parentRunId: null, projectKey, dependsOn: [], reported: false, outcome: null, attention: false, result: null, error: null,
    history: [{ at: now, kind: "queued" }, { at: now + 1, kind: "started", provider: actual.provider, model: actual.model, note: "route: strategy=balanced; ranked=2; excluded=quota_exhausted:1" }],
    createdAt: now, updatedAt: now, ...over,
  });
  const farFuture = now + 6 * 3_600_000;
  const runs = [
    run("run-linked", { current: target(ids.linked) }),
    run("run-waiting", { status: "waiting_quota", current: target(ids.waiting), resumeAt: farFuture }),
    run("run-finished", { status: "delivered", current: target(ids.finished), reported: true, result: "done", outcome: { state: "ok", notes: [] } }),
    run("run-active", {
      current: target(ids.active, { sessionId: activeSession }),
      lease: { epoch: 1, agentId: ids.active, acquiredAt: now, progressedAt: now, expiresAt: farFuture },
    }),
  ];
  writeFileSync(join(state, "runs.json"), JSON.stringify({ schemaVersion: 1, data: { runs } }));

  const observed = {};
  for (const [name, runIdValue] of [["linked", "run-linked"], ["waiting", "run-waiting"], ["finished", "run-finished"], ["active", "run-active"], ["unknown", "run-missing"]]) {
    const result = await call("zelqio.session.state", { runId: runIdValue }).catch(error => ({ ok: false, error: String(error.message ?? error) }));
    observed[name] = result.ok ? `${result.data.status}/${result.data.authority}` : "error";
  }
  writeFileSync(join(home, "composer-preview.json"), JSON.stringify({ ids, observed }, null, 2));
  console.log(JSON.stringify({ daemon, ids, observed }));
} finally {
  await client.close();
}
console.log(JSON.stringify({ home, endpoint: daemon.endpoint }));
