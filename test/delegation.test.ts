import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AgentToolContext, AgentToolDefinition } from "@getpaseo/plugin/server";
import { AttemptJournal } from "../server/attempt-journal";
import { childSummary, delegationTools } from "../server/delegation-tools";
import { RunManager, type AgentPort, type AgentSnapshot, type CreateAgentInput } from "../server/run-manager";
import { VersionedStore } from "../server/store";
import { runsState, type RunRecord } from "../shared/runs";
import type { ProviderCatalogData } from "../shared/providers";
import { defaultSettings, type ZelqioSettings } from "../shared/settings";
import { BUILTIN_ROLE_IDS } from "../shared/roles";
import { resolveRoles } from "../server/roles";
import { reviewEvidence } from "../server/independent-review";

const START = Date.parse("2026-11-27T12:00:00Z");

class FakePaseo implements AgentPort {
  agents = new Map<string, AgentSnapshot & { sent: string[]; parent?: string }>();
  created: CreateAgentInput[] = [];
  replies = new Map<string, string>();
  stopped: string[] = [];
  rejectedStops = false;
  deliveries: { id: string; text: string; key: string }[] = [];
  rejectNextSend = false;
  async create(input: CreateAgentInput) {
    const id = `agent-${this.agents.size + 1}`;
    this.created.push(input);
    this.agents.set(id, { id, provider: input.provider, model: input.model, sessionId: `session-${id}`, status: "running", lastError: null, pendingPermissions: 0, archived: false, restorable: true, lastUserMessageAt: null, sent: [], parent: input.parentAgentId });
    return { id };
  }
  async snapshot(id: string) { return this.agents.get(id) ?? null; }
  async send(id: string, text: string, key: string) {
    this.deliveries.push({ id, text, key });
    if (this.rejectNextSend) {
      this.rejectNextSend = false;
      throw new Error("temporary send failure");
    }
    const agent = this.agents.get(id)!;
    agent.sent.push(text);
    agent.status = "running";
  }
  async stop(id: string) {
    if (this.rejectedStops) throw new Error("temporary stop failure");
    this.stopped.push(id);
    this.agents.get(id)!.status = "idle";
  }
  async lastReply(id: string) { return this.replies.get(id) ?? null; }
  async recentActivity() { return ""; }
  async firstUserMessage() { return null; }
  finish(id: string, reply: string) { const agent = this.agents.get(id)!; agent.status = "idle"; this.replies.set(id, reply); }
}

const catalog: ProviderCatalogData = {
  generatedAt: new Date(START).toISOString(),
  providers: [{ id: "alpha", label: "alpha", status: "ready", enabled: true, source: "builtin", modes: [], models: [{ id: "alpha-model", label: "alpha", isDefault: true, selectable: true, thinkingOptions: [] }] }],
};

