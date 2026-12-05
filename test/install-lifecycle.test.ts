import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import contribute from "../index.server";
import { powerStateRpc } from "../shared/power";
import { runsListRpc } from "../shared/runs";
import { zelqioSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

// Stores the plugin owns, as `<name>.json` in its state directory. Another plugin's, or the user's, files are never among them.
const stores = ["approval-requests", "attempts", "coordination-lease", "git-delivery-plans", "git-operation-intents", "local-policy-usage", "provider-exhaustion", "routing-decisions", "runs"];

async function snapshot(root: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const walk = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) await walk(path);
      else out.set(relative(root, path).replaceAll("\\", "/"), createHash("sha256").update(await readFile(path)).digest("hex"));
    }
  };
  await walk(root);
  return out;
}

describe("install, upgrade, rollback and uninstall of the plugin's own data", () => {
  let parent: string;
  let state: string;
  let cleanup: (() => void) | undefined;
  let previous: string | undefined;

  const start = () => {
    const values = zelqioSettings.parse({ power: { preventSleep: false } });
    const paseo = { workspaces: { list: async () => ({ entries: [] }) }, agents: { list: async () => ({ entries: [] }) } } as never;
    const mock = createMockServer({ paseo }, id => (id === "general" ? { status: "ready", revision: "1", values } : { status: "invalid", revision: "0", error: "mock" }));
    cleanup = contribute(mock.server) as () => void;
    return mock;
  };

  beforeEach(async () => {
    parent = await mkdtemp(join(tmpdir(), "zelqio-lifecycle-"));
    state = join(parent, "zelqio-state");
    previous = process.env.ZELQIO_FLOW_HOME;
    process.env.ZELQIO_FLOW_HOME = state;
  });
  afterEach(async () => {
    cleanup?.();
    cleanup = undefined;
    if (previous === undefined) delete process.env.ZELQIO_FLOW_HOME; else process.env.ZELQIO_FLOW_HOME = previous;
    await rm(parent, { recursive: true, force: true });
  });

  it("a clean install and a read-only session write nothing and leave neighbouring resources untouched", async () => {
    // Resources of other plugins and of the user live next to the state directory and, in one case, inside it.
    await mkdir(join(parent, "other-plugin"), { recursive: true });
    await writeFile(join(parent, "other-plugin", "settings.json"), '{"keep":true}');
    await writeFile(join(parent, "notes.txt"), "mine");
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "foreign.txt"), "not ours");
    const before = await snapshot(parent);

    const mock = start();
    await mock.call(runsListRpc, {});
    await mock.call(powerStateRpc, {});
    cleanup?.();
    cleanup = undefined;

    expect(await snapshot(parent)).toEqual(before);
  });

  it("rolling back to a version that cannot read newer data leaves every store byte for byte as it was", async () => {
    await mkdir(state, { recursive: true });
    for (const name of stores) await writeFile(join(state, `${name}.json`), JSON.stringify({ schemaVersion: 99, data: { from: "a newer version", name } }));
    await writeFile(join(state, "foreign.txt"), "not ours");
    const before = await snapshot(parent);

    const mock = start();
    const listed = await mock.call(runsListRpc, {}).catch(() => ({ ok: false }));
    await mock.call(powerStateRpc, {}).catch(() => undefined);
    expect(listed.ok).toBe(false); // The older version refuses the newer data instead of reading or rewriting it.
    cleanup?.();
    cleanup = undefined;

    const after = await snapshot(parent);
    expect(after).toEqual(before);
    expect([...after.keys()].some(name => name.includes(".corrupt-") || name.endsWith(".tmp"))).toBe(false);
  });

  it("an update that reads current data rewrites nothing, and removing the state directory is the whole uninstall", async () => {
    await writeFile(join(parent, "notes.txt"), "mine");
    const neighbours = await snapshot(parent);
    await mkdir(state, { recursive: true });
    await writeFile(join(state, "runs.json"), JSON.stringify({ schemaVersion: 1, data: { runs: [] } }));
    const installed = await snapshot(parent);

    const mock = start();
    expect(await mock.call(runsListRpc, {})).toMatchObject({ ok: true, data: { runs: [] } });
    cleanup?.();
    cleanup = undefined;
    expect(await snapshot(parent)).toEqual(installed);

    await rm(state, { recursive: true, force: true });
    expect(await snapshot(parent)).toEqual(neighbours);
    expect((await stat(parent)).isDirectory()).toBe(true);
  });
});
