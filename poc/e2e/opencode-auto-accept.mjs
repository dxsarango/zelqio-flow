import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { rolldown } from "rolldown";
import { isolate } from "./isolation.mjs";

// What switches OpenCode's Auto Accept on for an agent the plugin creates, and what the option the agent port sends does
// about it. Real daemon and real OpenCode, isolated; the model is a local stand-in, so nothing is consumed.
const [, , sandbox, runId, git, opencode, version = "0.20.3"] = process.argv;
assert(sandbox && runId && git && opencode,
  "Usage: node poc/e2e/opencode-auto-accept.mjs <sandbox> <run-id> <git.exe> <opencode.exe> [version]");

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

  const parent = await api.agents.create({ cwd: probe.cwd, title: "unattended parent", config: { provider: "opencode/fake/m1", options: { auto_accept: true } } });
  const snapshot = async id => (await api.agents.list({ filter: { includeBackground: true, includeInternal: true }, page: { limit: 100 } }))
    .entries.map(entry => entry.agent).find(agent => agent.id === id);
  const child = async (label, command, autoAccept, parentAgentId, provider = "opencode") => {
    const marker = join(probe.cwd, `${label}.txt`);
    const results = toolResults.length;
    const { id } = await port.create({ key: `${runId}-${label}`, provider, model: "fake/m1", cwd: probe.cwd, title: label,
      prompt: `RUN:${command} > ${label}.txt`, metadata: {}, ...(parentAgentId ? { parentAgentId } : {}), ...(autoAccept === false ? { autoAccept } : {}) });
    for (const deadline = Date.now() + 90_000; Date.now() < deadline; await new Promise(resolve => setTimeout(resolve, 500))) {
      const agent = await snapshot(id);
      const pending = agent?.pendingPermissions?.length ?? 0;
      if (pending || toolResults.length > results) {
        await new Promise(resolve => setTimeout(resolve, 2_000));
        const settled = await snapshot(id);
        const outcome = { label, pendingPermissions: settled.pendingPermissions?.length ?? 0, ran: existsSync(marker),
          parent: settled.labels?.["paseo.parent-agent-id"] ?? null, toolResult: toolResults.slice(results).join(" ").slice(0, 90),
          autoAccept: settled.features?.find(feature => feature.id === "auto_accept")?.value ?? settled.providerOptions?.auto_accept ?? null };
        console.log(JSON.stringify(outcome));
        return outcome;
      }
    }
    throw new Error(`${label}: neither a permission request nor a tool result`);
  };

  // Without any configured default, an unattended parent does not pass Auto Accept to an agent created through the SDK.
  const unattendedParent = await child("child-of-unattended", "echo ran", undefined, parent.id);
  assert.equal(unattendedParent.parent, parent.id, "the child is linked to the unattended parent");
  assert.deepEqual([unattendedParent.ran, unattendedParent.pendingPermissions], [false, 1], "the SDK path does not inherit Auto Accept");

  // The owner's configured provider option is merged into every creation, and the creation's own value wins.
  await client.close(); client = undefined;
  probe.stop();
  probe.checked("daemon", "config", "set", "agents.providers", JSON.stringify({
    opencode: { options: { auto_accept: true } },
    "my-opencode": { extends: "opencode", label: "My OpenCode", options: { auto_accept: true } },
  }));
  probe.start();
  ({ client, api } = await probe.connect());
  const byDefault = await child("configured-default", "echo ran");
  const explicit = await child("explicit-off", "echo ran", false);
  const customByDefault = await child("custom-default", "echo ran", undefined, undefined, "my-opencode");
  const customExplicit = await child("custom-off", "echo ran", false, undefined, "my-opencode");
  const denied = await child("denied", "echo denied", false);
  assert.deepEqual([customByDefault.ran, customByDefault.pendingPermissions], [true, 0], "a custom OpenCode provider takes its configured default");
  assert.deepEqual([customExplicit.ran, customExplicit.pendingPermissions], [false, 1], "and the port switches it off there too");
  assert.deepEqual([byDefault.ran, byDefault.pendingPermissions], [true, 0], "a configured default approves by itself");
  assert.deepEqual([explicit.ran, explicit.pendingPermissions], [false, 1], "with the option, the request waits for a person");
  assert.deepEqual([denied.ran, denied.pendingPermissions], [false, 0], "an owner's deny stays a deny");
  assert.match(denied.toolResult, /rule|denied|permission/i, "the tool call was refused by the rule, not by another error");
  console.log(JSON.stringify({ version, scenario: "opencode-auto-accept", verdict: "PASS" }));
} finally {
  model.closeAllConnections();
  model.close();
  try { if (client) await client.close(); } finally { try { probe.stop(); } finally { probe.verifyCleanup(); } }
}
