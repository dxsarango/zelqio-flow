import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { rolldown } from "rolldown";
import { isolate } from "./isolation.mjs";

// What can narrow a worker's routine permission requests without widening them: OpenCode session rules sent as agent
// options and the daemon's ToolPolicy. Real daemon and real OpenCode, isolated; the model is a local stand-in.
const [, , sandbox, runId, git, opencode, version = "0.21.0"] = process.argv;
assert(sandbox && runId && git && opencode,
  "Usage: node poc/e2e/permission-policy.mjs <sandbox> <run-id> <git.exe> <opencode.exe> [version]");

// The stand-in asks for exactly the shell command named after "RUN:" in the prompt, then finishes.
const text = content => typeof content === "string" ? content : (content ?? []).map(part => part.text ?? "").join("");
const toolResults = [];
const offered = new Set();
const model = createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    const { messages = [], tools = [], stream } = JSON.parse(body || "{}");
    for (const tool of tools) offered.add(tool.function?.name);
    const last = messages.at(-1);
    if (last?.role === "tool") toolResults.push(text(last.content));
    const command = /RUN:([^\n"]+)/.exec(text(messages.findLast(message => message.role === "user")?.content))?.[1]?.trim();
    const shell = tools.map(tool => tool.function?.name).find(name => /^(bash|shell)$/.test(name ?? ""));
    const call = last?.role !== "tool" && command && shell
      ? { index: 0, id: "call_probe", type: "function", function: { name: shell, arguments: JSON.stringify({ command, description: "probe" }) } }
      : null;
    const base = { id: "probe", created: 0, model: "m1" };
    const finish = call ? "tool_calls" : "stop";
    if (!stream) {
      response.setHeader("content-type", "application/json");
      response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, finish_reason: finish,
        message: { role: "assistant", content: call ? null : "done", ...(call ? { tool_calls: [call] } : {}) } }] }));
      return;
    }
    response.setHeader("content-type", "text/event-stream");
    const send = (delta, reason) => response.write(`data: ${JSON.stringify({ ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`);
    send(call ? { role: "assistant", tool_calls: [call] } : { role: "assistant", content: "done" }, null);
    send({}, finish);
    response.end("data: [DONE]\n\n");
  });
});
await new Promise(resolve => model.listen(0, "127.0.0.1", resolve));

