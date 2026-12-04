import { access, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contribute from "../index.server";
import { flowAvailabilityRpc, flowConnectionRpc, flowConnectRpc, flowProjectsRpc, flowRunsPageRpc } from "../shared/flow-snapshots";
import { zelqioSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

describe("Flow connection and passive projections", () => {
  let folder: string;
  let stateDir: string;
  let cleanup: (() => void) | undefined;

  beforeEach(async () => {
    folder = await mkdtemp(join(tmpdir(), "zelqio-flow-connection-"));
    stateDir = join(folder, "state");
    vi.stubEnv("ZELQIO_FLOW_HOME", stateDir);
  });

  afterEach(async () => {
    cleanup?.();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    await rm(folder, { recursive: true, force: true });
  });

  function start(input = {}) {
    const paseo = { workspaces: { list: async () => ({ entries: [] }) } } as never;
    const values = zelqioSettings.parse(input);
    const mock = createMockServer({ paseo }, id =>
      id === "general" ? { status: "ready", revision: "1", values } : { status: "invalid", revision: "0" });
    cleanup = contribute(mock.server) as () => void;
    return mock;
  }

  it("reads empty snapshots without creating storage", async () => {
    const mock = start();
    expect(await mock.call(flowConnectionRpc, {})).toMatchObject({ ok: true, data: { connected: false } });
    expect(await mock.call(flowRunsPageRpc, {})).toMatchObject({ ok: true, data: { items: [], total: 0 } });
    expect(await mock.call(flowProjectsRpc, {})).toMatchObject({ ok: true, data: { projects: [] } });
    await expect(access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("reports that an open Flow screen needs to reconnect after a fresh runtime starts", async () => {
    const mock = start();
    expect(await mock.call(flowConnectRpc, {})).toMatchObject({ ok: true, data: { connected: true } });
    expect(await mock.call(flowConnectionRpc, {})).toMatchObject({ ok: true, data: { connected: true } });
    cleanup?.();
    const restarted = start();
    expect(await restarted.call(flowConnectionRpc, {})).toMatchObject({ ok: true, data: { connected: false } });
    expect(await restarted.call(flowConnectRpc, {})).toMatchObject({ ok: true, data: { connected: true } });
    expect(await restarted.call(flowConnectionRpc, {})).toMatchObject({ ok: true, data: { connected: true } });
  });

  it("serves a readable backup without repairing it until Flow connects", async () => {
    await mkdir(stateDir);
    const main = join(stateDir, "runs.json");
    await writeFile(main, "corrupt");
    await writeFile(main + ".bak", JSON.stringify({ schemaVersion: 1, data: { runs: [] } }));
    const mock = start();
    expect(await mock.call(flowRunsPageRpc, {})).toMatchObject({ ok: true, data: { total: 0 } });
    expect(await readFile(main, "utf8")).toBe("corrupt");
    expect(await mock.call(flowConnectRpc, {})).toEqual({ ok: true, data: { connected: true } });
    expect(JSON.parse(await readFile(main, "utf8"))).toEqual({ schemaVersion: 1, data: { runs: [] } });
  });

  it("probes only the selected provider's configured local model without connecting the run loop", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(null, { status: 200 }));
    const mock = start({
      providers: {
        first: { use: "primary", funding: "local", models: ["allowed"],
          availability: { allowed: { probeUrl: "http://127.0.0.1:7070/models" }, other: { probeUrl: "http://127.0.0.1:7071/models" } } },
        second: { use: "auxiliary", funding: "local", availability: { other: { probeUrl: "http://127.0.0.1:7072/models" } } },
      },
    });
    expect(await mock.call(flowAvailabilityRpc, { provider: "first" })).toMatchObject({
      ok: true, data: { models: [{ provider: "first", model: "allowed", availability: "available" }] },
    });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith("http://127.0.0.1:7070/models", expect.objectContaining({ method: "GET" }));
    await expect(access(stateDir)).rejects.toMatchObject({ code: "ENOENT" });
  });
});
