import { z } from "zod";
import { defineAgentTool, type AgentToolContext, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { capability } from "../shared/roles";
import type { AuthorityReport } from "./run-manager";

const reference = z.string().regex(/^[A-Za-z0-9_.-]{1,128}$/);

export interface ChildSummary {
  id: string;
  title: string;
  status: "queued" | "running" | "waiting_quota" | "delivered" | "failed" | "cancelled";
  provider?: string;
  model?: string;
  result?: string | null;
  error?: string | null;
}

/**
 * Who made a tool call, as far as Paseo lets it be known. The tool context carries the agent and a signal but no turn
 * or call id (SDK 0.19), so the turn is the one Paseo reports as in progress when the call arrives. A mutation of a
 * native coordination is accepted only when that turn is the one the run admitted; anything else is ambiguous.
 */
export interface CallerIdentity { turnId: string | null }

/** What the coordinator tools need from the run manager. Every call is made on behalf of one coordinator agent. */
export interface DelegationPort {
  delegate(coordinatorAgentId: string, input: {
    title: string;
    prompt: string;
    role: string;
    capability: z.infer<typeof capability>;
    complexity?: "low" | "medium" | "high";
    dependsOn: string[];
    key?: string;
  }, caller: CallerIdentity): Promise<ChildSummary>;
  children(coordinatorAgentId: string): Promise<ChildSummary[]>;
  cancel(coordinatorAgentId: string, childId: string, caller: CallerIdentity): Promise<ChildSummary>;
  /** Records the coordinator's verdict of one finished review task for one exact commit. Independence is derived by the server. */
  recordReview(coordinatorAgentId: string, input: { reviewTask: string; sha: string; verdict: "approved" | "changes_requested" }, caller: CallerIdentity): Promise<{ independent: boolean }>;
  /** Read-only: whether this agent is the confirmed coordinator of a live run, and whether its checkout can host work. */
  authority(coordinatorAgentId: string): Promise<AuthorityReport>;
}

const MAX_TEXT = 3000;

function text(children: ChildSummary[]): string {
  if (children.length === 0) return "No delegated tasks yet.";
  return children.map(child => {
    const where = child.provider ? ` on ${child.provider}/${child.model ?? "?"}` : "";
    const detail = child.status === "delivered" ? `\n${(child.result ?? "").slice(0, MAX_TEXT)}`
      : child.status === "failed" ? ` — ${child.error ?? "failed"}` : "";
    return `- ${child.id} [${child.status}]${where}: ${child.title}${detail}`;
  }).join("\n");
}

/**
 * Tools offered to a coordinator agent. Only a coordinator gets them: delegated agents do not, so delegation cannot
 * recurse. Zelqio Flow chooses the model of every delegated task from the models the user authorized; the coordinator
 * names the work and its role, never a provider.
 */
export function delegationTools(
  port: DelegationPort,
  settle?: (agent: AgentToolContext["agent"]) => Promise<void>,
  turnOf?: (agent: AgentToolContext["agent"]) => Promise<string | null>,
): AgentToolDefinition[] {
  // The caller is identified when the call arrives, before anything is awaited on its behalf. `settle` then may only wait
  // for work a native event already started (the admission of the turn this call belongs to); it never admits, adopts or
  // reconciles anything, so a read-only tool stays read-only.
  type Bound = AgentToolContext & { caller: CallerIdentity };
  const withSettle = (tools: AgentToolDefinition[]): AgentToolDefinition[] => tools.map(tool => ({ ...tool, async execute(input, context) {
    const caller: CallerIdentity = { turnId: (await turnOf?.(context.agent).catch(() => null)) ?? null };
    await settle?.(context.agent).catch(() => undefined);
    return tool.execute(input, { ...context, caller } as Bound);
  } }));
  return withSettle([
    defineAgentTool({
      name: "zelqio_delegate",
      title: "Delegate a task",
      description: "Delegate one self-contained task to another agent. Zelqio Flow picks the best authorized model for the role. Use dependsOn with ids returned earlier to run a task only after those tasks are delivered. Returns the task id. Pass the same key when retrying a call to get the existing task instead of a duplicate.",
      input: z.strictObject({
        title: z.string().trim().min(1).max(120),
        prompt: z.string().trim().min(1).max(12_000),
        role: reference.default("developer"),
        capability: capability.default("implement"),
        complexity: z.enum(["low", "medium", "high"]).optional(),
        dependsOn: z.array(reference).max(10).default([]),
        key: reference.optional(),
      }),
      async execute(input, context) {
        const { agent, caller } = context as Bound;
        try {
          const child = await port.delegate(agent.id, input, caller);
          return { text: `Delegated ${child.id} (${child.status}).`, structuredContent: child };
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : "Could not delegate the task." };
        }
      },
    }),
    defineAgentTool({
      name: "zelqio_review",
      title: "Record a review verdict",
      description: "After a delegated review task has finished and you read its result, record its verdict for the exact commit it was asked to review (the task's instructions must name the full commit hash). Zelqio Flow decides whether the review counts as independent from the real providers; a change to the commit makes the verdict stale.",
      input: z.strictObject({
        reviewTask: reference,
        sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
        verdict: z.enum(["approved", "changes_requested"]),
      }),
      async execute(input, context) {
        const { agent, caller } = context as Bound;
        try {
          const recorded = await port.recordReview(agent.id, input, caller);
          return { text: recorded.independent ? "Recorded as an independent review of that commit." : "Recorded, but it does not count as independent (the reviewer is not from a different provider than every author).", structuredContent: recorded };
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : "Could not record the review." };
        }
      },
    }),
    defineAgentTool({
      name: "zelqio_authority",
      title: "Coordinator authority",
      description: "Read whether this session is the confirmed coordinator of its run (authoritative, unverified, revoked or reconcile) and whether its checkout can host work. Never reopens a finished run and grants no permission.",
      input: z.strictObject({}),
      async execute(_input, { agent }) {
        try {
          const report = await port.authority(agent.id);
          const reason = "reason" in report.verdict ? ` (${report.verdict.reason})` : "";
          const environment = report.environment
            ? report.environment.status === "ready" ? `Checkout ready, ${report.environment.recoverable} recoverable change(s).` : `Checkout blocked: ${report.environment.problems.join(", ")}.`
            : "Checkout not inspected.";
          return { text: `Authority: ${report.verdict.status}${reason}. ${environment}`, structuredContent: report };
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : "Could not read the authority." };
        }
      },
    }),
    defineAgentTool({
      name: "zelqio_status",
      title: "Status of delegated tasks",
      description: "List the delegated tasks with their status, the model they run on and, once delivered, their result.",
      input: z.strictObject({}),
      async execute(_input, { agent }) {
        const children = await port.children(agent.id);
        return { text: text(children), structuredContent: { children } };
      },
    }),
    defineAgentTool({
      name: "zelqio_wait",
      title: "Wait for delegated tasks",
      description: "Wait until every delegated task is delivered, failed or stopped, or until the timeout. Returns the same listing as zelqio_status.",
      input: z.strictObject({ timeoutSeconds: z.number().int().min(1).max(600).default(120) }),
      async execute(input, { agent, signal }) {
        const deadline = Date.now() + input.timeoutSeconds * 1000;
        for (;;) {
          const children = await port.children(agent.id);
          const open = children.some(child => child.status === "queued" || child.status === "running" || child.status === "waiting_quota");
          if (!open || Date.now() >= deadline || signal.aborted) return { text: text(children), structuredContent: { children } };
          await new Promise(resolve => setTimeout(resolve, 1000));
        }
      },
    }),
    defineAgentTool({
      name: "zelqio_cancel",
      title: "Stop a delegated task",
      description: "Stop coordinating one delegated task that is not finished.",
      input: z.strictObject({ id: reference }),
      async execute(input, context) {
        const { agent, caller } = context as Bound;
        try {
          const child = await port.cancel(agent.id, input.id, caller);
          return { text: `Stopped ${child.id}.`, structuredContent: child };
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : "Could not stop the task." };
        }
      },
    }),
  ]);
}
