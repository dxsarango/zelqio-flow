import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, truncateSync, writeFileSync, statSync } from "node:fs";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isolate } from "./isolation.mjs";

// Fault injection against a real, isolated Paseo daemon with synthetic providers (no external inference):
//   F1 the daemon is killed hard while a coordinator runs;
//   F2 the plugin state file is truncated while the daemon is stopped;
//   F3 the stored run is edited externally to point at an agent that does not exist.
// F2 restores the previous version of the state, which can hold an older record of an earlier run; that run is then settled
// by the normal recovery (one reopen, a 60 s settle window, then a replacement), so F3 waits for the queue to clear.
// In every case the run must end bounded, with no duplicate agent beyond an authorized replacement.
const [, , sandbox, runId, git, version = "0.19.2"] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/fault.mjs <sandbox> <run-id> <git.exe> [version]");
const probe = isolate(sandbox, runId, git, version, { delegation: false, fixtureTools: false });
const repository = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture/", import.meta.url));
const home = dirname(probe.cwd);
const statePath = join(home, "zelqio-state", "runs.json");
const a = "fixture-a";
const b = "fixture-b";
let client;
let api;
let daemon;

const report = fields => console.log(JSON.stringify({ version, ...fields }));
const call = (method, input = {}) => client.invokePluginRpc("zelqio-flow", method, input);
async function zelqio(method, input) {
  const result = await call(`zelqio.${method}`, input);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}
