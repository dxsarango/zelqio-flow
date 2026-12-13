import type { PaseoApi } from "@getpaseo/client";
import { expect, it, vi } from "vitest";
import { paseoAgentPort } from "../server/paseo-agent-port";

it("uses a stable native message ID for the initial prompt so Paseo records it in the timeline", async () => {
  const create = vi.fn(async () => ({ id: "agent-1" }));
  const api = { agents: { create } } as unknown as PaseoApi;
  await paseoAgentPort(() => api).create({
    key: "run-1-a1", provider: "fixture-a", model: "fixture-model", cwd: "/fixture", title: "Title",
    prompt: "Original task", metadata: {},
  });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    idempotencyKey: "run-1-a1", clientMessageId: "run-1-a1", prompt: "Original task",
  }));
});

it("resumes through the source-less native send API with a stable message ID", async () => {
  const send = vi.fn(async (_text: string, options: { messageId: string; activeTurnBehavior?: string }) => {
    if (options.activeTurnBehavior === "queue") throw new Error("Queue needs an agent sender");
  });
  const ref = vi.fn(() => ({ send }));
  const api = { agents: { ref } } as unknown as PaseoApi;
  await paseoAgentPort(() => api).send("agent-1", "Continue", "run-1-r1");
  expect(ref).toHaveBeenCalledWith("agent-1");
  expect(send).toHaveBeenCalledWith("Continue", { messageId: "run-1-r1" });
});

it("exposes a closed agent's persistence without treating it as archived", async () => {
  const refresh = vi.fn(async () => ({
    agent: { status: "closed", persistence: { provider: "fixture-a" }, archivedAt: null },
  }));
  const api = { agents: { ref: () => ({ refresh }) } } as unknown as PaseoApi;
  const port = paseoAgentPort(() => api);
  expect(await port.snapshot("agent-1")).toMatchObject({ status: "closed", restorable: true, archived: false });
});

it.each([
  ["a coordination tool call", [{ item: { type: "tool_call", name: "mcp__paseo__zelqio_authority" } }], true],
  ["a timeline without one", [{ item: { type: "assistant_message", text: "done" } }, { item: { type: "tool_call", name: "Bash" } }], false],
  ["an empty read", [], null],
  ["a full window without one, which may have pushed an early call out", Array.from({ length: 200 }, () => ({ item: { type: "tool_call", name: "Read" } })), null],
  ["a full window that still holds one", [{ item: { type: "tool_call", name: "zelqio_delegate" } }, ...Array.from({ length: 199 }, () => ({ item: { type: "tool_call", name: "Read" } }))], true],
])("reports whether the timeline shows %s", async (_label, entries, expected) => {
  const refetch = vi.fn(async () => ({ entries }));
  const api = { agents: { ref: () => ({ timeline: { refetch } }) } } as unknown as PaseoApi;
  expect(await paseoAgentPort(() => api).usedTools?.("agent-1")).toBe(expected);
});

it("cannot tell from a timeline that cannot be read", async () => {
  const api = { agents: { ref: () => ({ timeline: { refetch: vi.fn(async () => { throw new Error("down"); }) } }) } } as unknown as PaseoApi;
  expect(await paseoAgentPort(() => api).usedTools?.("agent-1")).toBeNull();
});

it("stops the live turn without reopening an idle or closed session", async () => {
  const refresh = vi.fn()
    .mockResolvedValueOnce({ agent: { status: "idle", activeTurn: { turnId: "live" } } })
    .mockResolvedValueOnce({ agent: { status: "idle" } })
    .mockResolvedValueOnce({ agent: { status: "idle" } })
    .mockResolvedValueOnce({ agent: { status: "closed" } });
  const reload = vi.fn(async () => null);
  const api = { agents: { ref: () => ({ refresh, reload }) } } as unknown as PaseoApi;
  const port = paseoAgentPort(() => api);
  for (const id of ["running-agent", "idle-agent", "closed-agent"]) await port.stop(id);
  expect(reload).toHaveBeenCalledTimes(1);
});

it("rejects a stop when Paseo still reports an active turn after reload", async () => {
  const refresh = vi.fn(async () => ({ agent: { status: "running" } }));
  const reload = vi.fn(async () => null);
  const api = { agents: { ref: () => ({ refresh, reload }) } } as unknown as PaseoApi;
  await expect(paseoAgentPort(() => api).stop("running-agent")).rejects.toMatchObject({ code: "unavailable" });
  expect(refresh).toHaveBeenCalledTimes(2);
});

it("keeps an unverified native stop pending when Paseo cannot observe the agent", async () => {
  const refresh = vi.fn(async () => null);
  const reload = vi.fn(async () => null);
  const api = { agents: { ref: () => ({ refresh, reload }) } } as unknown as PaseoApi;
  await expect(paseoAgentPort(() => api).stop("unverified-agent")).rejects.toMatchObject({ code: "unavailable" });
  expect(reload).not.toHaveBeenCalled();
});

