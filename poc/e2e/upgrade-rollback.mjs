import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isolate } from "./isolation.mjs";

// Upgrade and rollback over the same isolated home: previous Paseo and plugin, then the candidate, then the previous
// pair again. Provider settings, the identity, workspace and timeline of each agent, and the status and result of each run
// written by either side must survive, and the first session must reopen. The plugins are never removed (removal
// deletes their settings): only the directory they load from changes, as a checkout does in a real update.
// Synthetic providers only: no external inference.
const [, , sandbox, runId, git, previousPlugin, previous = "0.20.3", version = "0.21.0"] = process.argv;
assert(sandbox && runId && git && previousPlugin, "Usage: node poc/e2e/upgrade-rollback.mjs <sandbox> <run-id> <git.exe> <previous checkout> [previous] [version]");
const candidatePlugin = fileURLToPath(new URL("../../", import.meta.url));
const pair = (name, paseo, plugin) => ({ name, paseo, plugin, fixture: join(plugin, "poc", "e2e", "fixture") });
const stages = [pair("previous", previous, previousPlugin), pair("upgrade", version, candidatePlugin), pair("rollback", previous, previousPlugin)];

const report = fields => console.log(JSON.stringify(fields));
const agents = new Map();
const runs = new Map();
let written;
let firstAgent;

async function eventually(read, accept, timeout = 60_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (accept(result)) return result;
    if (Date.now() >= deadline) throw new Error(`Timed out: ${JSON.stringify(result)}`);
    await delay(250);
  } while (true);
}

for (const [index, stage] of stages.entries()) {
  const probe = isolate(sandbox, runId, git, stage.paseo, { reuse: index > 0 });
  let client;
  try {
    if (index === 0) probe.initialize();
    else {
      const file = join(probe.home, "config.json");
      const config = JSON.parse(readFileSync(file, "utf8"));
      config.plugins["zelqio-flow"].path = stage.plugin;
      config.plugins["zelqio-e2e-fixture"].path = stage.fixture;
      writeFileSync(file, JSON.stringify(config, null, 2));
    }
    report({ stage: stage.name, daemon: probe.start() });
    if (index === 0) {
      probe.checked("plugin", "install", stage.fixture);
      probe.checked("plugin", "install", stage.plugin);
    }
    let api;
    ({ client, api } = await probe.connect());
    await eventually(() => api.providers.snapshot(), snapshot =>
      snapshot.entries.some(entry => entry.provider === "fixture-a" && entry.status === "ready"));
    const call = async (method, input = {}) => {
      const result = await client.invokePluginRpc("zelqio-flow", `zelqio.${method}`, input);
      assert.equal(result.ok, true, JSON.stringify(result));
      return result.data;
    };
    if (index === 0) {
      const current = await client.invokePluginRpc("zelqio-flow", "settings.general.read", {});
      const saved = await client.invokePluginRpc("zelqio-flow", "settings.general.write", {
        revision: current.revision,
        values: {
          ...current.values, onboardingCompleted: true, consumptionOptIn: false,
          providers: { "fixture-a": { use: "primary", funding: "subscription" }, "fixture-b": { use: "off", funding: "subscription" } },
        },
      });
      assert.equal(saved.status, "saved", JSON.stringify(saved));
    }
    const kept = await client.invokePluginRpc("zelqio-flow", "settings.general.read", {});
    written ??= kept.values.providers;
    assert.deepEqual(kept.values.providers, written, "The settings written by the first stage changed");
    const timeline = async id => (await api.agents.ref(id).timeline.refetch({ direction: "tail", limit: 100 })).entries
      .map(entry => JSON.stringify([entry.item.type, entry.item.messageId ?? null, entry.item.text ?? null]));
    const readAgents = async () => {
      const listing = await api.agents.list({ filter: { includeBackground: true, includeInternal: true, includeArchived: true }, page: { limit: 100 } });
      const seen = new Map();
      for (const { agent } of listing.entries) {
        seen.set(agent.id, { provider: agent.provider, model: agent.model, cwd: agent.cwd, workspaceId: agent.workspaceId, entries: await timeline(agent.id) });
      }
      return seen;
    };
    const listRuns = async () => (await call("runs.list")).runs;
    const seenAgents = await readAgents();
    const seenRuns = new Map((await listRuns()).map(run => [run.id, { status: run.status, result: run.result }]));
    for (const [id, before] of agents) {
      const now = seenAgents.get(id);
      assert(now, `Agent ${id} is no longer listed`);
      assert.deepEqual({ ...now, entries: [] }, { ...before, entries: [] });
      assert(before.entries.length > 0, `Agent ${id} had no timeline to compare`);
      assert.deepEqual(now.entries.slice(0, before.entries.length), before.entries, `Agent ${id} lost or changed timeline entries`);
    }
    for (const [id, before] of runs) assert.deepEqual(seenRuns.get(id), before);
    // Reopened only after the comparison, so nothing it writes can hide a lost entry.
    if (firstAgent) {
      await api.agents.ref(firstAgent).reload();
      assert.equal((await api.agents.ref(firstAgent).refresh())?.agent.status, "idle", "The first session did not reopen");
    }
    report({ stage: stage.name, carried: { agents: agents.size, runs: runs.size }, reopened: Boolean(firstAgent) });

    const run = await call("runs.submit", { prompt: `Work recorded during ${stage.name}`, cwd: probe.cwd });
    const done = await eventually(async () => (await listRuns()).find(entry => entry.id === run.id), entry => entry?.status === "delivered");
    runs.set(done.id, { status: done.status, result: done.result });
    firstAgent ??= done.current.agentId;
    for (const [id, state] of await readAgents()) agents.set(id, state);
    report({ stage: stage.name, verdict: "PASS", run: done.id, status: done.status, agents: agents.size, runs: runs.size });
  } finally {
    try {
      if (client) await client.close();
    } finally {
      try {
        probe.stop();
      } finally {
        probe.verifyCleanup();
      }
    }
  }
}
