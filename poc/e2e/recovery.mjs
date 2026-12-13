import assert from "node:assert/strict";
import { rolldown } from "rolldown";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isolate } from "./isolation.mjs";

// Recovery probe against a real, isolated Paseo daemon: native queue read, restart of a running coordinator whose
// session projects as closed, bounded reopen and no duplicate agents. Synthetic providers only: no external inference.
const [, , sandbox, runId, git, version = "0.21.0"] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/recovery.mjs <sandbox> <run-id> <git.exe> [version]");
const probe = isolate(sandbox, runId, git, version, { delegation: false, fixtureTools: false });
const repository = fileURLToPath(new URL("../../", import.meta.url));
const fixture = fileURLToPath(new URL("./fixture/", import.meta.url));
const a = "fixture-a";
const b = "fixture-b";
let client;
let api;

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

try {
  probe.initialize();
  report({ daemon: probe.start() });
  probe.checked("plugin", "install", fixture);
  probe.checked("plugin", "install", repository);
  await connect();

  const current = await call("settings.general.read");
  const saved = await call("settings.general.write", {
    revision: current.revision,
    values: {
      ...current.values, onboardingCompleted: true, consumptionOptIn: false,
      providers: { [a]: { use: "primary", funding: "subscription" }, [b]: { use: "off", funding: "subscription" } },
    },
  });
  assert.equal(saved.status, "saved", JSON.stringify(saved));

  // R1: a long turn is held; a message is queued natively and read back through PaseoAgentHandle.queue.
  const run = await zelqio("runs.submit", { prompt: "R1 held coordinator [[hold:r1]]", cwd: probe.cwd });
  const agentId = run.current?.agentId;
  assert(agentId, JSON.stringify(run));
  await eventually(() => api.agents.ref(agentId).refresh(), result => result?.agent?.status === "running");
  // R1b: the plugin's port finds a message it sent by its own identifier: the prompt of the creation, sent as attempt 1.
  const portBundle = join(probe.cwd, "..", "agent-port.mjs");
  await (await rolldown({ input: "server/paseo-agent-port.ts", platform: "node" })).write({ file: portBundle, format: "esm" });
  const port = (await import(pathToFileURL(portBundle).href)).paseoAgentPort(() => api);
  const evidence = async id => port.messageEvidence(agentId, id);
  // Asked while the creation prompt is still the last user message, the only time a missing message can be asserted.
  await eventually(() => evidence(`${run.id}-r9`), state => state === "absent", 10_000);
  await api.agents.ref(agentId).send("queued while the turn runs", { messageId: "r1-queued", activeTurnBehavior: "queue" });
  const queue = await eventually(() => api.agents.ref(agentId).queue.list(), state => state.items.length >= 1, 10_000);
  report({ scenario: "R1-queue-read", verdict: "PASS", depth: queue.items.length, held: queue.held, itemKeys: Object.keys(queue.items[0]).sort() });

  // The creation prompt counts only once the agent has written in its turn.
  await eventually(() => evidence(`${run.id}-a1`), state => state === "latest" || state === "superseded", 10_000);

  // R2/R3: the daemon restarts while the coordinator runs; its session reads closed. Overlapping ticks must not create
  // a second agent and must reopen at most once.
  await client.close();
  client = undefined;
  probe.stop();
  report({ restart: probe.start() });
  await connect();
  const closed = await api.agents.ref(agentId).refresh();
  const restarted = await evidence(`${run.id}-a1`);
  report({ afterRestart: restarted });
  assert(restarted === "latest" || restarted === "superseded", "and keeps it across a daemon restart");
  report({ scenario: "R1b-message-evidence", verdict: "PASS" });
  report({ scenario: "R2-after-restart-native-state", status: closed?.agent?.status, restorable: Boolean(closed?.agent?.persistence), archived: Boolean(closed?.agent?.archivedAt) });
  for (let wave = 0; wave < 8; wave += 1) {
    await Promise.all([list(), list(), list(), list()]);
    await delay(150);
  }
  await delay(1500);
  const after = await find(run.id);
  const logs = trace();
  const creates = logs.filter(row => row.kind === "agent.create" && row.metadata?.["zelqio.run"] === run.id);
  const opens = logs.filter(row => row.kind === "session.open" && row.restored);
  report({
    scenario: "R2-R3-recovery", status: after.status, attempts: after.attempts, currentAgent: after.current?.agentId, sameAgent: after.current?.agentId === agentId,
    recovery: after.recovery ?? null, attention: after.attention, agentCreates: creates.length, restoredOpens: opens.length,
    history: after.history.map(event => event.kind),
  });
  assert.equal(creates.filter(row => row.id !== agentId).length, after.attempts - 1, "Only an authorized replacement may exist");
  assert(!after.recovery || after.recovery.reopens <= 1, "At most one reopen per attempt");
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
