import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributeCoordinateHere, coordinateHere } from "../client/coordinate-here";
import contribute from "../index.server";
import { coordinationProjects, coordinationWorkspace } from "../server/coordination-projects";
import { coordinationOptionsRpc } from "../shared/coordination";
import { runsSubmitRpc } from "../shared/runs";
import { zelqioSettings } from "../shared/settings";
import { createMockServer } from "./mock-sdk";

const entries = [
  { id: "ws-main", workspaceDirectory: "/work/repo", projectRootPath: "/work/repo", projectDisplayName: "repo" },
  { id: "ws-topic", workspaceDirectory: "/work/trees/topic", projectRootPath: "/work/repo", projectDisplayName: "repo" },
];

describe("the workspace a coordination starts from", () => {
  it("takes the directory and the project from Paseo, so a workspace keeps its project's settings", () => {
    expect(coordinationWorkspace(entries, "ws-topic")).toEqual({ cwd: "/work/trees/topic", key: coordinationProjects(entries)[0]!.key });
    expect(coordinationWorkspace(entries, "ws-gone")).toBeUndefined();
    expect(coordinationWorkspace([{ id: "ws-old", projectRootPath: "/work/repo" }], "ws-old")).toBeUndefined();
  });

  describe("on the server", () => {
    let folder: string;
    let cleanup: (() => void) | undefined;

    beforeEach(async () => {
      folder = await mkdtemp(join(tmpdir(), "zelqio-here-"));
      vi.stubEnv("ZELQIO_FLOW_HOME", join(folder, "state"));
    });
    afterEach(async () => {
      cleanup?.();
      vi.unstubAllEnvs();
      await rm(folder, { recursive: true, force: true });
    });

    const start = () => {
      const values = zelqioSettings.parse({});
      const mock = createMockServer({ paseo: { workspaces: { list: async () => ({ entries }) } } as never }, id =>
        id === "general" ? { status: "ready", revision: "1", values } : { status: "invalid", revision: "0" });
      cleanup = contribute(mock.server) as () => void;
      return mock;
    };

    it.each([
      ["a workspace Paseo does not list", "ws-gone", "/work/trees/topic"],
      ["a directory that is not that workspace's", "ws-topic", "/work/elsewhere"],
      ["the project root in place of the workspace", "ws-topic", "/work/repo"],
    ])("refuses %s", async (_name, workspaceId, cwd) => {
      const result = await start().call(runsSubmitRpc, { prompt: "Check it.", cwd, workspaceId, role: "orchestrator", capability: "coordinate" });
      expect(result).toMatchObject({ ok: false, error: { code: "invalid_input" } });
    });

    it("previews nothing for a workspace Paseo does not list", async () => {
      expect(await start().call(coordinationOptionsRpc, { workspaceId: "ws-gone" })).toMatchObject({ ok: false, error: { code: "not_found" } });
    });
  });

  it("offers a header button per open workspace and one Command Center action, and removes them all", async () => {
    const opened: unknown[] = [];
    const buttons = new Map<string, () => void>();
    const removed: string[] = [];
    let update: (event: unknown) => void = () => {};
    let run: (context: unknown) => void = () => {};
    const release = vi.fn(async () => {});
    const client = {
      addAction: (action: { run: typeof run }) => { run = action.run; return () => removed.push("action"); },
      addCommandCenterItem: () => () => removed.push("item"),
      addHeaderButton: ({ workspaceId, button }: { workspaceId: string; button: { behavior: { onPress(): void } } }) => {
        buttons.set(workspaceId, button.behavior.onPress);
        return { update: () => {}, remove: () => buttons.delete(workspaceId) };
      },
      openScreen: (input: unknown) => opened.push(input),
      paseo: { workspaces: {
        subscribe: (handler: typeof update) => { update = handler; return () => removed.push("listener"); },
        list: async () => ({ entries, subscription: { release } }),
      } },
    };
    const remove = contributeCoordinateHere(client as never);
    // Removed before the first listing arrives: that listing does not bring it back.
    update({ kind: "remove", id: "ws-main" });
    await vi.waitFor(() => expect([...buttons.keys()]).toEqual(["ws-topic"]));
    update({ kind: "upsert", workspace: { id: "ws-main" } });
    await vi.waitFor(() => expect([...buttons.keys()].sort()).toEqual(["ws-main", "ws-topic"]));
    update({ kind: "upsert", workspace: { id: "ws-new" } });
    update({ kind: "remove", id: "ws-main" });
    expect([...buttons.keys()].sort()).toEqual(["ws-new", "ws-topic"]);
    buttons.get("ws-new")!();
    run({ workspace: { id: "ws-topic" }, openScreen: (input: unknown) => opened.push(input) });
    expect(opened).toMatchObject([{ screenId: "status", params: { coordinate: "ws-new" } }, { screenId: "status", params: { coordinate: "ws-topic" } }]);
    expect(coordinateHere("a", 1).params).not.toEqual(coordinateHere("a", 2).params);
    remove();
    await vi.waitFor(() => expect(release).toHaveBeenCalled());
    expect(buttons.size).toBe(0);
    expect(removed.sort()).toEqual(["action", "item", "listener"]);
  });
});