it("never asks Paseo for an agent without a provider and a model", async () => {
  const create = vi.fn(async () => ({ id: "agent-1" }));
  const api = { agents: { create } } as unknown as PaseoApi;
  const port = paseoAgentPort(() => api);
  const base = { key: "run-1-a1", cwd: "/fixture", title: "Title", prompt: "Task", metadata: {} };
  await expect(port.create({ ...base, provider: "any-provider", model: "" })).rejects.toThrow(/provider and a model/);
  await expect(port.create({ ...base, provider: "any-provider", model: "  " })).rejects.toThrow(/provider and a model/);
  await expect(port.create({ ...base, provider: "", model: "m" })).rejects.toThrow(/provider and a model/);
  expect(create).not.toHaveBeenCalled();
});

it("sends Auto Accept only to switch it off", async () => {
  const configs: unknown[] = [];
  const create = async (options: { config: unknown }) => { configs.push(options.config); return { id: "agent-1" }; };
  const port = paseoAgentPort(() => ({ agents: { create } }) as unknown as PaseoApi);
  const base = { key: "run-1-a1", provider: "opencode", model: "m", cwd: "/fixture", title: "T", prompt: "P", metadata: {} };
  await port.create({ ...base, autoAccept: false });
  await port.create(base);
  expect(configs).toEqual([{ provider: "opencode/m", options: { auto_accept: false } }, { provider: "opencode/m" }]);
});

it("tells whether a sent message is in the whole timeline, by its identifier", async () => {
  let page: unknown;
  const refetch = vi.fn(async () => page);
  const port = paseoAgentPort(() => ({ agents: { ref: () => ({ timeline: { refetch } }) } }) as unknown as PaseoApi);
  const user = (clientMessageId: string | undefined, turnId?: string) => ({ turnId, item: { type: "user_message", text: "x", clientMessageId } });
  const reply = (turnId: string, type = "assistant_message") => ({ turnId, item: { type, text: "y" } });
  const evidence = (id: string) => port.messageEvidence!("a", id);
  page = { entries: [user("run-a1", "t1"), reply("t1"), user("run-r1", "t2"), reply("t2", "tool_call")], hasOlder: false };
  expect(await evidence("run-r1")).toBe("latest");
  expect(await evidence("run-a1")).toBe("superseded");
  expect(await evidence("run-r2")).toBe("absent");
  // Recorded without a turn (rejected), or with a turn the agent never wrote in (stopped while starting).
  page = { entries: [user("run-a1", "t1"), reply("t1"), user("run-r1")], hasOlder: false };
  expect(await evidence("run-r1")).toBe("unknown");
  page = { entries: [user("run-a1", "t1"), reply("t1"), user("run-r1", "t2"), { turnId: "t2", item: { type: "error" } }], hasOlder: false };
  expect(await evidence("run-r1")).toBe("unknown");
  // A reloaded history that restored the prompt under the provider's identifier only, or another run's message.
  page = { entries: [user("run-a1", "t1"), user(undefined)], hasOlder: false };
  expect(await evidence("run-r1")).toBe("unknown");
  page = { entries: [user("run-a1", "t1"), user("other-a1", "t2")], hasOlder: false };
  expect(await evidence("run-r1")).toBe("unknown");
  page = { entries: [user("run-a1")], hasOlder: true };
  expect(await evidence("run-r1")).toBe("unknown");
  page = { entries: [], hasOlder: false };
  expect(await evidence("run-r1")).toBe("unknown");
  expect(refetch).toHaveBeenCalledWith({ direction: "tail", limit: 0 });
});

it("reads the agent's native queue from the 0.19 handle", async () => {
  const list = vi.fn(async () => ({ held: true, items: [{ id: "m1" }, { id: "m2" }] }));
  const api = { agents: { ref: () => ({ queue: { list } }) } } as unknown as PaseoApi;
  expect(await paseoAgentPort(() => api).queue!("agent-1")).toEqual({ depth: 2, held: true });
  expect(list).toHaveBeenCalledWith({ timeout: 5_000 });
});

it("reports an unknown queue, never an empty one, when the runtime has no queue or the host refuses", async () => {
  const older = { agents: { ref: () => ({}) } } as unknown as PaseoApi;
  expect(await paseoAgentPort(() => older).queue!("agent-1")).toBeNull();
  const refused = { agents: { ref: () => ({ queue: { list: async () => { throw new Error("Update the host to view or manage an agent's message queue."); } } }) } } as unknown as PaseoApi;
  expect(await paseoAgentPort(() => refused).queue!("agent-1")).toBeNull();
});

