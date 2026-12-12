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
const model = createServer((request, response) => {
  let body = "";
  request.on("data", chunk => { body += chunk; });
  request.on("end", () => {
    const { messages = [], tools = [], stream } = JSON.parse(body || "{}");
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
  // A person answers later: the pending request survives and the worker continues.
  await worker("answered-allow", "echo ran", {}, "allow");
  await worker("answered-deny", "echo ran", {}, "deny");
  console.log(JSON.stringify({ version, scenario: "permission-policy", verdict: "PASS" }));
} finally {
  model.closeAllConnections();
  model.close();
  try { if (client) await client.close(); } finally { try { probe.stop(); } finally { probe.verifyCleanup(); } }
}
