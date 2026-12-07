import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { isolate } from "./isolation.mjs";

const [, , sandbox, runId, git, version = "0.19.3", ...selection] = process.argv;
assert(sandbox && runId && git, "Usage: node poc/e2e/delegation.mjs <sandbox> <run-id> <git.exe> [version] [D1 D2 …]");
assert(selection.every(id => /^D[1-9]$/.test(id)));
const probe = isolate(sandbox, runId, git, version, { delegation: true });
const a = "fixture-a";
const b = "fixture-b";
const terminal = new Set(["delivered", "failed", "cancelled"]);
const names = ["zelqio_authority", "zelqio_cancel", "zelqio_delegate", "zelqio_review", "zelqio_status", "zelqio_wait"];
const reportText = "The delegated tasks finished.";
const resumeText = "The usage limit was restored.";
let client;
let api;

const output = fields => console.log(JSON.stringify({ version, ...fields }));
const call = (method, input = {}) => client.invokePluginRpc("zelqio-flow", method, input);
async function zelqio(method, input) {
  const result = await call(`zelqio.${method}`, input);
  assert.equal(result.ok, true, JSON.stringify(result));
  return result.data;
}
const list = async () => (await zelqio("runs.list")).runs;
const find = async id => (await list()).find(row => row.id === id);
const submit = scenario => zelqio("runs.submit", { prompt: `[[delegation:${scenario}]]`, cwd: probe.cwd });
const children = (rows, id) => rows.filter(row => row.parentRunId === id);

async function until(read, accept, timeout = 20_000) {
  const deadline = Date.now() + timeout;
  const offset = trace().length;
  do {
    const value = await read();
    if (accept(value)) return value;
    const failure = trace().slice(offset).findLast(row => row.kind === "fixture.error");
    if (failure) throw new Error(failure.message);
    if (Date.now() >= deadline) throw new Error(`Timed out: ${JSON.stringify(value)}`);
    await delay(100);
  } while (true);
}

function trace() {
  const path = join(probe.fixture, "trace.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").split("\n").slice(0, -1).filter(Boolean).map(JSON.parse) : [];
}

const release = name => writeFileSync(join(probe.fixture, `release-${name}`), "");
const result = (logs, label, sessionId) => logs.find(row => row.kind === "tool.result" && row.label === label
  && (!sessionId || row.sessionId === sessionId))?.result;
const labels = rows => Object.fromEntries(rows.map(row => [row.title, row]));
const prompts = (logs, id) => {
  const turns = new Set(logs.filter(row => row.kind === "agent.turn" && row.id === id).map(row => row.turnId));
  return logs.filter(row => row.kind === "prompt" && turns.has(row.turnId));
};
const session = (logs, id) => prompts(logs, id)[0]?.sessionId;
const toolNames = (logs, sessionId) => logs.find(row => row.kind === "tools.list" && row.sessionId === sessionId)?.tools.map(tool => tool.name).sort();

async function connect() {
  ({ client, api } = await probe.connect());
  const snapshot = await until(() => api.providers.snapshot(), payload =>
    [a, b].every(id => payload.entries.some(entry => entry.provider === id && entry.status === "ready")));
  assert.deepEqual(snapshot.entries.filter(entry => entry.status === "ready").map(entry => entry.provider).sort(), [a, b]);
}

async function settings(useB) {
  const current = await call("settings.general.read");
  assert.equal(current.status, "ready");
  const saved = await call("settings.general.write", {
    revision: current.revision,
    values: { ...current.values, onboardingCompleted: true, consumptionOptIn: false,
      providers: { [a]: { use: "primary", funding: "subscription" }, [b]: { use: useB ? "auxiliary" : "off", funding: "subscription" } } },
  });
  assert.equal(saved.status, "saved", JSON.stringify(saved));
}

async function quota(remainingPct) {
  assert.equal(await client.invokePluginRpc("zelqio-e2e-fixture", "fixture.quota", { provider: a, remainingPct, resetsAt: null }), true);
  const { reports } = await client.listUsageReports();
  const ids = reports.filter(report => [a, b].includes(report.sourceId)).map(report => report.id);
  assert.equal(ids.length, 2);
  const fresh = await client.listUsageReports({ reportIds: ids, forceRefresh: true });
  const entry = fresh.reports.find(item => item.sourceId === a);
  assert.equal(entry?.report?.windows?.[0]?.remainingPct, remainingPct);
  return entry?.fetchedAt ?? entry?.report?.fetchedAt ?? null;
}

