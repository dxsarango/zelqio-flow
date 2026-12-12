import { z } from "zod";
import { defineAgentTool, type AgentToolDefinition } from "@getpaseo/plugin/server";
import { capability } from "../shared/roles";
import type { RunDelivery, RunRecord } from "../shared/runs";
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
  git?: ChildGit;
}

/** What Zelqio Flow itself recorded about a task's Git work. An absent value is unknown, never inferred. */
export interface ChildGit {
  /** The commit the task started from. */
  baseSha?: string;
  delivery: RunDelivery["state"] | "not_recorded";
  reason?: string;
  /** The tip of the task's branch that Zelqio Flow recorded as its delivery. It does not show who wrote the commit. */
  deliveredSha?: string;
  /** A commit recorded for the task that a blocked delivery did not accept. */
  candidateSha?: string;
  /** The coordinator branch head produced by the recorded integration of this task. */
  integratedHead?: string;
}

function childGit(run: RunRecord, integratedHead?: string | null): ChildGit | undefined {
  if (!run.gitPlan && !run.delivery) return undefined;
  const { state, sha, reason } = run.delivery ?? {};
  const baseSha = run.gitPlan?.baseSha;
  // A pending delivery may still hold an earlier commit, and an unchanged task records its base: neither is delivered work.
  const commit = state !== "pending" && state !== "no_changes" && sha !== baseSha ? sha : undefined;
  return {
    ...(baseSha ? { baseSha } : {}),
    delivery: state ?? "not_recorded",
    ...(reason ? { reason } : {}),
    ...(!commit ? {} : state === "blocked" ? { candidateSha: commit } : { deliveredSha: commit }),
    ...(state === "integrated" && integratedHead ? { integratedHead } : {}),
  };
}

/** The read-only view of one delegated task, built only from its stored record and the recorded integration. */
export function childSummary(run: RunRecord, integratedHead?: string | null): ChildSummary {
  const git = childGit(run, integratedHead);
  return {
    id: run.id, title: run.title ?? run.prompt.slice(0, 80), status: run.status,
    provider: run.current?.provider, model: run.current?.model, result: run.result, error: run.error,
    ...(git ? { git } : {}),
  };
}

/** One line of the same record, for the models that only read text. */
function gitEvidence(git: ChildGit): string {
  const commit = git.delivery === "no_changes" ? "none, the task changed nothing" : git.deliveredSha ?? "not recorded";
  return [
    `delivery ${git.delivery}${git.reason ? ` (${git.reason})` : ""}`,
    `base commit ${git.baseSha ?? "not recorded"}`,
    `delivered commit ${commit}`,
    ...(git.candidateSha ? [`candidate commit not accepted ${git.candidateSha}`] : []),
    ...(git.integratedHead ? [`coordinator branch after integration ${git.integratedHead}`] : []),
  ].join("; ");
}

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
  }): Promise<ChildSummary>;
  children(coordinatorAgentId: string): Promise<ChildSummary[]>;
  cancel(coordinatorAgentId: string, childId: string): Promise<ChildSummary>;
  /** Records the coordinator's verdict of one finished review task for one exact commit. Independence is derived by the server. */
  recordReview(coordinatorAgentId: string, input: { reviewTask: string; sha: string; verdict: "approved" | "changes_requested" }): Promise<{ independent: boolean }>;
  /** Read-only: whether this agent is the confirmed coordinator of a live run, and whether its checkout can host work. */
  authority(coordinatorAgentId: string): Promise<AuthorityReport>;
}

const MAX_TEXT = 3000;

/** The result of `work`, or undefined when it has not arrived by the deadline. */
function before<T>(work: Promise<T>, deadline: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  const expired = new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), Math.max(0, deadline - Date.now())); });
  return Promise.race([work, expired]).finally(() => clearTimeout(timer));
}

function text(children: ChildSummary[]): string {
  if (children.length === 0) return "No delegated tasks yet.";
  const lines = children.map(child => {
    const where = child.provider ? ` on ${child.provider}/${child.model ?? "?"}` : "";
    const git = child.git ? `\n  Git record: ${gitEvidence(child.git)}` : "";
    const detail = child.status === "delivered" ? `\nWorker report:\n${(child.result ?? "").slice(0, MAX_TEXT)}`
      : child.status === "failed" ? ` — ${child.error ?? "failed"}` : "";
    return child.status === "failed" ? `- ${child.id} [${child.status}]${where}: ${child.title}${detail}${git}`
      : `- ${child.id} [${child.status}]${where}: ${child.title}${git}${detail}`;
  });
  if (children.some(child => child.git)) {
    lines.push("Git records come from Zelqio Flow. It records no test or CI results for delegated tasks: those are only what a worker reports.");
  }
  return lines.join("\n");
}

