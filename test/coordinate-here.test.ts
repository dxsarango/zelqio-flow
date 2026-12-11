import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contributeCoordinateHere, coordinateHere } from "../client/coordinate-here";
import contribute from "../index.server";
import { coordinationProjects, coordinationWorkspace, type CoordinationWorkspaceEntry } from "../server/coordination-projects";
import { GitDelivery } from "../server/git-delivery";
import { VersionedStore } from "../server/store";
import { coordinationOptionsRpc } from "../shared/coordination";
import { normalizeProjectKey } from "../shared/project-key";
import { runRecord, runsState, runsSubmitRpc } from "../shared/runs";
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

    const start = (listed: CoordinationWorkspaceEntry[] = entries) => {
      const values = zelqioSettings.parse({});
      const createAgent = vi.fn();
      const createWorktree = vi.fn();
      const mock = createMockServer({ paseo: {
        workspaces: { list: async () => ({ entries: listed }), create: createWorktree },
        agents: { create: createAgent },
        providers: { snapshot: async () => ({ entries: [], generatedAt: new Date().toISOString() }), listUsage: async () => null },
      } as never }, id =>
        id === "general" ? { status: "ready", revision: "1", values } : { status: "invalid", revision: "0" });
      cleanup = contribute(mock.server) as () => void;
      return { ...mock, createAgent, createWorktree };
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

    it("checks the workspace again on submit and recovers only a verified original project", async () => {
      const repo = join(folder, "repo");
      const tree = join(folder, "tree");
      const plain = join(folder, "plain");
      const broken = join(folder, "broken");
      const missing = join(folder, "missing");
      await Promise.all([repo, plain, broken].map(path => mkdir(path)));
      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, stdio: "pipe" });
      git("init", "-b", "main");
      git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "--allow-empty", "-m", "initial");
      git("worktree", "add", "-b", "topic", tree);
      const key = normalizeProjectKey(repo);
      const state = join(folder, "state");
      const plan = await new GitDelivery(state).plan(repo, { id: "run-topic", title: "Topic", capability: "coordinate" });
      const listed = [
        { id: "root", workspaceDirectory: repo, projectRootPath: repo, projectKind: "git", workspaceKind: "checkout" },
        { id: "tree", workspaceDirectory: tree, projectRootPath: repo, projectKind: "git", workspaceKind: "worktree" },
        { id: "plain", workspaceDirectory: plain, projectRootPath: plain, projectKind: "non_git", workspaceKind: "directory" },
        { id: "missing", workspaceDirectory: missing, projectRootPath: missing },
        { id: "broken", workspaceDirectory: broken, projectRootPath: repo, workspaceKind: "worktree" },
      ];
      const mock = start(listed);
      const preview = (workspaceId: string) => mock.call(coordinationOptionsRpc, { workspaceId });
      const expectLocation = async (id: string, workspace: string) => {
        expect(await preview(id)).toMatchObject({ ok: true, data: { selected: { preview: { workspace } } } });
      };
      await expectLocation("root", "worktree");
      await expectLocation("tree", "managed");
      await expectLocation("plain", "directory");
      await expectLocation("missing", "inaccessible");
      await expectLocation("broken", "unverifiable");
      const request = { prompt: "Check it.", cwd: tree, role: "orchestrator", capability: "coordinate" as const };
      expect(await mock.call(runsSubmitRpc, { ...request, cwd: missing, workspaceId: "missing" }))
        .toMatchObject({ ok: false, error: { code: "invalid_input", message: expect.stringContaining("inaccessible") } });

      git("worktree", "remove", tree);
      await mkdir(tree); // Windows can leave an empty directory behind once Git removes the registration.
      await expectLocation("tree", "unverifiable");
      for (const input of [{ ...request, workspaceId: "tree", base: null }, request]) {
        expect(await mock.call(runsSubmitRpc, input)).toMatchObject({ ok: false, error: { code: "invalid_input" } });
      }

      const now = Date.now();
      const store = new VersionedStore({ dir: state, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
      const retired = runRecord.parse({
        id: "run-topic", prompt: "Earlier coordination", role: "orchestrator", capability: "coordinate", cwd: repo, projectKey: key,
        gitPlan: { ...plan, cwd: tree, workspaceId: "tree" }, delivery: { state: "no_changes", retired: true },
        status: "delivered", complexity: null, current: null, attempts: 1, suspended: {}, resumeAt: null, pending: null,
        handledError: null, userBaseline: null, attention: false, result: null, error: null, history: [], createdAt: now, updatedAt: now,
      });
      await store.save({ runs: [retired] });
      expect(await preview("tree")).toMatchObject({ ok: true, data: { selected: { recoveryProject: key, preview: { workspace: "retired", base: null } } } });
      expect(await mock.call(runsSubmitRpc, request)).toMatchObject({ ok: false, error: { code: "invalid_input", message: expect.stringContaining("retired") } });
      const original = await mock.call(coordinationOptionsRpc, { projectKey: key });
      expect(original).toMatchObject({ ok: true, data: { selected: { cwd: repo, preview: { workspace: "worktree", base: { ref: "refs/heads/main" } } } } });

      await store.save({ runs: [{ ...retired, gitPlan: { ...retired.gitPlan!, repository: "different" } }] });
      const changed = await preview("tree");
      expect(changed).toMatchObject({ ok: true, data: { selected: { preview: { workspace: "retired" } } } });
      expect(changed.ok && changed.data.selected?.recoveryProject).toBeUndefined();
      expect(await mock.call(runsSubmitRpc, { ...request, cwd: plain, base: null })).toMatchObject({ ok: true });
      expect(mock.createAgent).not.toHaveBeenCalled();
      expect(mock.createWorktree).not.toHaveBeenCalled();
    }, 20_000);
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
