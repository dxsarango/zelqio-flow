import type { PaseoAgentQueueHandle, PaseoApi } from "@getpaseo/client";
import { relative, isAbsolute, sep } from "node:path";
import { ZelqioError } from "../shared/errors";
import type { AgentPort, AgentSnapshot } from "./run-manager";

type TimelineEntry = { turnId?: string; item?: { type?: string; text?: string; name?: string } };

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

    async createWorktree(input) {
      const workspace = await api().workspaces.create({
        idempotencyKey: input.key,
        title: input.branch,
        source: {
          kind: "worktree", action: "branch-off", cwd: input.source, baseBranch: input.baseRef,
          refName: input.baseRef, branchName: input.branch, worktreeSlug: input.key,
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
          if (agent.activeTurn || agent.pendingPermissions?.length || agent.status === "running" || agent.status === "initializing" ||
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
        sessionId: typeof agent.persistence?.sessionId === "string" && agent.persistence.sessionId ? agent.persistence.sessionId : `agent:${agentId}`,
        activeTurnId: typeof agent.activeTurn?.turnId === "string" && agent.activeTurn.turnId ? agent.activeTurn.turnId : null,
        status: agent.status,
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
        return Boolean(agent.activeTurn) || agent.status === "running" || agent.status === "initializing";
      };
      if (await observe()) {
        await handle.reload();
        if (await observe()) throw new ZelqioError("unavailable", "Paseo still reports an active turn.");
      }
    },

    async lastReply(agentId, turnId) {
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: turnId ? 200 : 40 });
      const entries = entriesOf(page);
      // With a turn id only that turn's entries count. A timeline that cannot attribute the turn gives no reply at all:
      // an answer of another turn is never taken for this one.
      const scoped = turnId ? entries.filter(entry => entry.turnId === turnId) : entries;
      const replies = scoped.map(entry => entry.item).filter(item => item?.type === "assistant_message" && item.text);
      return replies.length ? (replies[replies.length - 1]?.text ?? null) : null;
    },

    async readTurn(agentId, turnId) {
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200 });
      const own = entriesOf(page).filter(entry => entry.turnId === turnId);
      if (own.length === 0) return { known: false, request: null, reply: null };
      const requests = [...new Set(own.map(entry => entry.item).filter(item => item?.type === "user_message" && item.text).map(item => item!.text!))];
      const replies = own.map(entry => entry.item).filter(item => item?.type === "assistant_message" && item.text);
      // One request per turn; several are ambiguous and attribute nothing.
      return { known: true, request: requests.length === 1 ? requests[0] : null, reply: replies.length ? (replies[replies.length - 1]?.text ?? null) : null };
    },

    async turnFollows(agentId, earlier, later) {
      const page = await api().agents.ref(agentId).timeline.refetch({ direction: "tail", limit: 200 });
      const order = entriesOf(page).map(entry => entry.turnId);
      const first = order.indexOf(earlier);
      const second = order.indexOf(later);
      return first < 0 || second < 0 ? null : second > first;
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
