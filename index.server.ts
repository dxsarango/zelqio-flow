import { homedir } from "node:os";
import { join } from "node:path";
import type { PaseoApi } from "@getpaseo/client";
import type { PluginServerContext } from "@getpaseo/plugin/server";
import { ApprovalRequests } from "./server/approval-requests";
import { AttemptJournal } from "./server/attempt-journal";
import { automaticRouting } from "./server/automatic-routing";
import { coordinationProjects, coordinationWorkspace } from "./server/coordination-projects";
import { coordinationOptionsRpc } from "./shared/coordination";
import { childSummary, delegationTools, missingCoordinationTools } from "./server/delegation-tools";
import { draftOrchestration } from "./shared/orchestration";
import { DeliveryNotices } from "./server/delivery-notice";
import { normalizeProjectKey, settingsForRun } from "./shared/scoped-settings";
import { GitDelivery } from "./server/git-delivery";
import { GitOperationJournal } from "./server/git-operation-journal";
import { paseoAgentPort } from "./server/paseo-agent-port";
import { platformPowerAdapter, PowerManager } from "./server/power-manager";
import { runsActivity, suspendAdapterFor, SuspendPlanner } from "./server/power-suspend";
import { readAgentsSignal } from "./server/power-signals";
import { paseoSnapshotSource, readCatalog } from "./server/providers";
import { handleZelqio } from "./server/rpc";
import { RunManager } from "./server/run-manager";
import { previewRouting } from "./server/routing-preview";
import { resolveRoles } from "./server/roles";
import { registerZelqioSettings } from "./server/settings";
import { deleteLocalState, exportRuns, purgeFinished } from "./server/retention";
import { getStatus } from "./server/status";
import { ProviderExhaustion } from "./server/provider-exhaustion";
import { VersionedStore } from "./server/store";
import { UsageCache } from "./server/usage";
import { providersListRpc } from "./shared/providers";
import { draftPreference } from "./shared/orchestration";
import { rolesListRpc, rolesSettingsDefinition } from "./shared/roles";
import { deliveriesDecideRpc, localRunsDecideRpc, localRunsProposeRpc, runsCancelRpc, runsListRpc, runsState, runsSubmitRpc } from "./shared/runs";
import { projectsListRpc, stateDeleteRpc, stateExportRpc, statePurgeRpc } from "./shared/local-state";
import { statusRpc } from "./shared/status";
import { powerCancelSuspendRpc, powerStateRpc, type PowerState } from "./shared/power";
import { linkedSessionsRpc } from "./shared/linked-sessions";
import { buildLinkedSessions, type NativeAgentView } from "./server/linked-sessions";
import { usageListRpc } from "./shared/usage";
import { routingPreviewRpc } from "./shared/routing-preview";
import { modelFundingOf } from "./shared/settings";
import { ZelqioError } from "./shared/errors";
import { evidencePreviewRpc } from "./shared/evidence-preview";
import { flowAvailabilityRpc, flowConnectionRpc, flowConnectRpc, flowEvidenceRpc, flowProjectsRpc, flowRunsAcknowledgeRpc, flowRunsGetRpc, flowRunsPageRpc } from "./shared/flow-snapshots";
import { activityGetRpc } from "./shared/activity";
import { localAvailabilityRpc } from "./shared/local-availability";
import { localPolicyRpc } from "./shared/local-policy";
import { ModelAvailability } from "./server/local-availability";
import { LocalPolicyUsage, PROTECTED_LOCAL_PATH_PATTERNS } from "./server/local-policy";
import { runsGetRpc, runsPageRpc } from "./shared/run-views";
import { sessionStateRpc } from "./shared/session-state";
import { buildRunDetail, buildRunPage } from "./server/run-views";
import { atRest, mergeReconciler, RunResolutions, unrest, type RestDeps } from "./server/run-resolutions";
import type { RunRecord } from "./shared/runs";
import { acknowledgementReviewer, acknowledgeRun, RunAcknowledgements, withdrawForAgent } from "./server/run-acknowledgements";
import { buildActivityView } from "./server/activity-view";
import { projectRunEvidence } from "./server/evidence-preview";