/**
 * Tools offered to a coordinator agent. Only a coordinator gets them: delegated agents do not, so delegation cannot
 * recurse. Zelqio Flow chooses the model of every delegated task from the models the user authorized; the coordinator
 * names the work and its role, never a provider.
 */
/** The coordination tools a coordinator cannot work without. */
const ESSENTIAL_TOOLS = ["zelqio_delegate", "zelqio_status", "zelqio_authority"];

/**
 * What Paseo says this session will not receive, from the effective capabilities of the open. An empty list is not a
 * promise that the provider exposes the tools: authority is still confirmed when a tool is called.
 */
export function missingCoordinationTools(capabilities: { tools?: boolean; disabledTools?: readonly string[] } | undefined): string[] {
  if (!capabilities) return [];
  if (capabilities.tools === false) return [...ESSENTIAL_TOOLS];
  return ESSENTIAL_TOOLS.filter(name => capabilities.disabledTools?.includes(name));
}

export function delegationTools(port: DelegationPort): AgentToolDefinition[] {
  return [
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
      async execute(input, { agent }) {
        try {
          const child = await port.delegate(agent.id, input);
          return { text: `Delegated ${child.id} (${child.status}).`, structuredContent: child };
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : "Could not delegate the task." };
        }
      },
    }),
    defineAgentTool({
      name: "zelqio_review",
      title: "Record a review verdict",
      description: "After a delegated review task has finished and you read its result, record its verdict for the exact commit it was asked to review (the task's instructions must name the full commit hash). It counts as independent only when that hash was the delivered commit of one of your tasks, as listed by zelqio_status, before you created the review task, and the reviewer's providers did not work on this coordination. Zelqio Flow derives this; a change to the commit makes the verdict stale.",
      input: z.strictObject({
        reviewTask: reference,
        sha: z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
        verdict: z.enum(["approved", "changes_requested"]),
      }),
      async execute(input, { agent }) {
        try {
          const recorded = await port.recordReview(agent.id, input);
          return { text: recorded.independent ? "Recorded as an independent review of that commit." : "Recorded, but it does not count as independent: the review task was not assigned a commit Zelqio Flow had recorded, a provider that worked on the review also worked on the coordination, or the record of who worked on them is incomplete.", structuredContent: recorded };
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : "Could not record the review." };
        }
      },
    }),
    defineAgentTool({
      name: "zelqio_authority",
      title: "Coordinator authority",
      description: "Read whether this session is the confirmed coordinator of its run (authoritative, unverified, revoked or reconcile) and whether its checkout can host work. Changes nothing.",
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
      description: "List the delegated tasks: status, model, the Git record Zelqio Flow holds for each one (base commit, delivery state, delivered commit and, when recorded, your branch after integrating it) and the worker's own report. Take commit hashes from the Git record, never from a report; 'not recorded' means unknown. The delivered commit is the branch tip Zelqio Flow recorded for the task, not proof of who wrote it.",
      input: z.strictObject({}),
      async execute(_input, { agent }) {
        const children = await port.children(agent.id);
        return { text: text(children), structuredContent: { children } };
      },
    }),
    defineAgentTool({
      name: "zelqio_wait",
      title: "Wait for delegated tasks",
      description: "Wait until every delegated task is delivered, failed or stopped and its delivery is recorded, or until the timeout. Returns the same listing as zelqio_status.",
      input: z.strictObject({ timeoutSeconds: z.number().int().min(1).max(600).default(120) }),
      async execute(input, { agent, signal }) {
        const deadline = Date.now() + input.timeoutSeconds * 1000;
        let latest: ChildSummary[] | undefined;
        for (;;) {
          const children = await before(port.children(agent.id), deadline);
          latest = children ?? latest;
          // A task is delivered a moment before its commit is recorded.
          const open = !children || children.some(child => child.status === "queued" || child.status === "running" || child.status === "waiting_quota"
            || child.status === "delivered" && child.git?.delivery === "pending");
          if (!open || Date.now() >= deadline || signal.aborted) break;
          await new Promise(resolve => setTimeout(resolve, Math.min(1000, Math.max(0, deadline - Date.now()))));
          if (Date.now() >= deadline) break;
        }
        if (!latest) return { isError: true, text: "The delegated tasks could not be listed within the timeout." };
        return { text: text(latest), structuredContent: { children: latest } };
      },
    }),
    defineAgentTool({
      name: "zelqio_cancel",
      title: "Stop a delegated task",
      description: "Stop coordinating one delegated task that is not finished.",
      input: z.strictObject({ id: reference }),
      async execute(input, { agent }) {
        try {
          const child = await port.cancel(agent.id, input.id);
          return { text: `Stopped ${child.id}.`, structuredContent: child };
        } catch (error) {
          return { isError: true, text: error instanceof Error ? error.message : "Could not stop the task." };
        }
      },
    }),
  ];
}