const list = async () => (await zelqio("runs.list")).runs;
const find = async id => (await list()).find(run => run.id === id);
const trace = () => {
  const file = join(probe.fixture, "trace.jsonl");
  return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line)) : [];
};
const creates = id => trace().filter(row => row.kind === "agent.create" && row.metadata?.["zelqio.run"] === id);
async function eventually(read, accept, timeout = 30_000) {
  const deadline = Date.now() + timeout;
  do {
    const result = await read();
    if (accept(result)) return result;
    if (Date.now() >= deadline) throw new Error(`Timed out: ${JSON.stringify(result)}`);
    await delay(250);
  } while (true);
}
async function connect() {
  ({ client, api } = await probe.connect());
  await eventually(() => api.providers.snapshot(), snapshot =>
    [a, b].every(id => snapshot.entries.some(entry => entry.provider === id && entry.status === "ready")));
}
async function settings() {
  const current = await call("settings.general.read");
  const saved = await call("settings.general.write", {
    revision: current.revision,
    values: { ...current.values, onboardingCompleted: true, consumptionOptIn: false,
      providers: { [a]: { use: "primary", funding: "subscription" }, [b]: { use: "auxiliary", funding: "subscription" } } },
  });
  assert.equal(saved.status, "saved", JSON.stringify(saved));
}
async function close() {
  if (client) await client.close();
  client = undefined;
}
const burst = async () => {
  for (let wave = 0; wave < 8; wave += 1) {
    await Promise.all([list(), list(), list(), list()]);
    await delay(150);
  }
};
const hardKill = () => {
  // The listener and its worker die without any shutdown: no flush, no release.
  const result = spawnSync("taskkill", ["/F", "/T", "/PID", String(daemon.pid)], { encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr || result.stdout);
};
const bounded = (run, agentCreates) => {
  assert(["running", "delivered", "failed", "waiting_quota", "cancelled"].includes(run.status), `status ${run.status}`);
  assert(run.attempts <= 2, `attempts ${run.attempts}`);
  assert(agentCreates.length <= run.attempts, `${agentCreates.length} agents for ${run.attempts} attempts`);
  assert(new Set(agentCreates.map(row => row.id)).size === agentCreates.length, "duplicate agent id");
};

async function scenario(id, exercise) {
  const start = Date.now();
  try {
    const detail = await exercise();
    report({ scenario: id, verdict: "PASS", ms: Date.now() - start, ...detail });
  } catch (error) {
    report({ scenario: id, verdict: "FAIL", ms: Date.now() - start, error: String(error) });
    process.exitCode = 1;
  }
}
// After a hard kill the CLI cannot stop the old process, so the daemon is started again and polled until it listens.
async function startAgain() {
  probe.checked("daemon", "start", "--timeout", "60");
  const deadline = Date.now() + 60_000;
  for (;;) {
    const status = probe.checked("daemon", "status");
    if (status.listen) return { pid: status.pid };
    assert(Date.now() < deadline, "the daemon did not listen again");
    await delay(500);
  }
}
async function restart(graceful) {
  await close();
  if (graceful) {
    probe.stop();
    daemon = probe.start();
  } else {
    hardKill();
    await delay(1500);
    daemon = await startAgain();
  }
  await connect();
}

try {
  probe.initialize();
  daemon = probe.start();
  report({ daemon });
  probe.checked("plugin", "install", fixture);
  probe.checked("plugin", "install", repository);
  await connect();
  await settings();

  await scenario("F1-hard-kill-while-running", async () => {
    const run = await zelqio("runs.submit", { prompt: "F1 held coordinator [[hold:f1]]", cwd: probe.cwd });
    await eventually(() => find(run.id), row => row?.status === "running" && row.current?.agentId);
    const before = creates(run.id).length;
    await restart(false);
    await burst();
    await delay(1500);
    const after = await find(run.id);
    const rows = creates(run.id);
    bounded(after, rows);
    return { status: after.status, attempts: after.attempts, agentCreates: rows.length, createsBeforeKill: before, history: after.history.map(event => event.kind) };
  });

  await scenario("F2-truncated-state-file", async () => {
    const before = (await list()).map(run => run.id).sort();
    assert(before.length > 0, "no run to protect");
    await close();
    probe.stop();
    const size = statSync(statePath).size;
    truncateSync(statePath, Math.floor(size / 2));
    daemon = probe.start();
    await connect();
    const listed = await zelqio("runs.list");
    const after = listed.runs.map(run => run.id).sort();
    assert.deepEqual(after, before, "runs lost after truncation");
    return { runs: after.length, storageRecovery: listed.storageRecovery ?? null, truncatedFrom: size };
  });

  await scenario("F3-external-edit-points-at-missing-agent", async () => {
    const run = await zelqio("runs.submit", { prompt: "F3 held coordinator [[hold:f3]]", cwd: probe.cwd });
    const original = await eventually(() => find(run.id), row => row?.status === "running" && row.current?.agentId && row.id === run.id, 150_000).catch(async error => {
      const all = await list();
      const natives = await Promise.all(all.filter(row => row.current).map(async row => [row.id.slice(0, 12), row.status, (await api.agents.ref(row.current.agentId).refresh())?.agent?.status ?? null]));
      throw new Error(`${error.message.slice(0, 80)} | runs ${JSON.stringify(natives)} | states ${JSON.stringify(all.map(row => [row.id.slice(0, 12), row.status, row.attempts, row.recovery ?? null, row.attention]))}`);
    });
    await close();
    probe.stop();
    const document = JSON.parse(readFileSync(statePath, "utf8"));
    const record = document.data.runs.find(item => item.id === run.id);
    record.current.agentId = "agent-that-does-not-exist";
    if (record.lease) record.lease.agentId = "agent-that-does-not-exist";
    writeFileSync(statePath, JSON.stringify(document));
    daemon = probe.start();
    await connect();
    await burst();
    await delay(1500);
    await burst();
    const after = await find(run.id);
    const rows = creates(run.id);
    bounded(after, rows);
    return { status: after.status, attempts: after.attempts, agentCreates: rows.length, originalAgent: original.current.agentId, history: after.history.map(event => event.kind) };
  });
} finally {
  try {
    await close();
  } finally {
    try {
      probe.stop();
    } catch (error) {
      report({ stopError: String(error).slice(0, 200) });
    } finally {
      probe.verifyCleanup();
    }
  }
}