/** How often waiting and running runs are looked at. Overridable only through the environment, for tests. */
const DELEGATION_GUIDANCE = "Zelqio Flow can run parts of this work on other agents. Use zelqio_delegate for a self-contained task (name its role; Zelqio Flow picks the authorized model), zelqio_wait to wait for results and zelqio_status to review them. Delegated agents cannot delegate again. To have work reviewed independently, delegate a review task whose instructions name the full delivered commit hash exactly as zelqio_status shows it, read its result and record the verdict with zelqio_review. Do not delegate trivial work.";

const TICK_MS = Math.max(250, Number(process.env.ZELQIO_TICK_MS) || 30_000);
/** How often finished runs are checked against the retention policy. */
const PURGE_MS = Math.max(1_000, Number(process.env.ZELQIO_PURGE_MS) || 6 * 60 * 60_000);

/** Where the plugin keeps its own run state. Local only, never sent anywhere. */
function stateDirectory(): string {
  return process.env.ZELQIO_FLOW_HOME ?? join(homedir(), ".zelqio-flow");
}

export default function contribute(server: PluginServerContext) {
  let usage = new UsageCache();
  let catalogHash: string | undefined;
  let latest: PaseoApi | undefined;
  const remember = (paseo: PaseoApi) => {
    latest = paseo;
    return paseo;
  };
  const api = (): PaseoApi => {
    if (!latest) throw new ZelqioError("unavailable", "Paseo is not connected yet.");
    return latest;
  };

  const settings = registerZelqioSettings(server);
  server.registerSettings(draftPreference);
  const rolesStore = server.registerSettings(rolesSettingsDefinition);
  const readSettings = async () => {
    const saved = await settings.read();
    return saved.status === "ready" ? saved.values : null;
  };
  const readRoles = async () => {
    const saved = await rolesStore.read();
    return saved.status === "ready" ? saved.values : {};
  };

  const directory = stateDirectory();
  const runStore = new VersionedStore({ dir: directory, name: "runs", version: 1, schema: runsState, defaults: () => ({ runs: [] }) });
  const attempts = new AttemptJournal(directory);
  const resolutions = new RunResolutions(directory);
  const acknowledgements = new RunAcknowledgements(directory);
  const localPolicyUsage = new LocalPolicyUsage(directory);
  // The SDK adapter has no verified standing-policy sandbox. Leave that execution capability unavailable.
  const port = paseoAgentPort(api);
  const exhaustion = new ProviderExhaustion(directory);
  const availability = new ModelAvailability();
  const approvals = new ApprovalRequests(directory);
  const gitJournal = new GitOperationJournal(directory);
  const git = new GitDelivery(directory, undefined, undefined, undefined, async run => {
    const saved = await readSettings();
    return saved ? settingsForRun(saved, run) : null;
  }, approvals);
  const notices = new DeliveryNotices(directory, async notice => server.notifications.send(notice));
  const runs = new RunManager({
    port,
    localPolicyUsage,
    store: runStore,
    attempts,
    exhaustion,
    availability,
    git,
    announce: notices.announce,
    verifyCoordinationContext: true,
    readRoles,
    // Test-only overrides; production keeps the defaults.
    recheckMs: Number(process.env.ZELQIO_RECHECK_MS) || undefined,
    defaultWaitMs: Number(process.env.ZELQIO_DEFAULT_WAIT_MS) || undefined,
    stallMs: Number(process.env.ZELQIO_STALL_MS) || undefined,
    readCatalog: async () => {
      const catalog = await readCatalog(paseoSnapshotSource(api()));
      if (catalog.snapshotHash !== catalogHash) {
        catalogHash = catalog.snapshotHash;
        usage = new UsageCache();
      }
      return catalog;
    },
    readUsage: () => usage.read(() => api().providers.listUsage()).catch(() => null),
    readSettings,
  });

  const routeAutomatically = automaticRouting({
    readRoles,
    readCatalog: async () => readCatalog(paseoSnapshotSource(api())),
    readUsage: () => usage.read(() => api().providers.listUsage()).catch(() => null),
    readSettings,
  });

  const power = new PowerManager({
    adapter: platformPowerAdapter(),
    enabled: async () => (await readSettings())?.power.preventSleep ?? false,
  });
  // Suspend when finished: the real adapter needs an explicit daemon opt-in and the user-process signal is still unknown in production, so nothing suspends by default.
  const suspendAdapter = suspendAdapterFor();
  const suspendPlanner = new SuspendPlanner({
    adapter: suspendAdapter,
    observe: async () => {
      const optionEnabled = (await readSettings())?.power.suspendOnFinish === true;
      return {
        optionEnabled,
        runs: runsActivity((await runs.list()).map(run => run.status)),
        holdActive: power.holding,
        // Native agents of any source are read from Paseo; the user's own processes still need a platform adapter, and unknown never allows a suspension.
        // Every lifecycle is read, since an idle or failed agent can still wait on work, and only while the option is on.
        agents: optionEnabled
          ? await readAgentsSignal(cursor => api().agents.list({ filter: { includeInternal: true, includeBackground: true }, page: { limit: 100, cursor } }))
          : "unknown" as const,
        userProcesses: "unknown" as const,
      };
    },
  });
  const syncPower = async () => {
    await power.sync(await runs.hasWork());
    await suspendPlanner.sync();
  };
  const powerView = async (): Promise<PowerState> => {
    const settings = await readSettings();
    const preventSleep = settings?.power.preventSleep ?? false;
    return {
      preventSleep,
      suspendOnFinish: settings?.power.suspendOnFinish === true,
      holdRequested: preventSleep && await runs.hasWork(),
      holdActive: power.holding,
      suspendSupported: suspendAdapter.supported,
      request: suspendPlanner.current,
    };
  };

  /** Applies the retention policy from the settings. Runs between the manager's own mutations, never during one. */
  const purgeNow = async () => {
    const saved = await readSettings();
    if (!saved) throw new ZelqioError("unavailable", "Zelqio settings are unavailable.");
    return runs.maintain(() => purgeFinished({ store: runStore, attempts, gitJournal, approvals, resolutions, acknowledgements, notices, policy: saved.retention, now: Date.now() }));
  };
  let lastPurge = 0;
  const purgeWhenDue = async () => {
    if (Date.now() - lastPurge < PURGE_MS) return;
    lastPurge = Date.now();
    await purgeNow().catch(() => undefined);
  };

  let recovered: Promise<void> | undefined;
  let runtimeConnected = false;
  let storageRecovery: "recovered_from_backup" | undefined;
  const ready = (paseo: PaseoApi) => {
    remember(paseo);
    recovered ??= runStore.load({ backupOnly: true }).then(async loaded => {
      if (loaded.status === "recovered_from_backup") storageRecovery = loaded.status;
      await runs.recoverAfterRestart();
      await purgeWhenDue();
      runtimeConnected = true;
    }).catch(error => {
      recovered = undefined;
      throw error;
    });
    return recovered;
  };

  // The integrated head is only read for a task Zelqio Flow recorded as integrated; an unreadable record stays unknown.
  const summarize = async (run: Awaited<ReturnType<typeof runs.list>>[number]) =>
    childSummary(run, run.delivery?.state === "integrated" ? await git.integratedHead(run.id).catch(() => null) : null);
  const delegation = delegationTools({
    delegate: async (agentId, input) => summarize(await runs.delegate(agentId, input)),
    children: async agentId => Promise.all((await runs.children(agentId)).map(summarize)),
    cancel: async (agentId, childId) => summarize(await runs.cancelChild(agentId, childId)),
    // A new coordinator can ask before its launch has finished recording the session: let that finish, then only read.
    authority: async agentId => { await runs.sessionBound(agentId); return runs.authority(agentId); },
    recordReview: async (agentId, input) => runs.recordReview(agentId, input),
  });

  handleZelqio(server, statusRpc, getStatus);
  handleZelqio(server, providersListRpc, async (_input, { paseo }) => {
    const catalog = await readCatalog(paseoSnapshotSource(paseo));
    if (catalog.snapshotHash !== catalogHash) {
      catalogHash = catalog.snapshotHash;
      usage = new UsageCache();
    }
    return catalog;
  });
  handleZelqio(server, usageListRpc, (_input, { paseo }) => usage.read(() => paseo.providers.listUsage()));
  handleZelqio(server, routingPreviewRpc, async (input, { paseo }) => {
    const preferences = await readSettings();
    if (!preferences) throw new ZelqioError("unavailable", "Routing preferences are unavailable.");
    const catalog = await readCatalog(paseoSnapshotSource(paseo));
    return previewRouting(input, catalog, preferences, Date.now(), await readRoles());
  });
  handleZelqio(server, rolesListRpc, async () => ({ roles: resolveRoles(await readRoles()) }));

  handleZelqio(server, runsSubmitRpc, async (input, { paseo }) => {
    await ready(paseo);
    const { workspaceId, ...request } = input;
    if (!workspaceId && request.capability !== "coordinate") return runs.submit(request);
    const entries = (await paseo.workspaces.list()).entries;
    const candidates = entries.filter(entry => entry.workspaceDirectory &&
      normalizeProjectKey(entry.workspaceDirectory) === normalizeProjectKey(request.cwd));
    const entry = workspaceId ? entries.find(item => item.id === workspaceId) : candidates[0];
    if (!workspaceId) {
      if (entry && (!coordinationWorkspace(entries, entry.id) || candidates.some(item =>
        !item.projectRootPath || normalizeProjectKey(item.projectRootPath) !== normalizeProjectKey(entry.projectRootPath!) ||
        item.workspaceKind !== entry.workspaceKind || item.projectKind !== entry.projectKind))) {
        throw new ZelqioError("invalid_input", "Paseo could not verify the project for that directory.");
      }
      return runs.submit({ ...request, ...(entry ? { projectKey: normalizeProjectKey(entry.projectRootPath!) } : {}) }, entry);
    }
    const found = coordinationWorkspace(entries, workspaceId);
    if (!found || normalizeProjectKey(found.cwd) !== normalizeProjectKey(request.cwd)) {
      throw new ZelqioError("invalid_input", "That workspace is no longer open at that directory. Review it and start again.");
    }
    return runs.submit({ ...request, cwd: found.cwd, projectKey: found.key }, entry);
  });
  // Read-only: projects Paseo has open and what `runs.submit` would use for a coordinator there. It starts no runtime and never calls `remember`: that
  // would let the periodic maintenance run for a request that only reads.
  handleZelqio(server, coordinationOptionsRpc, async (input, { paseo }) => {
    const entries = await paseo.workspaces.list().then(result => result.entries, () => {
      throw new ZelqioError("unavailable", "Paseo could not list its projects.");
    });
    const projects = coordinationProjects(entries);
    const found = input.workspaceId ? coordinationWorkspace(entries, input.workspaceId)
      : input.projectKey ? projects.find(project => project.key === normalizeProjectKey(input.projectKey!)) : undefined;
    const entry = input.workspaceId ? entries.find(item => item.id === input.workspaceId)
      : found ? entries.find(item => item.workspaceDirectory && normalizeProjectKey(item.workspaceDirectory) === found.key) : undefined;
    if (input.workspaceId && !entry) throw new ZelqioError("not_found", "Paseo has no open workspace with that id.");
    if (input.projectKey && !found) throw new ZelqioError("not_found", "Paseo has no open project with that key.");
    const context = found ? await runs.coordinationContext(found.cwd, entry?.projectRootPath ?? found.key, entry, !!input.workspaceId) : null;
    const location = context?.location === "directory" && !entry ? "unverifiable" : context?.location;
    const preview = found ? await runs.previewCoordinator(found.cwd, {
      readCatalog: async () => readCatalog(paseoSnapshotSource(paseo)),
      readUsage: () => usage.read(() => paseo.providers.listUsage()).catch(() => null),
    }, found.key, location) : null;
    const recoveryProject = projects.some(project => project.key === context?.recoveryProject) ? context?.recoveryProject : undefined;
    return {
      projects: projects.map(({ key, name }) => ({ key, name })),
      selected: found && preview ? { key: found.key, cwd: found.cwd, preview, ...(recoveryProject ? { recoveryProject } : {}) } : null,
    };
  });
  // Per-task decisions remain separate from the standing policy and accept no caller-supplied approver.
  handleZelqio(server, localRunsProposeRpc, async (input, { paseo }) => {
    await ready(paseo);
    return runs.proposeLocal(input);
  });
  handleZelqio(server, localRunsDecideRpc, async (input, { paseo }) => {
    await ready(paseo);
    return runs.decideLocal(input);
  });
  handleZelqio(server, runsListRpc, async (_input, { paseo }) => {
    await ready(paseo);
    await runs.tick();
    await syncPower().catch(() => undefined);
    return { runs: await runs.list(), ...(storageRecovery ? { storageRecovery } : {}) };
  });
  // Bounded, conversation-free views of the same records. Same freshness as runs.list (tick and power sync), no other effect.
  const fresh = async (paseo: PaseoApi) => {
    await ready(paseo);
    await runs.tick();
    await syncPower().catch(() => undefined);
  };
  handleZelqio(server, runsPageRpc, async (input, { paseo }) => {
    await fresh(paseo);
    return buildRunPage(await runs.list(), input, Date.now, await resolutions.read(), await acknowledgements.read());
  });
  handleZelqio(server, runsGetRpc, async (input, { paseo }) => {
    await fresh(paseo);
    return buildRunDetail(await runs.list(), input.id, Date.now, await resolutions.read(), await acknowledgements.read());
  });
  // Read-only and side-effect free: the composer indicator must not tick, reconcile or advance a lease just by being open.
  handleZelqio(server, sessionStateRpc, input => runs.sessionState(input.runId));
  const readFlowRuns = async () => (await runStore.snapshot()).runs;
  // Read-only view of native conversations that carry the Automatic intent and are working without a live run. It starts no
  // runtime, adopts nothing and writes nothing: the same snapshot freshness as the other Flow reads.
  handleZelqio(server, linkedSessionsRpc, async (_input, { paseo }) => {
    const agents: NativeAgentView[] = [];
    let complete = true;
    try {
      let cursor: string | undefined;
      for (let page = 0; page < 3; page += 1) {
        const result = await paseo.agents.list({ filter: { includeBackground: false }, page: { limit: 100, cursor } });
        for (const { agent } of result.entries) {
          const stamp = (value: unknown) => typeof value === "string" ? Date.parse(value) || null : null;
          agents.push({
            id: agent.id, status: String(agent.status), cwd: agent.cwd ?? "", title: typeof agent.title === "string" ? agent.title : null,
            provider: typeof agent.provider === "string" ? agent.provider : null, model: typeof agent.model === "string" ? agent.model : null,
            updatedAt: stamp(agent.updatedAt), turnStartedAt: stamp(agent.activeTurn?.startedAt), pendingPermissions: agent.pendingPermissions?.length ?? 0,
            archived: Boolean(agent.archivedAt), parentAgentId: agent.labels?.["paseo.parent-agent-id"] ?? null,
            metadata: agent.metadata ?? {},
          });
        }
        if (!result.pageInfo.hasMore) break;
        cursor = result.pageInfo.nextCursor ?? undefined;
        if (!cursor || page === 2) { complete = false; break; }
      }
    } catch {
      complete = false;
    }
    return buildLinkedSessions(agents, await readFlowRuns(), Date.now(), complete);
  });
  handleZelqio(server, flowConnectionRpc, async () => ({ connected: runtimeConnected }));
  const rest: RestDeps = { snapshot: agentId => port.snapshot(agentId), queue: async agentId => await port.queue?.(agentId) ?? null,
    openWork: (run, expected) => git.openWork(run, expected) };
  const openOf = (run: RunRecord) => unrest(run, undefined, { ...rest, openWork: entry => git.heldWork(entry) });
  // Not awaited by the hooks: it takes its turn between the manager's mutations.
  const seenNoLonger = (agentId: string) =>
    void runs.maintain(() => withdrawForAgent({ runs: readFlowRuns, acknowledgements }, agentId)).catch(() => undefined);
  handleZelqio(server, flowConnectRpc, async (_input, { paseo }) => {
    await fresh(paseo);
    return { connected: true as const };
  });
  handleZelqio(server, flowRunsPageRpc, async input => buildRunPage(await readFlowRuns(), input, Date.now, await resolutions.read(), await acknowledgements.read()));
  handleZelqio(server, flowRunsGetRpc, async input => buildRunDetail(await readFlowRuns(), input.id, Date.now, await resolutions.read(), await acknowledgements.read()));
  handleZelqio(server, flowRunsAcknowledgeRpc, async (input, { paseo }) => {
    await ready(paseo);
    await runs.maintain(() => acknowledgeRun({ runs: readFlowRuns, acknowledgements, open: openOf, clock: Date.now }, input));
    return { acknowledged: true as const };
  });
  handleZelqio(server, powerStateRpc, async (_input, { paseo }) => {
    await ready(paseo);
    return powerView();
  });
  handleZelqio(server, powerCancelSuspendRpc, async () => {
    const cancelled = suspendPlanner.cancel();
    return { cancelled, state: await powerView() };
  });
  handleZelqio(server, runsCancelRpc, async (input, { paseo }) => {
    await ready(paseo);
    return runs.cancel(input.id);
  });

  // Read-only: projects what the run record already holds. No GitHub, no commands, no writes.
  const readEvidence = (records: Awaited<ReturnType<typeof runs.list>>, runId: string) => {
    const run = records.find(item => item.id === runId);
    if (!run) throw new ZelqioError("not_found", "The run does not exist.");
    return projectRunEvidence(run, Date.now) ?? { available: false, reason: "no_candidate" } as const;
  };
  handleZelqio(server, flowEvidenceRpc, async input => readEvidence(await readFlowRuns(), input.runId));
  handleZelqio(server, evidencePreviewRpc, async (input, { paseo }) => {
    await ready(paseo);
    return readEvidence(await runs.list(), input.runId);
  });

  // Read-only: projects only the run records the plugin holds. The only caller input is an optional limit.
  handleZelqio(server, activityGetRpc, async (input, { paseo }) => {
    await ready(paseo);
    return buildActivityView(await runs.list(), input.limit, Date.now);
  });

  // Read-only: probes (honoring the 15 s cache) only the models whose settings configure a probe URL. Never starts or stops a server.
  handleZelqio(server, localAvailabilityRpc, async (_input, { paseo }) => {
    await ready(paseo);
    const saved = await readSettings();
    const probes = Object.entries(saved?.providers ?? {}).filter(([, setting]) => setting.use !== "off")
      .flatMap(([provider, setting]) => Object.entries(setting.availability ?? {}).map(([model, { probeUrl }]) => ({ provider, model, probeUrl })));
    const models = await Promise.all(probes.map(({ provider, model, probeUrl }) => availability.check(provider, model, probeUrl)));
    return { models, events: availability.events() };
  });
  handleZelqio(server, flowAvailabilityRpc, async ({ provider }) => {
    const saved = await readSettings();
    const config = saved && Object.hasOwn(saved.providers, provider) ? saved.providers[provider] : undefined;
    if (!config || config.use === "off") return { models: [], events: [] };
    const probes = Object.entries(config.availability ?? {}).filter(([model]) =>
      modelFundingOf(config, model) === "local" && (config.models?.includes(model) ?? true));
    const models = await Promise.all(probes.map(([model, { probeUrl }]) => availability.check(provider, model, probeUrl)));
    return { models, events: availability.events().filter(event => event.provider === provider && models.some(model => model.model === event.model)) };
  });
  // Read-only: reports the configured local policy and the grants already recorded for its window.
  handleZelqio(server, localPolicyRpc, async () => {
    const settings = await readSettings();
    if (!settings) throw new ZelqioError("unavailable", "Zelqio settings are unavailable.");
    const policy = settings.localExecution;
    const now = Date.now();
    const records = await runs.list();
    const id = policy.id ?? null;
    const expiresAt = policy.expiresAt ?? null;
    const usage = id ? await localPolicyUsage.count(id).catch(() => null) : 0;
    const runsGranted = usage ?? 0;
    const maxRuns = policy.scope?.maxRuns ?? 20;
    const valid = !!port.createPolicyAgent && usage !== null && (policy.mode === "allow_temporarily" || policy.mode === "allow_always") &&
      !!id && !!policy.scope && policy.grantedAt !== undefined && now >= policy.grantedAt &&
      (expiresAt === null || now < expiresAt) && runsGranted < maxRuns;
    return {
      mode: policy.mode, id, scope: policy.scope ?? null, grantedAt: policy.grantedAt ?? null, expiresAt,
      remainingMs: expiresAt === null ? null : Math.max(0, expiresAt - now), valid, runsGranted,
      maxRuns,
      effectiveMode: valid || policy.mode === "deny" ? policy.mode : "ask_per_task",
      activeLocalRuns: records.filter(run => !!run.local && (run.status === "running" || run.status === "waiting_quota")).length,
      protectedPaths: [...PROTECTED_LOCAL_PATH_PATTERNS],
    };
  });

  // The server records an unverified local owner confirmation.
  handleZelqio(server, deliveriesDecideRpc, async (input, { paseo }) => {
    await ready(paseo);
    const run = (await runs.list()).find(item => item.id === input.runId);
    if (!run) throw new ZelqioError("not_found", "The run does not exist.");
    if (!await git.decideApproval(run, input)) throw new ZelqioError("invalid_input", "No pending approval matches this candidate.");
    return run;
  });
  handleZelqio(server, stateExportRpc, async (_input, { paseo }) => {
    await ready(paseo);
    return exportRuns(await runs.list());
  });
  handleZelqio(server, statePurgeRpc, async (_input, { paseo }) => {
    await ready(paseo);
    return purgeNow();
  });
  handleZelqio(server, stateDeleteRpc, async (_input, { paseo }) => {
    await ready(paseo);
    return runs.maintain(() => deleteLocalState({ directory, store: runStore, attempts }));
  });
  const readProjects = async (paseo: PaseoApi, records: Awaited<ReturnType<typeof runs.list>>) => {
    const known = new Map<string, string | null>();
    for (const run of records) known.set(run.projectKey ?? normalizeProjectKey(run.cwd), null);
    // Paseo's own projects add a readable name; if it cannot be asked, the projects of earlier runs still show.
    for (const entry of await paseo.workspaces.list().then(result => result.entries, () => [])) {
      known.set(normalizeProjectKey(entry.projectRootPath), entry.projectDisplayName);
    }
    const projects = [...known].filter(([key]) => key.length <= 400).sort(([a], [b]) => a.localeCompare(b)).slice(0, 200);
    return { projects: projects.map(([key, name]) => ({ key, name })) };
  };
  handleZelqio(server, flowProjectsRpc, async (_input, { paseo }) => readProjects(paseo, await readFlowRuns()));
  handleZelqio(server, projectsListRpc, async (_input, { paseo }) => {
    await ready(paseo);
    return readProjects(paseo, await runs.list());
  });

  // With Automatic on in the native New Agent / New Workspace screens, Zelqio chooses the model at creation.
  const removeCreateBefore = server.addHook("agent.create.before", async (payload, { paseo }) => {
    remember(paseo);
    const routed = await routeAutomatically(payload.request as never);
    return routed as typeof payload.request;
  });
  // ... and keeps looking after that agent: limits are handled and the answer is delivered, like a submitted request.
  const removeCreateAfter = server.addHook("agent.create.after", async ({ agent }, { paseo }) => {
    await ready(paseo);
    if (draftOrchestration(agent.metadata) !== "automatic" || Object.hasOwn(agent.metadata, "zelqio.run")) return;
    // An agent created with a parent (a worker or any native agent spawning descendants) is never a root run.
    if (agent.parentAgentId) return;
    const routing = agent.metadata["zelqio-flow.routing"] as { provider?: string; model?: string } | undefined;
    const provider = routing?.provider ?? agent.provider;
    await runs.adopt({ agentId: agent.id, provider, model: routing?.model ?? "", cwd: agent.cwd }).catch(() => undefined);
  });

  // Only a coordinator gets the delegation tools: a submitted run or an Automatic agent, never a delegated one.
  const removeOpen = server.addHook("agent.open.before", async ({ request }, { paseo }) => {
    remember(paseo);
    // A run that asked for a local model is never a coordinator, on any provider.
    const delegated = Object.hasOwn(request.metadata, "zelqio.parent") || Object.hasOwn(request.metadata, "zelqio.local");
    const coordinator = !delegated && (Object.hasOwn(request.metadata, "zelqio.run") || draftOrchestration(request.metadata) === "automatic");
    if (!coordinator) return request;
    // A history open is not a turn: its capabilities say nothing about what the agent will have.
    const missing = request.purpose === "history" ? undefined : missingCoordinationTools(request.capabilities);
    if (missing) runs.sessionTools(request.agentId, missing);
    // Guidance about tools the session will not have would only mislead the model.
    return { ...request, tools: [...request.tools, ...delegation],
      appendSystemPrompt: [...(request.appendSystemPrompt ?? []), ...(missing?.length ? [] : [DELEGATION_GUIDANCE])] };
  });

  // A finished or failed turn is the moment a limit shows up, so react to it right away.
  const removeHook = server.addHook("agent.turn.after", async ({ agent, outcome }, { paseo }) => {
    await ready(paseo);
    await runs.onAgentUpdate(agent.id, outcome.kind === "failed" ? { error: outcome.error } : undefined);
    seenNoLonger(agent.id);
  });
  // The time a request waits for a person is recorded so it can be told apart from the time the agent worked.
  const removePermissionBefore = server.addHook("agent.permission.before", async ({ agent, request }, { paseo }) => {
    await ready(paseo);
    runs.permissionRequested(agent.id, request.id, request.name);
    seenNoLonger(agent.id);
  });
  const removePermissionAfter = server.addHook("agent.permission.after", async ({ agent, requestId, resolution }, { paseo }) => {
    await ready(paseo);
    await runs.permissionResolved(agent.id, requestId, resolution.behavior);
  });
  // Merges made outside Zelqio Flow are looked for apart from the manager's queue: a slow GitHub read holds nothing back.
  const reconcileMerges = mergeReconciler({
    runs: readFlowRuns, resolutions, clock: Date.now,
    exclusive: work => runs.maintain(work),
    observe: async run => {
      const saved = await readSettings();
      return saved ? git.observeMerged(run, settingsForRun(saved, run)) : null;
    },
    quiet: (run, found) => atRest(run, found, rest),
  });
  const reviewMarks = acknowledgementReviewer({ runs: readFlowRuns, acknowledgements, open: openOf, exclusive: work => runs.maintain(work), clock: Date.now });
  const timer = setInterval(() => {
    // Without a connection no agent can be read, and every recorded merge would be withdrawn for nothing.
    if (latest) void reconcileMerges().catch(() => undefined);
    if (latest) void reviewMarks().catch(() => undefined);
    if (latest) void fresh(latest).then(purgeWhenDue).catch(() => undefined);
  }, TICK_MS);
  timer.unref?.();

  return () => {
    clearInterval(timer);
    void power.release();
    removeHook();
    removePermissionBefore();
    removePermissionAfter();
    removeCreateBefore();
    removeCreateAfter();
    removeOpen();
  };
}