describe("delegation to native agents", () => {
  let directory: string;
  let paseo: FakePaseo;
  let manager: RunManager;
  let settings: ZelqioSettings;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "zelqio-delegation-"));
    paseo = new FakePaseo();
    settings = { ...defaultSettings(), providers: { alpha: { use: "primary", funding: "subscription" } } };
    manager = new RunManager({
      port: paseo,
      store: new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(directory, () => START),
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings,
      clock: () => START, maxConcurrent: 6,
    });
  });
  afterEach(() => rm(directory, { recursive: true, force: true }));

  const root = async () => {
    const run = await manager.submit({ prompt: "Build the feature", cwd: "/work/repo" });
    return { run, agentId: run.current!.agentId };
  };
  const status = async (id: string) => (await manager.list()).find(run => run.id === id)!.status;

  it("creates a delegated task as a native child of the coordinator, on an authorized model", async () => {
    const { run, agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Write tests", prompt: "Write the tests", role: "qa", capability: "test" });
    expect(child).toMatchObject({ status: "running", parentRunId: run.id, title: "Write tests" });
    expect(paseo.created[1]).toMatchObject({ provider: "alpha", model: "alpha-model", parentAgentId: agentId });
    expect(paseo.created[1].metadata["zelqio.parent"]).toBe(run.id);
    expect(paseo.created[1].prompt).toContain("Write the tests");
  });

  it("returns the existing child when the same key is delegated again, and creates another for a different key or none", async () => {
    const { agentId } = await root();
    const task = { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" as const };
    const first = await manager.delegate(agentId, { ...task, key: "retry-1" });
    const again = await manager.delegate(agentId, { ...task, key: "retry-1" });
    expect(again.id).toBe(first.id);
    expect(paseo.created).toHaveLength(2);
    const other = await manager.delegate(agentId, { ...task, key: "retry-2" });
    expect(other.id).not.toBe(first.id);
    const noKeyA = await manager.delegate(agentId, task);
    const noKeyB = await manager.delegate(agentId, task);
    expect(new Set([first.id, other.id, noKeyA.id, noKeyB.id]).size).toBe(4);
    expect(paseo.created).toHaveLength(5);
  });

  it("denies a task whose capability the chosen role does not declare, and creates no child run", async () => {
    const { run, agentId } = await root();
    await expect(manager.delegate(agentId, { title: "Edit", prompt: "Edit files", role: "reviewer", capability: "implement" }))
      .rejects.toThrow(/Role reviewer cannot take a implement task/);
    expect((await manager.list()).filter(entry => entry.parentRunId === run.id)).toHaveLength(0);
    expect(paseo.created).toHaveLength(1);
    const allowed = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    expect(allowed.parentRunId).toBe(run.id);
  });

  it("refuses delegation from anything that is not a coordinator, so it cannot recurse", async () => {
    const { agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    await expect(manager.delegate(child.current!.agentId, { title: "More", prompt: "More work" })).rejects.toThrow(/coordinator/);
    await expect(manager.delegate("agent-unknown", { title: "x", prompt: "y" })).rejects.toThrow(/coordinator/);
  });

  it("bounds the number of delegated tasks and rejects unknown dependencies and roles", async () => {
    const { agentId } = await root();
    await expect(manager.delegate(agentId, { title: "a", prompt: "a", dependsOn: ["run-missing"] })).rejects.toThrow(/Unknown task/);
    await expect(manager.delegate(agentId, { title: "a", prompt: "a", role: "nobody" })).rejects.toThrow(/Unknown role/);
    for (let index = 0; index < 8; index++) await manager.delegate(agentId, { title: `t${index}`, prompt: `p${index}`, role: "reviewer", capability: "review" });
    await expect(manager.delegate(agentId, { title: "one more", prompt: "x", role: "reviewer", capability: "review" })).rejects.toThrow(/at most 8/);
  });

  it("fails queued tasks whose stored dependencies form a cycle instead of leaving them waiting forever", async () => {
    const { agentId } = await root();
    const first = await manager.delegate(agentId, { title: "first", prompt: "first", role: "reviewer", capability: "review" });
    const a = await manager.delegate(agentId, { title: "a", prompt: "a", role: "reviewer", capability: "review", dependsOn: [first.id] });
    const b = await manager.delegate(agentId, { title: "b", prompt: "b", role: "reviewer", capability: "review", dependsOn: [a.id] });
    expect([await status(a.id), await status(b.id)]).toEqual(["queued", "queued"]);
    // Delegation cannot build a cycle; a damaged or edited store can.
    const store = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
    await store.update(state => ({ result: undefined, next: { runs: state.runs.map(run => run.id === a.id ? { ...run, dependsOn: [b.id] } : run) } }));
    await manager.tick();
    expect([await status(a.id), await status(b.id)]).toEqual(["failed", "failed"]);
    expect((await manager.list()).find(run => run.id === a.id)?.error).toMatch(/cycle/);
    expect(await status(first.id)).toBe("running");
  });

  it.each(BUILTIN_ROLE_IDS)("gives a delegated %s no authority to delegate, cancel or read the tasks of its coordinator", async role => {
    const { agentId } = await root();
    const entry = resolveRoles({}).find(candidate => candidate.id === role)!;
    const worker = await manager.delegate(agentId, { title: "Work", prompt: "Work", role, capability: entry.capabilities[0] });
    const sibling = await manager.delegate(agentId, { title: "Sibling", prompt: "Sibling", role: "reviewer", capability: "review" });
    const workerAgent = worker.current!.agentId;
    await expect(manager.delegate(workerAgent, { title: "More", prompt: "More" })).rejects.toThrow(/coordinator/);
    await expect(manager.cancelChild(workerAgent, sibling.id)).rejects.toThrow("not found");
    expect(await manager.children(workerAgent)).toEqual([]);
    expect(await status(sibling.id)).not.toBe("cancelled");
  });

  it("does not stop a delegated task for a coordinator whose authority is not confirmed", async () => {
    const { agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    Object.assign(paseo.agents.get(agentId)!, { provider: undefined, sessionId: undefined });
    await expect(manager.cancelChild(agentId, child.id)).rejects.toThrow("authority is not confirmed");
    expect(await status(child.id)).not.toBe("cancelled");
  });

  it("reassigns a coordinator that lost its agent, keeps its children and gives the replacement their report", async () => {
    const { run, agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    paseo.finish(child.current!.agentId, "review done");
    Object.assign(paseo.agents.get(agentId)!, { status: "closed", restorable: false });
    await manager.tick();
    const runs = await manager.list();
    const coordinator = runs.find(entry => entry.id === run.id)!;
    expect(coordinator).toMatchObject({ status: "running", attempts: 2, current: { agentId: "agent-3" } });
    expect(coordinator.history.map(event => event.kind)).toContain("reassigned");
    expect(runs.find(entry => entry.id === child.id)!.status).toBe("delivered");
    expect(paseo.created[2].prompt).toContain("its agent is no longer available");
    expect(paseo.created[2].prompt).toContain("Review [delivered]: review done");
    expect(await manager.children(coordinator.current!.agentId)).toHaveLength(1);
    expect(await manager.children(agentId)).toEqual([]);
  });

  it("starts a dependent task only after its dependency is delivered, and fails it if the dependency fails", async () => {
    const { agentId } = await root();
    const first = await manager.delegate(agentId, { title: "Design", prompt: "Design it", role: "reviewer", capability: "review" });
    const second = await manager.delegate(agentId, { title: "Build", prompt: "Build it", role: "reviewer", capability: "review", dependsOn: [first.id] });
    expect(second.status).toBe("queued");
    expect(paseo.created).toHaveLength(2);

    paseo.finish(first.current!.agentId, "design done");
    await manager.tick();
    expect(await status(second.id)).toBe("running");
    expect(paseo.created).toHaveLength(3);

    const third = await manager.delegate(agentId, { title: "Ship", prompt: "Ship it", role: "reviewer", capability: "review", dependsOn: [second.id] });
    await manager.cancelChild(agentId, second.id);
    await manager.tick();
    expect(await status(third.id)).toBe("failed");
  });

  describe("independent reviewer preference", () => {
    const [alphaProvider] = catalog.providers;
    const both: ProviderCatalogData = { ...catalog, providers: [alphaProvider, { ...alphaProvider, id: "beta", label: "beta", models: [{ ...alphaProvider.models[0], id: "beta-model", label: "beta" }] }] };
    const review = (dependsOn: string[]) => ({ title: "Review", prompt: "Review the work", role: "reviewer", capability: "review" as const, dependsOn });

    const withCatalog = (shared: ProviderCatalogData) => {
      manager = new RunManager({
        port: paseo,
        store: new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
        attempts: new AttemptJournal(directory, () => START),
        readCatalog: async () => shared, readUsage: async () => null, readSettings: async () => settings,
        clock: () => START, maxConcurrent: 6,
      });
    };

    it("sends a review to another provider than the author of the work it depends on, when one is authorized", async () => {
      settings = { ...settings, providers: { alpha: { use: "primary", funding: "subscription" }, beta: { use: "primary", funding: "subscription" } } };
      withCatalog(both);
      const { agentId } = await root();
      const author = await manager.delegate(agentId, { title: "Work", prompt: "Do it", role: "reviewer", capability: "review" });
      expect(author.current!.provider).toBe("alpha");
      paseo.finish(author.current!.agentId, "done");
      await manager.tick();
      const reviewer = await manager.delegate(agentId, review([author.id]));
      expect(reviewer.status).toBe("running");
      expect(reviewer.current).toMatchObject({ provider: "beta", model: "beta-model" });
    });

    describe("recording a review for an exact commit", () => {
      const commit = "a".repeat(40);
      const other = "b".repeat(40);
      const bothAuthorized = () => {
        settings = { ...settings, providers: { alpha: { use: "primary", funding: "subscription" }, beta: { use: "primary", funding: "subscription" } } };
        withCatalog(both);
      };
      // By default Zelqio has recorded the commit as the author's delivery before the review task is created.
      const finishedReview = async (agentId: string, prompt = `Review commit ${commit}`, recorded = true) => {
        const author = await manager.delegate(agentId, { title: "Work", prompt: "Do it", role: "developer", capability: "implement" });
        paseo.finish(author.current!.agentId, "done");
        await manager.tick();
        if (recorded) await rewrite(author.id, run => ({ ...run, delivery: { state: "local", sha: commit } }));
        const reviewer = await manager.delegate(agentId, { ...review([author.id]), prompt });
        paseo.finish(reviewer.current!.agentId, "looks good");
        await manager.tick();
        return { author, reviewer };
      };

      it("counts a review by another provider than every author as independent, for that commit only", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId);
        expect(reviewer.current!.provider).toBe("beta");
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: true, sha: commit });
        const [stored] = (await manager.list()).filter(run => run.parentRunId === null);
        expect(reviewEvidence(stored.reviews, commit)).toBe("passed");
        expect(reviewEvidence(stored.reviews, other)).toBe("unknown"); // A new candidate has no evidence.
      });

      // The history a run keeps of its own agents, as a handover or a long run leaves it.
      const rewrite = (id: string, change: (run: RunRecord) => RunRecord) => new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) })
        .update(state => ({ result: undefined, next: { ...state, runs: state.runs.map(run => (run.id === id ? change(run) : run)) } }));
      const handedOver = (provider: string, model: string) => (run: RunRecord): RunRecord => ({
        ...run, history: [{ at: START, kind: "started", provider, model, agentId: "earlier-agent" }, ...run.history],
      });

      it("does not count a review by a provider that worked on the commit earlier, before a handover", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { author, reviewer } = await finishedReview(agentId);
        expect([author.current!.provider, reviewer.current!.provider]).toEqual(["alpha", "beta"]);
        await rewrite(author.id, handedOver("beta", "beta-model"));
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: false });
      });

      it("does not count a review that a provider of the work started before it was handed over", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId);
        await rewrite(reviewer.id, handedOver("alpha", "alpha-model"));
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: false });
      });

      it.each(["author", "reviewer"] as const)("leaves a review unverified when the %s's history reached its bound", async side => {
        bothAuthorized();
        const { agentId } = await root();
        const { author, reviewer } = await finishedReview(agentId);
        const full = (run: RunRecord): RunRecord => ({
          ...run, history: [...run.history, ...Array.from({ length: 200 - run.history.length }, () => ({ at: START, kind: "progress" as const }))],
        });
        await rewrite(side === "author" ? author.id : reviewer.id, full);
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: false });
      });

      it("does not count a review of a commit Zelqio had not recorded when the review task was created", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { author, reviewer } = await finishedReview(agentId, `Review commit ${commit}`, false);
        expect(reviewer.reviewOf).toBeUndefined();
        await rewrite(author.id, run => ({ ...run, delivery: { state: "local", sha: commit } })); // Recorded only afterwards.
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: false });
        const [stored] = (await manager.list()).filter(run => run.parentRunId === null);
        expect(reviewEvidence(stored.reviews, commit)).toBe("missing");
      });

      it("binds a review task only to one recorded commit its instructions name", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId);
        expect(reviewer.reviewOf).toBe(commit);
        const two = await manager.delegate(agentId, { ...review([]), prompt: `Review ${commit} against ${other}` });
        expect(two.reviewOf).toBeUndefined();
      });

      it("counts every task of the coordination as an author, not only the writers", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId);
        expect(reviewer.current!.provider).toBe("beta");
        const analysis = await manager.delegate(agentId, { title: "Analysis", prompt: "Look into it", role: "reviewer", capability: "review" });
        await rewrite(analysis.id, handedOver("beta", "beta-model"));
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: false });
      });

      const verified = async (root: RunRecord) => (manager as unknown as { withVerifiedReviews(run: RunRecord): Promise<RunRecord> }).withVerifiedReviews(root);
      const coordinator = async () => (await manager.list()).find(run => run.parentRunId === null)!;

      it("does not count a coordinator's provider recorded only by a session rebind", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId);
        const parent = await coordinator();
        await rewrite(parent.id, run => ({ ...run, history: [...run.history, { at: START, kind: "reconciled", provider: "beta", model: "beta-model", agentId }] }));
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: false });
      });

      it("judges a review after the authority check, which can rebind the coordinator to the reviewer's provider", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId);
        const parent = await coordinator();
        const internals = manager as unknown as { requireAuthority(run: RunRecord): Promise<RunRecord> };
        const original = internals.requireAuthority.bind(manager);
        vi.spyOn(internals, "requireAuthority").mockImplementationOnce(async run => {
          const checked = await original(run);
          await rewrite(parent.id, entry => ({ ...entry, history: [...entry.history, { at: START, kind: "reconciled", provider: "beta", model: "beta-model", agentId }] }));
          return checked;
        });
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: false });
      });

      it("re-derives a recorded approval at the delivery decision: a later task on the reviewer's provider voids it", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId);
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: true });
        expect(reviewEvidence((await verified(await coordinator())).reviews, commit)).toBe("passed");
        const later = await manager.delegate(agentId, { title: "Later", prompt: "More work", role: "developer", capability: "implement" });
        await rewrite(later.id, handedOver("beta", "beta-model"));
        expect(reviewEvidence((await verified(await coordinator())).reviews, commit)).toBe("missing");
        expect((await coordinator()).reviews).toMatchObject([{ independent: true }]); // Only the copy handed to Git changes.
      });

      it("does not trust an approval stored as independent before reviews were bound to a commit", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId, `Review commit ${commit}`, false);
        const parent = await coordinator();
        await rewrite(parent.id, run => ({ ...run, reviews: [{ sha: commit, reviewerRunId: reviewer.id, verdict: "approved", independent: true, at: START }] }));
        expect(reviewEvidence((await verified(await coordinator())).reviews, commit)).toBe("missing");
      });

      it("records a review by the same provider as limited, never as independent", async () => {
        const { agentId } = await root(); // only alpha is authorized: the reviewer shares the author's provider
        const { reviewer } = await finishedReview(agentId);
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).resolves.toMatchObject({ independent: false });
        const [stored] = (await manager.list()).filter(run => run.parentRunId === null);
        expect(reviewEvidence(stored.reviews, commit)).toBe("missing");
      });

      it("fails the evidence of a commit that has a change request", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { reviewer } = await finishedReview(agentId);
        await manager.recordReview(agentId, { reviewTask: reviewer.id, sha: commit, verdict: "changes_requested" });
        const [stored] = (await manager.list()).filter(run => run.parentRunId === null);
        expect(reviewEvidence(stored.reviews, commit)).toBe("failed");
      });

      it("refuses what it cannot verify: a stranger, a task not assigned that commit, an unfinished or non-review task", async () => {
        bothAuthorized();
        const { agentId } = await root();
        const { author, reviewer } = await finishedReview(agentId);
        await expect(manager.recordReview("agent-unknown", { reviewTask: reviewer.id, sha: commit, verdict: "approved" })).rejects.toThrow(/coordinator/);
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: other, verdict: "approved" })).rejects.toThrow(/not assigned this commit/);
        await expect(manager.recordReview(agentId, { reviewTask: reviewer.id, sha: "abc", verdict: "approved" })).rejects.toThrow(/full commit hash/);
        await expect(manager.recordReview(agentId, { reviewTask: author.id, sha: commit, verdict: "approved" })).rejects.toThrow(/not a delegated review/);
        const pending = await manager.delegate(agentId, { ...review([]), prompt: `Review ${commit}` });
        await expect(manager.recordReview(agentId, { reviewTask: pending.id, sha: commit, verdict: "approved" })).rejects.toThrow(/not finished/);
        expect((await manager.list()).find(run => run.parentRunId === null)!.reviews).toBeUndefined();
      });
    });

    it("keeps working on the only authorized provider, which is a limited review and not an independent one", async () => {
      withCatalog(both); // beta is in the catalog but not authorized
      const { agentId } = await root();
      const author = await manager.delegate(agentId, { title: "Work", prompt: "Do it", role: "reviewer", capability: "review" });
      paseo.finish(author.current!.agentId, "done");
      await manager.tick();
      const reviewer = await manager.delegate(agentId, review([author.id]));
      expect(reviewer.current).toMatchObject({ provider: "alpha" });
    });
  });

  it("runs readers in parallel but never two writers in the same directory at once", async () => {
    const { agentId } = await root();
    const a = await manager.delegate(agentId, { title: "Edit A", prompt: "Edit A", capability: "implement" });
    const b = await manager.delegate(agentId, { title: "Edit B", prompt: "Edit B", capability: "implement" });
    const r1 = await manager.delegate(agentId, { title: "Review 1", prompt: "Review", role: "reviewer", capability: "review" });
    const r2 = await manager.delegate(agentId, { title: "Review 2", prompt: "Review", role: "reviewer", capability: "review" });
    expect([a.status, b.status, r1.status, r2.status]).toEqual(["running", "queued", "running", "running"]);
    paseo.finish(a.current!.agentId, "A done");
    await manager.tick();
    expect(await status(b.id)).toBe("running");
  });

  it("keeps the coordinator open while tasks run, reports the results once, then delivers", async () => {
    const { run, agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    paseo.finish(agentId, "I delegated the review.");
    await manager.tick();
    expect(await status(run.id)).toBe("running");
    expect(paseo.agents.get(agentId)!.sent).toHaveLength(0);

    paseo.finish(child.current!.agentId, "Looks good");
    await manager.tick();
    await manager.tick();
    expect(paseo.agents.get(agentId)!.sent).toHaveLength(1);
    expect(paseo.agents.get(agentId)!.sent[0]).toContain("Looks good");

    paseo.finish(agentId, "All integrated.");
    await manager.tick();
    expect((await manager.list()).find(entry => entry.id === run.id)).toMatchObject({ status: "delivered", result: "All integrated." });
  });

  it("reports to a coordinator that only waits on its own native work, and delivers it once that work ends", async () => {
    const { run, agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    paseo.finish(agentId, "I delegated the review.");
    paseo.agents.get(agentId)!.waiting = true;
    paseo.finish(child.current!.agentId, "Looks good");
    await manager.tick();
    await manager.tick();
    expect(paseo.agents.get(agentId)!.sent).toHaveLength(1);

    paseo.finish(agentId, "All integrated.");
    await manager.tick();
    expect(await status(run.id)).toBe("running");
    paseo.agents.get(agentId)!.waiting = false;
    await manager.tick();
    expect(await status(run.id)).toBe("delivered");
  });

  it("asks only an OpenCode agent to search with its own tools, without choosing any permission mode", async () => {
    const providers = ["alpha", "opencode"];
    for (const id of providers) {
      const native = new RunManager({
        port: paseo, store: new VersionedStore({ dir: directory, name: `hint-${id}`, version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
        attempts: new AttemptJournal(join(directory, id), () => START),
        readCatalog: async () => ({ ...catalog, providers: [{ ...catalog.providers[0]!, id }] }),
        readUsage: async () => null, readSettings: async () => ({ ...settings, providers: { [id]: { use: "primary" as const, funding: "subscription" as const } } }),
        clock: () => START, maxConcurrent: 6,
      });
      await native.submit({ prompt: "Do it", cwd: directory });
      const created = paseo.created.at(-1)!;
      expect(created.provider).toBe(id);
      expect(created.prompt.includes("read, glob and grep tools")).toBe(id === "opencode");
      expect(created.modeId).toBeUndefined();
      expect(created.autoAccept).toBeUndefined();
    }
  });

  it("keeps Auto Accept off for a delegated OpenCode worker and leaves its root as Paseo creates it", async () => {
    const native = new RunManager({
      port: paseo, store: new VersionedStore({ dir: directory, name: "auto-accept", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(join(directory, "auto-accept"), () => START),
      readCatalog: async () => ({ ...catalog, providers: [{ ...catalog.providers[0]!, id: "opencode" }] }),
      readUsage: async () => null, readSettings: async () => ({ ...settings, providers: { opencode: { use: "primary" as const, funding: "subscription" as const } } }),
      clock: () => START, maxConcurrent: 6,
    });
    const coordinator = await native.submit({ prompt: "Coordinate it", cwd: directory, role: "orchestrator", capability: "coordinate" });
    expect(paseo.created.at(-1)!.autoAccept).toBeUndefined();
    await native.delegate(coordinator.current!.agentId, { title: "One", prompt: "One", role: "reviewer", capability: "review" });
    expect(paseo.created.at(-1)).toMatchObject({ provider: "opencode", parentAgentId: coordinator.current!.agentId, autoAccept: false });
  });

  it("refuses the duplicated shell commands only to delegated OpenCode implementation, docs and review, and only when turned on", async () => {
    let enabled = false;
    let configured: unknown = undefined;
    const native = new RunManager({
      port: Object.assign(Object.create(paseo), { opencodeSettings: async () => configured }) as typeof paseo,
      shellDenyEnabled: async () => enabled,
      store: new VersionedStore({ dir: directory, name: "shell-deny", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(join(directory, "shell-deny"), () => START),
      readCatalog: async () => ({ ...catalog, providers: [{ ...catalog.providers[0]!, id: "opencode" }] }),
      readUsage: async () => null, readSettings: async () => ({ ...settings, providers: { opencode: { use: "primary" as const, funding: "subscription" as const } } }),
      clock: () => START, maxConcurrent: 10,
    });
    const coordinator = await native.submit({ prompt: "Coordinate it", cwd: directory, role: "orchestrator", capability: "coordinate" });
    const agentId = coordinator.current!.agentId;
    const delegate = async (title: string, capability: "implement" | "docs" | "review" | "test") => {
      await native.delegate(agentId, { title, prompt: title, role: capability === "test" ? "qa" : capability === "review" ? "reviewer" : "developer", capability });
      return paseo.created.at(-1)!;
    };
    expect((await delegate("Off", "review")).shellDeny).toBeUndefined();

    enabled = true;
    const review = await delegate("On", "review");
    expect(review.shellDeny).toMatchObject({ "rg *": "deny", "Get-ChildItem *": "deny" });
    expect(review.prompt).toContain("Do not retry a refused command");
    expect((await delegate("QA", "test")).shellDeny).toBeUndefined();

    configured = { options: { permission: { bash: "deny" } } };
    const skipped = await delegate("Kept", "review");
    expect(skipped.shellDeny).toBeUndefined();
    expect(skipped.prompt).not.toContain("Do not retry a refused command");
    const stored = (await native.list()).find(run => run.title === "Kept")!;
    expect(stored.history.some(entry => entry.note?.startsWith("experiment: shell refusal not applied"))).toBe(true);
    // A retry under the same key repeats the recorded decision, even if the experiment was switched off meanwhile.
    configured = undefined;
    const failing = paseo.create.bind(paseo);
    let lost = true;
    paseo.create = async input => { const made = await failing(input); if (lost) { lost = false; throw new Error("connection lost"); } return made; };
    await native.delegate(agentId, { title: "Lost", prompt: "Lost", role: "reviewer", capability: "review" }).catch(() => undefined);
    enabled = false;
    await native.tick();
    const [first, second] = paseo.created.filter(input => input.title.includes("Lost"));
    paseo.create = failing;
    expect(first.shellDeny).toBeDefined();
    expect(second).toEqual(first);
    // The coordinator itself never gets the rules.
    expect(paseo.created[0]!.shellDeny).toBeUndefined();
  });

  it("reports tasks delegated after an earlier report before delivering the coordinator", async () => {
    const { run, agentId } = await root();
    const first = await manager.delegate(agentId, { title: "One", prompt: "One", role: "reviewer", capability: "review" });
    paseo.finish(first.current!.agentId, "first result");
    paseo.finish(agentId, "Waiting.");
    await manager.tick();
    await manager.tick();
    const second = await manager.delegate(agentId, { title: "Two", prompt: "Two", role: "reviewer", capability: "review" });
    paseo.finish(agentId, "Delegated again.");
    await manager.tick();
    expect(await status(run.id)).toBe("running");
    paseo.finish(second.current!.agentId, "second result");
    await manager.tick();
    await manager.tick();
    expect(paseo.agents.get(agentId)!.sent).toHaveLength(2);
    expect(paseo.agents.get(agentId)!.sent[1]).toContain("second result");
    expect(paseo.deliveries[0]!.key).not.toBe(paseo.deliveries[1]!.key);
    expect(await status(run.id)).toBe("running");
    paseo.finish(agentId, "Done.");
    await manager.tick();
    expect(await status(run.id)).toBe("delivered");
  });

  const runsStore = () => new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });

  it("does not close a report that a task created during its send has reopened", async () => {
    const { run, agentId } = await root();
    const first = await manager.delegate(agentId, { title: "One", prompt: "One", role: "reviewer", capability: "review" });
    paseo.finish(first.current!.agentId, "first result");
    await manager.onAgentUpdate(first.current!.agentId);
    paseo.finish(agentId, "Waiting.");
    // A second manager over the same store, as during an overlapping reload.
    const other = new RunManager({
      port: paseo, store: runsStore(), attempts: new AttemptJournal(directory, () => START),
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings, clock: () => START, maxConcurrent: 6,
    });
    const send = paseo.send.bind(paseo);
    paseo.send = async (id, text, key) => {
      await send(id, text, key);
      paseo.send = send;
      await other.delegate(agentId, { title: "Two", prompt: "Two", role: "reviewer", capability: "review" });
    };
    await manager.tick();
    expect((await manager.list()).find(entry => entry.id === run.id)).toMatchObject({ reported: false, pending: null });
  });

  it("does not send a report that no longer covers every task", async () => {
    const { run, agentId } = await root();
    const first = await manager.delegate(agentId, { title: "One", prompt: "One", role: "reviewer", capability: "review" });
    paseo.finish(first.current!.agentId, "first result");
    await manager.onAgentUpdate(first.current!.agentId);
    paseo.finish(agentId, "Waiting.");
    const other = new RunManager({
      port: paseo, store: runsStore(), attempts: new AttemptJournal(directory, () => START),
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings, clock: () => START, maxConcurrent: 6,
    });
    const lastReply = paseo.lastReply.bind(paseo);
    paseo.lastReply = async id => {
      if (id === agentId) {
        paseo.lastReply = lastReply;
        await other.delegate(agentId, { title: "Two", prompt: "Two", role: "reviewer", capability: "review" });
      }
      return lastReply(id);
    };
    await manager.tick();
    expect(paseo.deliveries).toHaveLength(0);
    expect((await manager.list()).find(entry => entry.id === run.id)).toMatchObject({ status: "running", reported: false, pending: null });
  });

  it("integrates and reports a writer left unintegrated by an earlier report", async () => {
    const { run, agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Edit", prompt: "Edit", capability: "implement" });
    paseo.finish(child.current!.agentId, "edited");
    await manager.onAgentUpdate(child.current!.agentId);
    const gitPlan = { source: directory, repository: "repo", branch: "feat/edit", baseRef: "refs/heads/main", baseSha: "a".repeat(40) };
    // What the previous version could leave behind: the flag says reported while the writer's commit is not integrated.
    await runsStore().update(state => ({ result: undefined, next: { runs: state.runs.map(entry => entry.id === run.id ? { ...entry, gitPlan }
      : { ...entry, gitPlan, delivery: { state: "local" as const, sha: "b".repeat(40) } }) } }));
    const check = await manager.delegate(agentId, { title: "Check", prompt: "Check", role: "reviewer", capability: "review", dependsOn: [child.id] });
    expect(check.status).toBe("queued");
    await runsStore().update(state => ({ result: undefined, next: { runs: state.runs.map(entry => entry.id === run.id ? { ...entry, reported: true } : entry) } }));
    const integrate = vi.fn(async () => ({ state: "integrated" as const, sha: "b".repeat(40) }));
    const upgraded = new RunManager({
      port: paseo, store: runsStore(), attempts: new AttemptJournal(directory, () => START),
      git: { integrate, retire: async () => false } as never,
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings, clock: () => START, maxConcurrent: 6,
    });
    paseo.finish(agentId, "Done waiting.");
    // The dependent task is still open, so nothing is sent yet; the owed report must survive the integration.
    await upgraded.tick();
    await upgraded.tick();
    expect(integrate).toHaveBeenCalledOnce();
    expect(paseo.agents.get(agentId)!.sent).toEqual([]);
    expect((await upgraded.list()).find(entry => entry.id === run.id)?.reported).toBe(false);
    paseo.finish((await upgraded.list()).find(entry => entry.id === check.id)!.current!.agentId, "checked");
    await upgraded.tick();
    await upgraded.tick();
    expect(integrate).toHaveBeenCalledOnce();
    expect(paseo.agents.get(agentId)!.sent).toEqual([expect.stringContaining("edited")]);
    expect((await upgraded.list()).find(entry => entry.id === run.id)?.status).toBe("running");
  });

  it("retries a report with the same message id and content if sending fails", async () => {
    const { run, agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    paseo.finish(agentId, "Waiting for results.");
    paseo.finish(child.current!.agentId, "Looks good");
    await manager.onAgentUpdate(child.current!.agentId);
    paseo.rejectNextSend = true;
    await manager.tick();
    expect((await manager.list()).find(row => row.id === run.id)?.pending).toMatchObject({ kind: "report" });
    await manager.tick();
    expect(paseo.deliveries).toHaveLength(2);
    expect(paseo.deliveries[0]).toEqual(paseo.deliveries[1]);
    expect(paseo.agents.get(agentId)?.sent).toEqual([expect.stringContaining("Looks good")]);
    expect((await manager.list()).find(row => row.id === run.id)).toMatchObject({ reported: true, pending: null });
  });

  it("keeps a closed, restorable coordinator while its child finishes and reopens it for the report", async () => {
    const { run, agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    paseo.finish(agentId, "Waiting for results.");
    paseo.agents.get(agentId)!.status = "closed";
    await manager.tick();
    expect(await status(run.id)).toBe("running");
    expect(paseo.deliveries).toHaveLength(0);
    paseo.finish(child.current!.agentId, "Looks good");
    await manager.tick();
    await manager.tick();
    expect(paseo.deliveries).toMatchObject([{ id: agentId, text: expect.stringContaining("Looks good") }]);
    paseo.finish(agentId, "All integrated.");
    await manager.tick();
    expect(await status(run.id)).toBe("delivered");
  });

  it("does not let a waiting coordinator hold the only slot", async () => {
    const tight = new RunManager({
      port: paseo,
      store: new VersionedStore({ dir: directory, name: "tight", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
      attempts: new AttemptJournal(directory, () => START),
      readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings,
      clock: () => START, maxConcurrent: 1,
    });
    const run = await tight.submit({ prompt: "Coordinate", cwd: "/work/repo" });
    const child = await tight.delegate(run.current!.agentId, { title: "Work", prompt: "Do it", role: "reviewer", capability: "review" });
    expect(child.status).toBe("running");
  });

  it("stops the delegated tasks when the coordinator run is stopped", async () => {
    const { run, agentId } = await root();
    const child = await manager.delegate(agentId, { title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
    await manager.cancel(run.id);
    expect(await status(child.id)).toBe("cancelled");
    expect(paseo.stopped).toEqual([child.current!.agentId]);
  });

  it("keeps the writer reservation when a native stop fails and releases it on retry", async () => {
    const { agentId } = await root();
    const writer = await manager.delegate(agentId, { title: "First", prompt: "Edit first" });
    const second = await manager.delegate(agentId, { title: "Second", prompt: "Edit second" });
    paseo.rejectedStops = true;
    await expect(manager.cancelChild(agentId, writer.id)).rejects.toThrow("temporary stop failure");
    await manager.tick();
    expect(await status(writer.id)).toBe("running");
    expect(await status(second.id)).toBe("queued");
    paseo.rejectedStops = false;
    await manager.cancelChild(agentId, writer.id);
    await manager.tick();
    expect(paseo.stopped).toEqual([writer.current!.agentId]);
    expect(await status(second.id)).toBe("running");
  });

  describe("coordinator tools", () => {
    const summary = (run: RunRecord) => childSummary(run);
    const context = (agentId: string): AgentToolContext => ({ agent: { id: agentId } as never, paseo: {} as never, notifications: {} as never, signal: new AbortController().signal });
    const tool = (tools: AgentToolDefinition[], name: string) => tools.find(entry => entry.name === name)!;

    it("delegates, lists and stops through the same limits and never accepts a provider", async () => {
      const { agentId } = await root();
      const tools = delegationTools({
        delegate: async (id, input) => summary(await manager.delegate(id, input)),
        children: async id => (await manager.children(id)).map(summary),
        cancel: async (id, child) => summary(await manager.cancelChild(id, child)),
        authority: id => manager.authority(id),
        recordReview: (id, input) => manager.recordReview(id, input),
      });
      expect(tools.map(entry => entry.name)).toEqual(["zelqio_delegate", "zelqio_review", "zelqio_authority", "zelqio_status", "zelqio_wait", "zelqio_cancel"]);

      const delegate = tool(tools, "zelqio_delegate");
      expect(delegate.input.safeParse({ title: "x", prompt: "y", provider: "other" }).success).toBe(false);
      const parsed = delegate.input.parse({ title: "Review", prompt: "Review it", role: "reviewer", capability: "review" });
      const result = await delegate.execute(parsed, context(agentId));
      expect(result.isError).toBeUndefined();
      const listing = await tool(tools, "zelqio_status").execute({}, context(agentId));
      expect(listing.text).toContain("Review");
      expect(listing.structuredContent).toEqual({ children: [expect.objectContaining({ title: "Review", status: "running" })] });
      const child = (await manager.children(agentId))[0];
      paseo.finish(child.current!.agentId, "Reviewed.");
      await manager.onAgentUpdate(child.current!.agentId);
      const waited = await tool(tools, "zelqio_wait").execute({ timeoutSeconds: 1 }, context(agentId));
      expect(waited.structuredContent).toEqual({ children: [expect.objectContaining({ status: "delivered", result: "Reviewed." })] });

      const refused = await delegate.execute(parsed, context("agent-someone-else"));
      expect(refused.isError).toBe(true);
    });

    it("gives the coordinator the recorded commits in the data and in the text, and nothing it did not record", async () => {
      const base = "a".repeat(40), work = "b".repeat(40), merged = "c".repeat(40), claimed = "d".repeat(40);
      const { agentId } = await root();
      const child = await manager.delegate(agentId, { title: "Edit", prompt: "Edit", capability: "implement" });
      paseo.finish(child.current!.agentId, `Committed ${claimed}.`);
      await manager.tick();
      const stored = (await manager.children(agentId))[0];
      const gitPlan = { source: directory, repository: "repo", branch: "feat/edit", baseRef: "refs/heads/main", baseSha: base, workspaceKey: "key" };
      const view = (delivery: RunRecord["delivery"], head?: string) => childSummary({ ...stored, gitPlan, delivery }, head).git;

      expect(view({ state: "local", sha: work })).toEqual({ baseSha: base, delivery: "local", deliveredSha: work });
      // The integrated head is its own value, shown only for a task recorded as integrated.
      expect(view({ state: "integrated", sha: work }, merged)).toEqual({ baseSha: base, delivery: "integrated", deliveredSha: work, integratedHead: merged });
      expect(view({ state: "local", sha: work }, merged)).not.toHaveProperty("integratedHead");
      expect(view({ state: "blocked", sha: work, reason: "integration_conflict" })).toEqual({ baseSha: base, delivery: "blocked", reason: "integration_conflict", candidateSha: work });
      expect(view({ state: "no_changes", sha: base })).toEqual({ baseSha: base, delivery: "no_changes" });
      expect(view({ state: "pending", sha: work })).toEqual({ baseSha: base, delivery: "pending" });
      expect(view(undefined)).toEqual({ baseSha: base, delivery: "not_recorded" });
      expect(view({ state: "local" })).toEqual({ baseSha: base, delivery: "local" });
      // A record from before managed Git stays without any Git claim.
      expect(childSummary({ ...stored, gitPlan: undefined, delivery: undefined })).not.toHaveProperty("git");

      let record: RunRecord = { ...stored, gitPlan, delivery: { state: "pending" } };
      let reads = 0;
      const tools = delegationTools({
        delegate: async () => childSummary(record), cancel: async () => childSummary(record),
        children: async () => {
          if (++reads === 2) record = { ...record, delivery: { state: "integrated", sha: work } };
          return [childSummary(record, merged)];
        },
        authority: id => manager.authority(id), recordReview: (id, input) => manager.recordReview(id, input),
      });
      const waited = await tool(tools, "zelqio_wait").execute({ timeoutSeconds: 5 }, context(agentId));
      expect(reads).toBe(2);
      const listed = await tool(tools, "zelqio_status").execute({}, context(agentId));
      for (const output of [waited, listed]) {
        expect(output.structuredContent).toEqual({ children: [expect.objectContaining({ git: { baseSha: base, delivery: "integrated", deliveredSha: work, integratedHead: merged } })] });
        expect(output.text).toContain(`delivery integrated; base commit ${base}; delivered commit ${work}; coordinator branch after integration ${merged}`);
        expect(output.text).toContain("records no test or CI results");
      }
      // A listing that stalls cannot hold the wait past its timeout: the last one read is returned.
      let polls = 0;
      const stalling = delegationTools({
        delegate: async () => childSummary(record), cancel: async () => childSummary(record),
        children: () => (++polls === 1 ? Promise.resolve([childSummary({ ...record, delivery: { state: "pending" } })]) : new Promise<never>(() => {})),
        authority: id => manager.authority(id), recordReview: (id, input) => manager.recordReview(id, input),
      });
      const stalled = await tool(stalling, "zelqio_wait").execute({ timeoutSeconds: 2 }, context(agentId));
      expect(polls).toBe(2);
      expect(stalled.text).toContain("delivery pending");

      record = { ...record, delivery: undefined };
      expect((await tool(tools, "zelqio_status").execute({}, context(agentId))).text).toContain("delivered commit not recorded");
    });

    it("lists only the coordinator's own tasks", async () => {
      const { agentId } = await root();
      await manager.delegate(agentId, { title: "Edit", prompt: "Edit", capability: "implement" });
      expect(await manager.children(agentId)).toHaveLength(1);
      expect(await manager.children("agent-someone-else")).toEqual([]);
    });
  });
  describe("coordinator authority", () => {
    const task = { title: "Write tests", prompt: "Write the tests", role: "qa", capability: "test" as const };

    it("reports the live root as authoritative and never grants an unknown agent", async () => {
      const { agentId } = await root();
      expect((await manager.authority(agentId)).verdict).toEqual({ status: "unverified", reason: "no_session_binding" });
      expect((await manager.reconcileRoot(agentId)).verdict).toEqual({ status: "authoritative", epoch: 1 });
      expect((await manager.authority(agentId)).verdict).toEqual({ status: "authoritative", epoch: 1 });
      expect((await manager.authority("agent-someone-else")).verdict).toEqual({ status: "unverified", reason: "no_lease" });
    });

    it("reconciles a provider switch under the same agent in one save, without creating a second coordinator", async () => {
      const { run, agentId } = await root();
      settings = { ...settings, providers: { ...settings.providers, beta: { use: "primary", funding: "subscription" } } };
      await manager.reconcileRoot(agentId);
      const live = paseo.agents.get(agentId)!;
      Object.assign(live, { provider: "beta", model: "beta-model", sessionId: "session-new" });

      const before = await manager.list();
      expect((await manager.authority(agentId)).verdict).toEqual({ status: "reconcile", reason: "provider_switched" });
      expect(await manager.list()).toEqual(before);

      const report = await manager.reconcileRoot(agentId);
      expect(report.verdict).toEqual({ status: "authoritative", epoch: 1 });
      const [stored] = await manager.list();
      expect(stored).toMatchObject({ id: run.id, status: "running", attempts: 1, current: { agentId, provider: "beta", model: "beta-model", sessionId: "session-new" } });
      expect(stored.history.at(-1)).toMatchObject({ kind: "reconciled", note: "provider changed from alpha/alpha-model" });
      expect(await manager.list()).toHaveLength(1);
    });

    it("lets a coordinator whose provider changed keep delegating without owner action", async () => {
      const { agentId } = await root();
      settings = { ...settings, providers: { ...settings.providers, beta: { use: "primary", funding: "subscription" } } };
      Object.assign(paseo.agents.get(agentId)!, { provider: "beta", model: "beta-model", sessionId: "session-new" });
      await expect(manager.delegate(agentId, task)).resolves.toMatchObject({ status: "running" });
    });

    it("records the coordinator lease at launch and clears it when the run is cancelled", async () => {
      const { run, agentId } = await root();
      expect((await manager.list())[0].lease).toMatchObject({ epoch: 1, agentId });
      await manager.cancel(run.id);
      expect((await manager.list())[0].lease).toBeUndefined();
    });

    it("rejects the previous coordinator after its agent is replaced", async () => {
      const { run, agentId } = await root();
      await manager.reconcileRoot(agentId);
      Object.assign(paseo.agents.get(agentId)!, { status: "closed", restorable: false });
      await manager.tick();
      const latest = (await manager.list()).find(entry => entry.id === run.id)!;
      expect(latest.attempts).toBe(2);
      expect(latest.current!.agentId).not.toBe(agentId);
      expect(latest.lease).toMatchObject({ epoch: 2, agentId: latest.current!.agentId });
      await expect(manager.delegate(agentId, task)).rejects.toThrow("Only a coordinator run");
      await expect(manager.delegate(latest.current!.agentId, task)).resolves.toMatchObject({ status: "running" });
    });

    it("never reopens a terminal run or delegates from it", async () => {
      const { run, agentId } = await root();
      await manager.cancel(run.id);
      Object.assign(paseo.agents.get(agentId)!, { provider: "beta", model: "beta-model", sessionId: "session-new" });
      expect((await manager.reconcileRoot(agentId)).verdict).toEqual({ status: "unverified", reason: "lease_expired" });
      expect((await manager.list())[0].status).toBe("cancelled");
      await expect(manager.delegate(agentId, task)).rejects.toThrow("Only a coordinator run");
    });

    it("refuses to delegate when the runtime cannot say which provider session is serving the agent", async () => {
      const { agentId } = await root();
      Object.assign(paseo.agents.get(agentId)!, { provider: undefined, sessionId: undefined });
      expect((await manager.authority(agentId)).verdict).toEqual({ status: "unverified", reason: "no_session_binding" });
      await expect(manager.delegate(agentId, task)).rejects.toThrow("authority is not confirmed");
      await expect(manager.cancelChild(agentId, "run-x")).rejects.toThrow("not found");
    });

    it.each(["local", "consumption"] as const)("does not reconcile into a model declared as %s", async funding => {
      const { agentId } = await root();
      await manager.reconcileRoot(agentId);
      settings = { ...settings, providers: { ...settings.providers, beta: { use: "primary", funding: "subscription", modelFunding: { "beta-model": funding } } } };
      Object.assign(paseo.agents.get(agentId)!, { provider: "beta", model: "beta-model", sessionId: "session-new" });
      expect((await manager.reconcileRoot(agentId)).verdict).toEqual({ status: "reconcile", reason: "provider_switched" });
      expect((await manager.list())[0].current).toMatchObject({ provider: "alpha" });
      await expect(manager.delegate(agentId, task)).rejects.toThrow("authority is not confirmed");
    });

    it("does not reconcile a model-only switch into a local-funded model", async () => {
      const { agentId } = await root();
      await manager.reconcileRoot(agentId);
      settings = { ...settings, providers: { ...settings.providers, alpha: { use: "primary", funding: "subscription", modelFunding: { "alpha-local": "local" } } } };
      Object.assign(paseo.agents.get(agentId)!, { model: "alpha-local" });
      expect((await manager.authority(agentId)).verdict).toEqual({ status: "reconcile", reason: "model_switched" });
      expect((await manager.reconcileRoot(agentId)).verdict).toEqual({ status: "reconcile", reason: "model_switched" });
      expect((await manager.list())[0].current).toMatchObject({ provider: "alpha", model: "alpha-model" });
      await expect(manager.delegate(agentId, task)).rejects.toThrow("authority is not confirmed");
    });

    it("does not reconcile into a provider the owner did not declare", async () => {
      const { agentId } = await root();
      await manager.reconcileRoot(agentId);
      Object.assign(paseo.agents.get(agentId)!, { provider: "gamma", model: "gamma-model", sessionId: "session-new" });
      expect((await manager.reconcileRoot(agentId)).verdict).toEqual({ status: "reconcile", reason: "provider_switched" });
      expect((await manager.list())[0].current).toMatchObject({ provider: "alpha" });
      await expect(manager.delegate(agentId, task)).rejects.toThrow("authority is not confirmed");
    });

    it("blocks delegation from an unusable checkout but keeps the task's own changes recoverable", async () => {
      const observation = { path: "/work/repo", isGitCheckout: true, entryCount: 4, head: "a".repeat(40), baseReachable: true, registered: true, dirtyEntries: 3, claimedByOther: false };
      let observed: typeof observation = { ...observation, isGitCheckout: false, entryCount: 0, head: null as never, baseReachable: false, registered: false, dirtyEntries: 0 };
      const guarded = new RunManager({
        port: paseo, store: new VersionedStore({ dir: directory, name: "runs-guarded", version: 1, schema: runsState, defaults: () => ({ runs: [] }) }),
        attempts: new AttemptJournal(directory, () => START), git: { baseline: async () => null, inspectCheckout: async () => observed } as never,
        readCatalog: async () => catalog, readUsage: async () => null, readSettings: async () => settings, clock: () => START, maxConcurrent: 6,
      });
      const run = await guarded.submit({ prompt: "Build the feature", cwd: "/work/repo" });
      const agentId = run.current!.agentId;
      expect((await guarded.authority(agentId)).environment).toEqual({ status: "blocked", problems: ["not_a_git_checkout"] });
      await expect(guarded.delegate(agentId, task)).rejects.toThrow("cannot host work (not_a_git_checkout)");

      observed = observation;
      expect((await guarded.authority(agentId)).environment).toEqual({ status: "ready", recoverable: 3 });
      await expect(guarded.delegate(agentId, task)).resolves.toMatchObject({ status: "running" });
    });
  });
});