it("reopens a closed session through the native reload", async () => {
  const reload = vi.fn(async () => null);
  const api = { agents: { ref: () => ({ reload }) } } as unknown as PaseoApi;
  await paseoAgentPort(() => api).reopen!("agent-1");
  expect(reload).toHaveBeenCalledTimes(1);
});

it("cuts a worktree from the exact base commit, never from a branch name", async () => {
  const create = vi.fn(async () => ({ id: "ws-1", directory: "/worktrees/run-1" }));
  const api = { workspaces: { create } } as unknown as PaseoApi;
  const plan = { repository: "/repo", source: "/repo", baseRef: "main", baseSha: "a".repeat(40), branch: "zelqio/run-1" };
  expect(await paseoAgentPort(() => api).createWorktree!({ ...plan, key: "run-1" })).toEqual({ cwd: "/worktrees/run-1", workspaceId: "ws-1" });
  expect(create).toHaveBeenCalledWith(expect.objectContaining({
    source: expect.objectContaining({ action: "branch-off", baseBranch: "a".repeat(40), refName: "a".repeat(40), branchName: "zelqio/run-1" }),
  }));
});

it("reports the wait separately from the native lifecycle, whatever that lifecycle is", async () => {
  const states: Array<{ status: string; waitingOn?: number }> = [{ status: "idle", waitingOn: 2 }, { status: "error", waitingOn: 1 }, { status: "idle" }];
  const api = { agents: { ref: () => ({ refresh: async () => ({ agent: states.shift() }) }) } } as unknown as PaseoApi;
  const port = paseoAgentPort(() => api);
  expect(await port.snapshot("agent-1")).toMatchObject({ status: "idle", waiting: true });
  expect(await port.snapshot("agent-1")).toMatchObject({ status: "error", waiting: true });
  expect((await port.snapshot("agent-1"))?.waiting).toBeUndefined();
});

it("keeps a worktree while its own agent still waits on work it started", async () => {
  const api = {
    workspaces: { ref: () => ({ terminals: { list: async () => ({ entries: [] }) } }) },
    agents: { list: async () => ({ entries: [{ agent: { id: "agent-1", cwd: "/wt", workspaceId: "ws-1", status: "idle", waitingOn: 1 } }], pageInfo: { hasMore: false } }) },
  } as unknown as PaseoApi;
  expect(await paseoAgentPort(() => api).worktreeInactive!("ws-1", "/wt", ["agent-1"])).toBe(false);
});

it("reloads an agent without a turn when its background work is still running", async () => {
  const refresh = vi.fn()
    .mockResolvedValueOnce({ agent: { status: "idle", waitingOn: 1, backgroundWork: { count: 1 } } })
    .mockResolvedValueOnce({ agent: { status: "idle" } });
  const reload = vi.fn(async () => null);
  const api = { agents: { ref: () => ({ refresh, reload }) } } as unknown as PaseoApi;
  await paseoAgentPort(() => api).stop("agent-1");
  expect(reload).toHaveBeenCalledTimes(1);
});

it("stops the work a reload leaves behind, and refuses the stop when Paseo keeps it running", async () => {
  const working = { agent: { status: "idle", backgroundWork: { count: 1 } } };
  const refresh = vi.fn()
    .mockResolvedValueOnce(working).mockResolvedValueOnce(working).mockResolvedValueOnce({ agent: { status: "idle" } });
  const watch = { id: "watch-1", kind: "monitor", description: null, startedAt: "2026-12-11T00:00:00Z", canStop: true, stopToken: "token" };
  const stopWork = vi.fn(async () => undefined);
  const heartbeat = { ...watch, id: "heartbeat-1", kind: "heartbeat" };
  const handle = { refresh, reload: vi.fn(async () => null), backgroundWork: { list: vi.fn(async () => [watch, heartbeat]), stop: stopWork } };
  await paseoAgentPort(() => ({ agents: { ref: () => handle } }) as unknown as PaseoApi).stop("agent-1");
  // A heartbeat is the person's schedule and does not count as running work: stopping it would delete it.
  expect(stopWork.mock.calls).toEqual([[watch]]);

  const stuck = { ...handle, refresh: vi.fn(async () => working), backgroundWork: { list: async () => [watch], stop: async () => { throw new Error("refused"); } } };
  await expect(paseoAgentPort(() => ({ agents: { ref: () => stuck } }) as unknown as PaseoApi).stop("agent-1"))
    .rejects.toThrow(/monitor/);
});

it("does not confirm the stop of an agent that still awaits other agents", async () => {
  const reload = vi.fn(async () => null);
  const api = { agents: { ref: () => ({ refresh: async () => ({ agent: { status: "idle", waitingOn: 1 } }), reload }) } } as unknown as PaseoApi;
  await expect(paseoAgentPort(() => api).stop("agent-1")).rejects.toThrow(/awaits other agents/);
  expect(reload).not.toHaveBeenCalled();
});
