import type { PaseoAgentQueueHandle, PaseoApi } from "@getpaseo/client";
import { relative, isAbsolute, sep } from "node:path";
import { ZelqioError } from "../shared/errors";
import { standInSession, type AgentPort, type AgentSnapshot } from "./run-manager";

type TimelineEntry = { item?: { type?: string; text?: string; name?: string } };

const AGENT_OUTPUT = new Set(["assistant_message", "reasoning", "tool_call"]);

function entriesOf(payload: unknown): TimelineEntry[] {
  const entries = (payload as { entries?: unknown } | null)?.entries;
  return Array.isArray(entries) ? (entries as TimelineEntry[]) : [];
}

/** Adapts the native Paseo SDK to what the run manager needs. Nothing here changes accounts, billing or permissions. */

export function paseoAgentPort(api: () => PaseoApi): AgentPort {
  return {
    async create(input) {
      // Paseo needs a provider and a model: asking for an agent without one is an invalid call, whatever the provider.
      if (!input.provider.trim() || !input.model.trim()) throw Object.assign(new Error("An agent needs a provider and a model."), { name: "DaemonRpcError" });
      const options = {
        idempotencyKey: input.key,
        config: {
          provider: `${input.provider}/${input.model}`,
          ...(input.thinkingOptionId ? { thinkingOptionId: input.thinkingOptionId } : {}),
          ...(input.modeId ? { modeId: input.modeId } : {}),
          ...(input.autoAccept === false ? { options: { auto_accept: false } } : {}),
        },
        prompt: input.prompt,
        clientMessageId: input.key,
        autoArchive: false,
        title: input.title,
        metadata: input.metadata,
        ...(input.parentAgentId ? { parent: input.parentAgentId } : {}),
      };
      const handle = input.workspaceId
        ? await api().workspaces.ref(input.workspaceId).agents.create(options)
        : await api().agents.create({ ...options, cwd: input.cwd });
      return { id: handle.id };
    },

    async messageEvidence(agentId, messageId) {
      // The whole history (limit 0): a missing message only means something when nothing was left out of the read.
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 0 });
      const entries = entriesOf(page) as { turnId?: string; item?: { type?: string; messageId?: string; clientMessageId?: string } }[];
      const users = entries.filter(entry => entry.item?.type === "user_message");
      const index = users.findIndex(({ item }) => item!.clientMessageId === messageId || item!.messageId === messageId);
      if (index >= 0) {
        if (index < users.length - 1) return "superseded";
        // The prompt alone proves nothing: Paseo also records one whose turn was rejected or stopped while starting.
        const { turnId } = users[index]!;
        return turnId && entries.some(entry => entry.turnId === turnId && AGENT_OUTPUT.has(entry.item?.type ?? "")) ? "latest" : "unknown";
      }
      // Missing means never sent only when the read is whole and still carries the identifiers Zelqio gives: a
      // reloaded history can restore a prompt under the provider's own identifier only.
      const run = messageId.replace(/-[acr]\d+$/, "");
      const last = users.at(-1)?.item?.clientMessageId;
      return (page as { hasOlder?: boolean }).hasOlder === false && last?.startsWith(`${run}-`) ? "absent" : "unknown";
    },

    async createWorktree(input) {
      const workspace = await api().workspaces.create({
        idempotencyKey: input.key,
        title: input.branch,
        source: {
          // Cut from the exact commit the plan recorded, not from a branch name: since Paseo 0.20.0 a bare name
          // resolves to its remote branch first, and a local branch can move after planning. Paseo accepts a full
          // commit ID as the base; attach still refuses any worktree whose HEAD is not baseSha.
          kind: "worktree", action: "branch-off", cwd: input.source, baseBranch: input.baseSha,
          refName: input.baseSha, branchName: input.branch, worktreeSlug: input.key,
        },
      });
      const cwd = workspace.directory ?? (await workspace.refresh())?.workspaceDirectory;
      if (!cwd) throw new Error("Paseo did not return a worktree directory.");
      return { cwd, workspaceId: workspace.id };
    },

    async worktreeInactive(workspaceId, cwd, owners) {
      const terminals = await api().workspaces.ref(workspaceId).terminals.list();
      if (terminals.entries.length > 0) return false;
      let cursor: string | undefined;
      do {
        const result = await api().agents.list({
          filter: { includeBackground: true, includeInternal: true }, page: { limit: 100, cursor },
        });
        for (const { agent } of result.entries) {
          const location = relative(cwd, agent.cwd);
          const sameWorktree = agent.workspaceId === workspaceId ||
            (!isAbsolute(location) && location !== ".." && !location.startsWith(".." + sep));
          if (!sameWorktree) continue;
          if (agent.activeTurn || agent.waitingOn || agent.pendingPermissions?.length || agent.status === "running" || agent.status === "initializing" ||
              (!owners.includes(agent.id) && agent.status !== "closed")) return false;
        }
        if (!result.pageInfo.hasMore) return true;
        const next = result.pageInfo.nextCursor;
        if (!next || next === cursor) return false;
        cursor = next;
      } while (cursor);
      return false;
    },

    async snapshot(agentId): Promise<AgentSnapshot | null> {
      const result = await api().agents.ref(agentId).refresh();
      const agent = result?.agent;
      if (!agent) return null;
      return {
        id: agentId,
        provider: typeof agent.provider === "string" && agent.provider ? agent.provider : undefined,
        model: typeof agent.model === "string" && agent.model ? agent.model : undefined,
        // A provider without persistence has no session id: the agent id stands in, so only a provider change is detectable.
        sessionId: typeof agent.persistence?.sessionId === "string" && agent.persistence.sessionId ? agent.persistence.sessionId : standInSession(agentId),
        status: agent.status,
        // Paseo waits on work the agent started, which wakes it again: without a turn it has still not finished.
        ...(agent.waitingOn ? { waiting: true } : {}),
        lastError: typeof agent.lastError === "string" && agent.lastError ? agent.lastError : null,
        pendingPermissions: agent.pendingPermissions?.length ?? 0,
        archived: Boolean(agent.archivedAt),
        restorable: Boolean(agent.persistence) && !agent.providerUnavailable,
        lastUserMessageAt: typeof agent.lastUserMessageAt === "string" ? Date.parse(agent.lastUserMessageAt) || null : null,
        updatedAt: typeof agent.updatedAt === "string" ? Date.parse(agent.updatedAt) || null : null,
        turnStartedAt: typeof agent.activeTurn?.startedAt === "string" ? Date.parse(agent.activeTurn.startedAt) || null : null,
      };
    },

    async queue(agentId) {
      // `queue` exists on the handle from SDK 0.19 and works on hosts from 0.18.2; an older runtime lacks it or rejects.
      const queue: PaseoAgentQueueHandle | undefined = api().agents.ref(agentId).queue;
      if (!queue) return null;
      try {
        const state = await queue.list({ timeout: 5_000 });
        return { depth: state.items.length, held: state.held };
      } catch {
        return null;
      }
    },

    async reopen(agentId) {
      await api().agents.ref(agentId).reload();
    },

    async send(agentId, text, messageId) {
      await api().agents.ref(agentId).send(text, { messageId });
    },

    async stop(agentId) {
      const handle = api().agents.ref(agentId);
      const observe = async () => {
        const agent = (await handle.refresh())?.agent;
        if (!agent) throw new ZelqioError("unavailable", "Paseo could not confirm the state of the native agent.");
        const background = agent.backgroundWork?.runningCount ?? agent.backgroundWork?.count ?? 0;
        return { turn: Boolean(agent.activeTurn) || agent.status === "running" || agent.status === "initializing", background: background > 0, waiting: Boolean(agent.waitingOn) };
      };
      let state = await observe();
      if (!state.turn && !state.background && !state.waiting) return;
      if (state.turn || state.background) {
        await handle.reload();
        state = await observe();
      }
      const refused: string[] = [];
      if (state.background) {
        // Work the daemon owns, such as a pull request watch, survives a reload and is stopped item by item.
        // Heartbeats are left alone: they do not count as running work, and stopping one deletes the person's schedule.
        for (const item of (await handle.backgroundWork.list()).filter(item => item.kind !== "heartbeat")) {
          if (!item.canStop) refused.push(item.kind);
          else await handle.backgroundWork.stop(item).catch(() => { refused.push(item.kind); });
        }
        state = await observe();
      }
      if (state.turn) throw new ZelqioError("unavailable", "Paseo still reports an active turn.");
      if (state.background) {
        throw new ZelqioError("unavailable", `Paseo still reports background work of the agent${refused.length ? ` (${[...new Set(refused)].join(", ")})` : ""}.`);
      }
      // The agents it awaits are separate sessions that cannot be withdrawn here, and their notice would start it again.
      if (state.waiting) throw new ZelqioError("unavailable", "The agent still awaits other agents. Stop them or archive it in Paseo.");
    },

    async lastReply(agentId) {
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 40 });
      const replies = entriesOf(page).map(entry => entry.item).filter(item => item?.type === "assistant_message" && item.text);
      return replies.length ? (replies[replies.length - 1]?.text ?? null) : null;
    },

    async failedTools(agentId) {
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 80 });
      const items = entriesOf(page).map(entry => entry.item as { type?: string; name?: string; status?: string } | undefined);
      const start = items.map(item => item?.type).lastIndexOf("user_message");
      const last = new Map<string, string | undefined>();
      for (const item of items.slice(start + 1)) {
        if (item?.type === "tool_call" && item.name && /zelqio_/.test(item.name)) last.set(item.name, item.status);
      }
      return [...last].filter(([, status]) => status === "failed").map(([name]) => name.replace(/^mcp__[^_]*__/, ""));
    },

    async usedTools(agentId) {
      try {
        const limit = 200;
        const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit });
        const items = entriesOf(page).map(entry => entry.item);
        const used = items.some(item => item?.type === "tool_call" && typeof item.name === "string" && /zelqio_/.test(item.name));
        // A call is proof. Its absence is only proof when the read holds the whole history: an empty read says nothing, and a
        // full window may have pushed an early call out.
        if (used) return true;
        return items.length === 0 || items.length >= limit ? null : false;
      } catch {
        return null;
      }
    },

    async firstUserMessage(agentId) {
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200 });
      const first = entriesOf(page).map(entry => entry.item).find(item => item?.type === "user_message" && item.text);
      return first?.text ?? null;
    },

    async recentActivity(agentId) {
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 40 });
      const lines: string[] = [];
      for (const entry of entriesOf(page)) {
        const item = entry.item;
        if (!item) continue;
        if (item.type === "assistant_message" && item.text) lines.push(`assistant: ${item.text}`);
        else if (item.type === "user_message" && item.text) lines.push(`user: ${item.text}`);
      }
      return lines.join("\n").slice(-4000);
    },
  };
}