const probe = isolate(sandbox, runId, git, version, {
  extraPath: [dirname(opencode)],
  extraEnv: { OPENCODE_DISABLE_AUTOUPDATE: "1", OPENCODE_DISABLE_MODELS_FETCH: "1", OPENCODE_DISABLE_LSP_DOWNLOAD: "1" },
});
let client;
try {
  probe.initialize();
  const config = join(probe.profile, "config", "opencode");
  mkdirSync(config, { recursive: true });
  // The owner's side: shell asks, and one command is denied outright.
  writeFileSync(join(config, "opencode.json"), JSON.stringify({
    autoupdate: false, share: "disabled",
    provider: { fake: { npm: "@ai-sdk/openai-compatible", options: { baseURL: `http://127.0.0.1:${model.address().port}/v1`, apiKey: "unused" }, models: { m1: { name: "m1" } } } },
    permission: { bash: { "*": "ask", "echo denied*": "deny" } },
  }));
  // OpenCode loads a plugin (Paseo's bridge is one) only after the plugin SDK is installed in its config directory.
  // Left to the daemon's first server on an empty profile, that install did not finish within Paseo's provider check.
  writeFileSync(join(config, "package.json"), JSON.stringify({ dependencies: { "@opencode-ai/plugin": spawnSync(opencode, ["--version"], { cwd: probe.cwd, env: probe.env, encoding: "utf8", windowsHide: true }).stdout.trim() } }));
  const install = spawnSync(process.execPath, [join(dirname(process.execPath), "node_modules", "npm", "bin", "npm-cli.js"), "install", "--no-audit", "--no-fund", "--ignore-scripts"],
    { cwd: config, env: { ...probe.env, npm_config_cache: join(probe.profile, "npm-cache") }, encoding: "utf8", windowsHide: true, timeout: 600_000 });
  assert.equal(install.status, 0, install.stderr || String(install.error));
  const bundle = join(probe.cwd, "..", "agent-port.mjs");
  await (await rolldown({ input: "server/paseo-agent-port.ts", platform: "node" })).write({ file: bundle, format: "esm" });
  const { paseoAgentPort } = await import(pathToFileURL(bundle).href);
  console.log(JSON.stringify({ daemon: probe.start() }));
  let api; ({ client, api } = await probe.connect());
  const port = paseoAgentPort(() => api);

  const snapshot = async id => (await api.agents.list({ filter: { includeBackground: true, includeInternal: true }, page: { limit: 100 } }))
    .entries.map(entry => entry.agent).find(agent => agent.id === id);
  // One worker per case: auto_accept off, the case's session rules and policy, and the one command the stand-in runs.
  const worker = async (label, command, extras = {}, answer) => {
    const results = toolResults.length;
    const { id } = await api.agents.create({ cwd: probe.cwd, title: label, prompt: `RUN:${command}`,
      config: { provider: "opencode/fake/m1", options: { auto_accept: false, ...(extras.permission ? { permission: extras.permission } : {}) },
        ...(extras.toolPolicy ? { toolPolicy: extras.toolPolicy } : {}) } });
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 500))) {
      const agent = await snapshot(id);
      // A denied shell is not even offered to the model, so the turn ends without a tool call.
      if (agent?.status === "idle" && toolResults.length === results && !(agent.pendingPermissions?.length ?? 0) && Date.now() > deadline - 45_000) {
        const outcome = { label, pending: 0, requestName: null, ran: false, status: "idle", toolResult: "no shell call" };
        console.log(JSON.stringify(outcome));
        return outcome;
      }
      if ((agent?.pendingPermissions?.length ?? 0) || toolResults.length > results) {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        let settled = await snapshot(id);
        const pending = settled.pendingPermissions?.map(item => ({ name: item.name ?? item.request?.name, kind: item.kind ?? item.request?.kind })) ?? [];
        if (answer && pending.length) {
          const request = settled.pendingPermissions[0];
          console.log(JSON.stringify({ pendingShape: Object.keys(request), name: request.name ?? request.request?.name }));
          await api.agents.ref(id).respondToPermission({ requestId: request.id ?? request.request?.id,
            response: answer === "deny" ? { behavior: "deny", message: "Not now." } : { behavior: "allow" } });
          await new Promise(resolve => setTimeout(resolve, 3_000));
          settled = await snapshot(id);
        }
        const outcome = { label, pending: pending.length, requestName: pending[0]?.name ?? null, ran: toolResults.length > results && !/prevents you|rejected|refused|denied the permission/i.test(toolResults.slice(results).join(" ")),
          status: settled.status, toolResult: toolResults.slice(results).join(" ").replace(/\s+/g, " ").slice(0, 110) };
        console.log(JSON.stringify(outcome));
        return outcome;
      }
    }
    throw new Error(`${label}: neither a permission request nor a tool result`);
  };
  const expect = (outcome, ran, pending, why) => assert.deepEqual([outcome.ran, outcome.pending], [ran, pending], `${outcome.label}: ${why}`);

  // The owner's rule is "ask" for shell, and a deny for one command.
  expect(await worker("baseline", "echo ran"), false, 1, "an unlisted command asks");
  const exact = await worker("exact-allow", "echo ran", { permission: { bash: { "echo ran": "allow" } } });
  expect(exact, true, 0, "an exact session allow runs without asking");
  expect(await worker("exact-allow-other", "echo other", { permission: { bash: { "echo ran": "allow" } } }), false, 1, "a different command still asks");
  const wild = { permission: { bash: { "echo ran*": "allow" } } };
  expect(await worker("wildcard-args", "echo ran extra words", wild), true, 0, "a wildcard covers any arguments");
  await worker("wildcard-chain", "echo ran; echo second", wild);
  await worker("wildcard-subexpression", "echo ran $(echo injected)", wild);
  // Precedence: a session allow is written after the owner's rules and the last match wins.
  await worker("allow-over-owner-deny", "echo denied", { permission: { bash: { "echo denied*": "allow" } } });
  // Narrowing: a session deny answers at once, so the worker is told to use another way instead of waiting for a person.
  const guard = { permission: { bash: { "rg *": "deny", "Test-Path *": "deny" } } };
  const refused = await worker("deny-search-pattern", "rg foo", guard);
  expect(refused, false, 0, "a denied search command does not wait for a person");
  assert.match(refused.toolResult, /prevents you from using this specific tool call/);
  expect(await worker("deny-leaves-others-asking", "echo ran", guard), false, 1, "other commands keep asking");
  await worker("deny-in-chain", "echo ran; rg foo", guard);
  // The daemon's policy sees only what OpenCode still asks, and matches a tool by its name, not by arguments.
  await worker("policy-allow-bash", "echo ran", { toolPolicy: { preapproved: [{ kind: "tool", name: "bash" }] } });
  await worker("policy-allow-bash-denied-command", "echo denied", { toolPolicy: { preapproved: [{ kind: "tool", name: "bash" }] } });
  await worker("policy-deny-unmatched", "echo ran", { toolPolicy: { preapproved: [], unmatched: "deny", denyMessage: "Use read, glob or grep instead." } });
  // Each candidate command, the way a model usually writes it, plus the forms that could slip past.
  const candidates = { permission: { bash: Object.fromEntries(["rg", "grep", "Select-String", "findstr", "Test-Path", "Get-ChildItem"].map(name => [`${name} *`, "deny"])) } };
  let index = 0;
  for (const command of ["rg foo", "rg", "grep -r foo .", "Select-String -Path a.txt -Pattern foo", "findstr foo a.txt",
    "Test-Path node_modules", "Get-ChildItem", "Get-ChildItem -Recurse -Filter *.ts", "get-childitem", "select-string -Pattern x a.txt",
    "sls x a.txt", "gci", "ls", "dir", "echo ran | Select-String ran", "if (Test-Path a.txt) { echo yes }", "git grep foo", "npm run check"]) {
    const outcome = await worker(`candidate-${index++}`, command, candidates);
    const verdict = outcome.pending ? "asks" : /prevents you from using/.test(outcome.toolResult) ? "denied" : "runs";
    console.log(JSON.stringify({ candidate: command, verdict }));
  }
  const rejected = await worker("deny-message", "rg foo", candidates);
  console.log(JSON.stringify({ fullDenyMessage: toolResults.at(-1) }));
  console.log(JSON.stringify({ offeredTools: [...offered].filter(name => !name?.startsWith("paseo_")).sort() }));
  // The plugin's own path: read the configured entry, derive the rules, create the worker through the agent port.
  const policyBundle = join(probe.cwd, "..", "shell-policy.mjs");
  await (await rolldown({ input: "server/opencode-shell-policy.ts", platform: "node" })).write({ file: policyBundle, format: "esm" });
  const { shellDenyRules } = await import(pathToFileURL(policyBundle).href);
  const rules = shellDenyRules(await port.opencodeSettings());
  assert(rules, "nothing configured: the rules apply");
  const viaPort = async (label, command) => {
    const results = toolResults.length;
    const { id } = await port.create({ key: `${runId}-${label}`, provider: "opencode", model: "fake/m1", cwd: probe.cwd, title: label,
      prompt: `RUN:${command}`, metadata: {}, autoAccept: false, shellDeny: rules });
    for (const deadline = Date.now() + 60_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 500))) {
      const agent = await snapshot(id);
      if ((agent?.pendingPermissions?.length ?? 0) || toolResults.length > results)
        return { pending: agent.pendingPermissions?.length ?? 0, result: toolResults.slice(results).join(" ") };
    }
    throw new Error(`${label}: neither a permission request nor a tool result`);
  };
  const portDenied = await viaPort("port-denied", "rg foo");
  assert.equal(portDenied.pending, 0, "the plugin's own creation denies at once");
  assert.match(portDenied.result, /prevents you from using/);
  assert.equal((await viaPort("port-other", "echo ran")).pending, 1, "and everything else keeps asking");
  console.log(JSON.stringify({ viaPluginPort: "PASS" }));
  // What the plugin can read before creating an agent: the owner's configured provider options.
  const read = async () => (await api.config.get()).config?.providers?.opencode ?? null;
  console.log(JSON.stringify({ configuredBefore: await read() }));
  await client.close(); client = undefined;
  probe.stop();
  probe.checked("daemon", "config", "set", "agents.providers", JSON.stringify({ opencode: { options: { permission: { bash: "deny" } } } }));
  probe.start();
  ({ client, api } = await probe.connect());
  console.log(JSON.stringify({ configuredAfter: await read() }));
  assert.equal(shellDenyRules(await paseoAgentPort(() => api).opencodeSettings()), undefined, "an owner's string deny is never covered");
  // The hazard: an object sent over the owner's string replaces it, and their deny of every other command is lost.
  expect(await worker("owner-string-deny-kept", "echo ran"), false, 0, "the owner's configured deny holds");
  const replaced = await worker("owner-string-deny-replaced", "echo ran", candidates);
  console.log(JSON.stringify({ hazard: replaced.pending ? "the object replaced the owner's deny: the command now asks" : "owner's deny kept" }));
  // A person answers later: the pending request survives and the worker continues.
  await worker("answered-allow", "echo ran", {}, "allow");
  await worker("answered-deny", "echo ran", {}, "deny");
  console.log(JSON.stringify({ version, scenario: "permission-policy", verdict: "PASS" }));
} finally {
  model.closeAllConnections();
  model.close();
  try { if (client) await client.close(); } finally { try { probe.stop(); } finally { probe.verifyCleanup(); } }
}