async function integrated(run) {
  const final = await until(() => find(run.id), row => terminal.has(row?.status), 45_000);
  assert.equal(final.status, "delivered", JSON.stringify(final));
  assert.equal(final.result, "delegation integrated");
  const logs = await until(trace, rows => prompts(rows, run.current.agentId).some(row => row.text.startsWith(reportText)));
  const sessionId = session(logs, run.current.agentId);
  const related = prompts(logs, run.current.agentId);
  const reports = related.filter(row => row.text.startsWith(reportText));
  assert.equal(reports.length, 1);
  assert(!related.some(row => row.text.startsWith(resumeText)));
  return { logs, sessionId, report: reports[0] };
}

async function scenario(id, exercise) {
  if (selection.length && !selection.includes(id)) return;
  const start = Date.now();
  try {
    const observed = await exercise();
    output({ scenario: id, verdict: "PASS", ms: Date.now() - start, ...observed });
  } catch (error) {
    output({ scenario: id, verdict: "FAIL", ms: Date.now() - start, error: error.stack ?? String(error) });
    throw error;
  }
}

try {
  probe.initialize();
  // The workspace must be able to host work, as a real project's is: a Git repository with one commit. Without it every
  // delegated task fails its environment preflight with `not_a_git_checkout`.
  const workspace = (...args) => execFileSync(git, ["-C", probe.cwd, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { windowsHide: true });
  workspace("init", "-q");
  writeFileSync(join(probe.cwd, "README.md"), "fixture\n");
  workspace("add", "README.md");
  workspace("commit", "-q", "-m", "chore: fixture");
  output({ daemon: probe.start() });
  probe.checked("plugin", "install", fileURLToPath(new URL("./fixture/", import.meta.url)));
  probe.checked("plugin", "install", fileURLToPath(new URL("../../", import.meta.url)));
  await connect();
  await settings(false);
  await quota(95);

  let main;
  if (!selection.length || selection.some(id => ["D1", "D2", "D3"].includes(id))) {
    const run = await submit("main");
    const initial = async () => children(await list(), run.id);
    try {
      await scenario("D1", async () => {
        // The native agents of this scenario work in a checkout of their own: two coordinators never share one (the
        // product refuses that as claimed_by_other), and sharing it made this scenario race against the main root.
        const own = join(probe.cwd, "..", "d1-native");
        mkdirSync(own, { recursive: true });
        const ownGit = (...args) => execFileSync(git, ["-C", own, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { windowsHide: true });
        ownGit("init", "-q");
        writeFileSync(join(own, "README.md"), "fixture\n");
        ownGit("add", "README.md");
        ownGit("commit", "-q", "-m", "chore: fixture");
        const ordinary = await api.agents.create({ config: { provider: `${b}/${b}-model` }, cwd: own, prompt: "Ordinary fixture agent" });
        const automatic = await api.agents.create({
          config: { provider: `${b}/${b}-model` }, cwd: own, prompt: "[[delegation:inspect]]",
          clientMessageId: "d1-automatic", metadata: { "zelqio-flow.orchestration": { version: 1, mode: "automatic" } },
        });
        const child = (await until(initial, rows => rows.some(row => row.title === "reviewer"))).find(row => row.title === "reviewer");
        const logs = await until(trace, rows => [ordinary.id, automatic.id, child.current?.agentId].every(id => session(rows, id)));
        const rootSession = logs.find(row => row.kind === "prompt" && row.text === "[[delegation:main]]").sessionId;
        for (const [id, offered] of [[rootSession, names], [session(logs, automatic.id), names], [session(logs, ordinary.id), []], [session(logs, child.current.agentId), []]]) {
          assert.deepEqual(toolNames(logs, id), offered);
          assert.equal(logs.find(row => row.kind === "session.open" && row.sessionId === id)?.delegationGuidance, offered.length > 0);
        }
        return { coordinator: names.length, automatic: names.length, ordinary: 0, child: 0 };
      });
      await scenario("D2", async () => {
        const rows = labels(await until(initial, rows => rows.length === 4 && rows.some(row => row.title === "dependent")));
        assert.equal(rows["writer-one"].status, "running");
        // In a Git repository each writer has its own worktree, so independent writers run side by side; only the task that depends on another waits.
        assert.deepEqual([rows["writer-two"].status, rows.dependent.status], ["running", "queued"]);
        assert(rows["writer-two"].current && !rows.dependent.current);
        assert.notEqual(rows["writer-two"].gitPlan?.cwd, rows["writer-one"].gitPlan?.cwd);
        assert.deepEqual(rows.dependent.dependsOn, [rows["writer-one"].id]);
        assert(rows.reviewer.current);
        release("writer-one");
        const next = labels(await until(initial, rows => rows.filter(row => row.current).length === 4));
        assert.equal(next["writer-one"].status, "delivered");
        const deliveredAt = next["writer-one"].history.find(event => event.kind === "delivered").at;
        assert(next["writer-two"].current.startedAt < deliveredAt);
        assert(next.dependent.current.startedAt >= deliveredAt);
        release("writer-two");
        for (const row of Object.values(next)) {
          const inspected = probe.checked("agent", "inspect", row.current.agentId);
          assert.equal(inspected.ParentAgentId, run.current.agentId);
          assert.equal(row.current.provider, a);
          assert.equal(row.current.model, `${a}-model`);
          assert.equal(inspected.Provider, a);
          assert.equal(inspected.Model, `${a}-model`);
        }
        return { nativeChildren: 4, writerQueued: true, dependencyDeliveredFirst: true, model: `${a}/${a}-model` };
      });
    } finally {
      release("writer-one");
      release("writer-two");
    }
    await scenario("D3", async () => {
      main = await integrated(run);
      const wait = result(main.logs, "zelqio_wait", main.sessionId);
      const settled = wait.structuredContent.children;
      assert.deepEqual(settled.map(child => child.status), Array(4).fill("delivered"));
      assert(settled.every(child => child.result === `done by ${a}` && main.report.text.includes(child.title)));
      const status = result(main.logs, "zelqio_status", main.sessionId);
      assert.deepEqual(status.structuredContent.children.map(child => child.id).sort(), settled.map(child => child.id).sort());
      const rootTurns = main.logs.filter(row => row.kind === "agent.turn" && row.id === run.current.agentId);
      assert.deepEqual(rootTurns.map(row => row.outcome.kind), ["completed", "completed"]);
      assert.equal(main.report.turnId, rootTurns[1].turnId);
      return { waitResults: 4, reports: 1, coordinatorTurns: 2 };
    });
    if (!main) await integrated(run);
  }

  await scenario("D4", async () => {
    await settings(true);
    const run = await submit("fallback");
    const reassigned = await until(async () => labels(children(await list(), run.id)), rows => rows.limited?.status === "delivered");
    release("survivor");
    const { logs } = await integrated(run);
    const { limited, survivor } = labels(children(await list(), run.id));
    assert.equal(reassigned.limited.current.provider, b);
    assert.equal(limited.history.filter(event => event.kind === "reassigned").length, 1);
    assert.equal(limited.history.filter(event => event.kind === "exhausted").length, 1);
    assert.equal(limited.attempts, 2);
    assert.equal(survivor.attempts, 1);
    assert.equal(survivor.status, "delivered");
    const created = id => logs.filter(row => row.kind === "agent.create" && row.metadata["zelqio.run"] === id);
    assert.deepEqual(created(limited.id).map(row => row.provider), [a, b]);
    assert.equal(created(survivor.id).length, 1);
    assert(created(limited.id).every(row => row.parentAgentId === run.current.agentId));
    assert.equal(logs.find(row => row.kind === "agent.turn" && row.id === created(limited.id)[0].id)?.outcome.error.code, "usage_limit_exceeded");
    return { limitedAttempts: 2, otherChildrenCreated: 1, replacement: b };
  });

  await scenario("D5", async () => {
    await quota(95);
    // D4 left the provider suspended. The plugin reads usage at most every 30 s, so the restored quota is not visible to
    // routing until its next read: wait for it instead of racing the cache.
    await delay(31_000);
    await settings(false);
    const run = await submit("bound");
    const { logs, sessionId } = await integrated(run);
    const tasks = children(await list(), run.id);
    assert.equal(tasks.length, 8);
    assert(tasks.every(row => row.status === "delivered" && row.attempts === 1 && toolNames(logs, session(logs, row.current.agentId))?.length === 0));
    assert.match(result(logs, "ninth", sessionId).content[0].text, /at most 8/);
    assert(result(logs, "provider argument", sessionId).isError);
    return { accepted: 8, ninthRejected: true, providerArgumentRejected: true, childTools: 0 };
  });

  await scenario("D6", async () => {
    await quota(95);
    await settings(false);
    const run = await submit("cancel");
    const rows = labels(await until(async () => children(await list(), run.id), rows => rows.length === 3));
    assert.equal(rows["cancel-tool"].status, "cancelled");
    assert.equal(rows["cancel-writer"].status, "running");
    assert.equal(rows["cancel-queued"].status, "queued");
    assert.equal((await zelqio("runs.cancel", { id: run.id })).status, "cancelled");
    const stopped = children(await list(), run.id);
    assert(stopped.every(row => row.status === "cancelled"));
    assert.equal(stopped.find(row => row.title === "cancel-queued").attempts, 0);
    const sessions = Object.values(rows).filter(row => row.current).map(row => trace().find(log =>
      log.kind === "prompt" && log.turnId === `${row.id}-a1`)?.sessionId);
    assert(sessions.every(Boolean));
    await until(trace, logs => sessions.every(id => logs.some(row => ["session.interrupt", "session.close"].includes(row.kind) && row.sessionId === id)), 5000);
    release("cancel-tool");
    release("cancel-writer");
    await delay(700);
    assert(!trace().some(row => row.kind === "agent.turn" && stopped.some(child => child.current?.agentId === row.id)
      && row.outcome.kind === "completed"));
    return { toolCancelled: 1, cascadeCancelled: 2, nativeStopped: 2, queuedNeverStarted: true };
  });

  await scenario("D7", async () => {
    await quota(95);
    await settings(false);
    const run = await submit("restart");
    const rootAgent = run.current.agentId;
    await until(trace, logs => logs.some(row => row.kind === "agent.turn" && row.id === rootAgent && row.outcome.kind === "completed"));
    release("restart-child");
    const wait = await until(async () => children(await list(), run.id)[0], row => row?.status === "waiting_quota");
    assert.equal((await find(run.id)).status, "running");
    await client.close();
    client = undefined;
    probe.stop();
    output({ restart: probe.start() });
    await connect();
    await quota(0);
    const persisted = children(await list(), run.id)[0];
    assert.equal(persisted.status, "waiting_quota");
    assert.deepEqual(persisted.current, wait.current);
    assert.equal(persisted.attempts, 1);
    assert.equal((await find(run.id)).status, "running");
    // A resume needs a quota sample observed after the point fixed when the wait began (verifyAfter). The plugin reads
    // Paseo's usage at most every 30 s and never forces a refresh, so the harness forces fresh samples during the whole
    // wait and records what each side saw: Paseo's sample time, the plugin's fixed threshold and its next check time.
    // Checks that found no fresh sample back off (by design), so the deadline follows the plugin's current check time
    // plus its 30 s usage cache, within a hard bound.
    const samples = [];
    const started = Date.now();
    for (;;) {
      const row = await find(wait.id);
      if (row.status !== "waiting_quota") break;
      const deadline = Math.min(started + 8 * 60_000, Math.max(started + 90_000, (row.resumeAt ?? 0) + 45_000));
      assert(Date.now() < deadline, JSON.stringify({ samples: samples.slice(-6), row }));
      const fetchedAt = await quota(95);
      const sample = { fetchedAt, verifyAfter: row.verifyAfter ?? null, resumeAt: row.resumeAt, unverifiedChecks: row.unverifiedChecks ?? 0,
        observedAfterThreshold: fetchedAt ? Date.parse(fetchedAt) >= (row.verifyAfter ?? row.resumeAt ?? 0) : null };
      // Keep the record small: one entry per change of the plugin's check time or counter.
      const last = samples.at(-1);
      if (!last || last.resumeAt !== sample.resumeAt || last.unverifiedChecks !== sample.unverifiedChecks) samples.push(sample);
      // The plugin sees a sample at its next usage read (at most 30 s later): keep sampling until a check resumes the run.
      await delay(250);
    }
    output({ d7Sampling: samples });
    const { logs } = await integrated(run);
    const child = await find(wait.id);
    assert.equal(child.status, "delivered");
    assert.deepEqual(child.current, wait.current);
    const resumes = prompts(logs, child.current.agentId).filter(row => row.text.startsWith(resumeText));
    assert.equal(resumes.length, 1);
    assert(logs.some(row => row.kind === "session.open" && row.sessionId === resumes[0].sessionId && row.restored));
    return { firstTrigger: "zelqio.runs.list", restored: true, sameChild: true, resumePrompts: 1, reports: 1 };
  });
  // A coordinator's checkout must be able to host work, as a real project's is: a repository with one commit.
  const repository = join(probe.cwd, "native-root");
  mkdirSync(repository, { recursive: true });
  const gitIn = (...args) => execFileSync(git, ["-C", repository, "-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", ...args], { windowsHide: true });
  gitIn("init", "-q");
  writeFileSync(join(repository, "README.md"), "fixture\n");
  gitIn("add", "README.md");
  gitIn("commit", "-q", "-m", "chore: fixture");
  const automaticMetadata = { "zelqio-flow.orchestration": { version: 1, mode: "automatic" } };
  const nativeAgent = async id => (await api.agents.ref(id).refresh()).agent;
  const authorities = (logs, sessionId) => logs.filter(row => row.kind === "tool.result" && row.label === "zelqio_authority" && row.sessionId === sessionId);

  // The native path the Composer takes: Automatic metadata at creation, nothing else. The root must get its own run,
  // lease and epoch, the tools, an authoritative verdict, the stamped run id and one delegated task — for every turn.
  await scenario("D8", async () => {
    await quota(95);
    await settings(true);
    const created = await api.agents.create({
      config: { provider: `${b}/${b}-model` }, cwd: repository, prompt: "[[delegation:authority]]",
      clientMessageId: "d8-native-root", metadata: automaticMetadata,
    });
    const root = await nativeAgent(created.id);
    // Automatic never moves the session to another provider: its permissions cannot be shown to carry over.
    assert.equal(root.provider, b, JSON.stringify(root.metadata));
    const adopted = await until(list, rows => rows.some(row => row.current?.agentId === created.id));
    const first = adopted.find(row => row.current?.agentId === created.id);
    assert.equal(first.parentRunId, null);
    assert.equal(first.lease?.epoch, 1);
    let logs = await until(trace, rows => authorities(rows, session(rows, created.id)).length === 1 && rows.some(row => row.kind === "tool.result" && row.label === "zelqio_status"));
    const sessionId = session(logs, created.id);
    assert.deepEqual(toolNames(logs, sessionId), names);
    const firstVerdict = authorities(logs, sessionId)[0].result.structuredContent;
    assert.equal(firstVerdict.verdict.status, "authoritative", JSON.stringify(firstVerdict));
    assert.equal(firstVerdict.run.id, first.id);
    assert.equal(firstVerdict.run.epoch, 1);
    assert.equal(children(await list(), first.id).length, 1);
    const finished = await until(() => find(first.id), row => terminal.has(row?.status));
    assert.equal(finished.status, "delivered");
    assert.equal((await nativeAgent(created.id)).metadata["zelqio.run"], first.id);
    const state1 = await zelqio("session.state", { runId: first.id });
    assert.equal(state1.status, "finished");

    // A later turn of the same conversation is a new run: the delivered one is never reopened.
    await api.agents.ref(created.id).send("[[delegation:authority]]", { messageId: "d8-second-turn" });
    logs = await until(trace, rows => authorities(rows, sessionId).length === 2 && rows.filter(row => row.kind === "tool.result" && row.label === "zelqio_status" && row.sessionId === sessionId).length === 2);
    const secondVerdict = authorities(logs, sessionId)[1].result.structuredContent;
    assert.equal(secondVerdict.verdict.status, "authoritative", JSON.stringify(secondVerdict));
    assert.notEqual(secondVerdict.run.id, first.id);
    assert.equal(secondVerdict.run.epoch, 1);
    const roots = (await list()).filter(row => row.current?.agentId === created.id);
    assert.equal(roots.length, 2);
    assert.equal(roots.find(row => row.id === first.id).status, "delivered");
    assert.equal(children(await list(), secondVerdict.run.id).length, 1);
    assert.equal((await nativeAgent(created.id)).metadata["zelqio.run"], secondVerdict.run.id);
    return { provider: b, runs: 2, verdicts: ["authoritative", "authoritative"], delegatedPerRun: 1, stamped: true };
  });

  // The owner switched Paseo tools off for the provider the person selected. Automatic must not move the session to
  // another provider (its permissions cannot be shown to carry over) and must not offer tools the daemon withholds.
  await scenario("D9", async () => {
    await quota(95);
    await settings(true);
    await api.config.patch({ providers: { [b]: { paseoTools: { enabled: false } } } });
    try {
      const created = await api.agents.create({
        config: { provider: `${b}/${b}-model` }, cwd: repository, prompt: "[[delegation:inspect]]",
        clientMessageId: "d9-tools-off", metadata: automaticMetadata,
      });
      const root = await nativeAgent(created.id);
      assert.equal(root.provider, b, JSON.stringify(root.metadata));
      assert.equal(root.metadata["zelqio-flow.routing"].status, "unrouted", JSON.stringify(root.metadata));
      assert.equal(root.metadata["zelqio-flow.routing"].reason, "no_coordination_tools");
      const logs = await until(trace, rows => session(rows, created.id) !== undefined);
      assert.deepEqual(toolNames(logs, session(logs, created.id)) ?? [], []);
    } finally {
      await api.config.patch({ providers: { [b]: { paseoTools: { enabled: true } } } });
    }
    return { provider: b, routed: false, tools: 0 };
  });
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
