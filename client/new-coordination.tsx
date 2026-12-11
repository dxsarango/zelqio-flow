import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { coordinationOptionsRpc, usableCoordinationLocation, type CoordinatorPreview } from "../shared/coordination";
import { unwrapResult } from "../shared/rpc";
import { runsSubmitRpc } from "../shared/runs";
import { baseChoice, basePickFor, baseStanding, baseToken, branchOfRef, chosenBase, draftProject, goalLimit, keyFor, outcomeOfError, outcomeOfRun, pinProject, settleKey, startBlocker, type BaseChoice, type BasePick, type StartOutcome } from "./coordination-view";
import { Button, Line, Panel, type Colors } from "./flow-ui";
import { messages } from "./translations";

const reasonKeys = [
  "provider_off", "provider_unavailable", "no_models", "model_unselectable", "funding_unknown", "funding_mismatch",
  "consumption", "local", "local_authorization_required", "local_role_excluded", "exhausted", "quota_exhausted",
  "quota_reserved", "quota_unknown", "quota_reset_unconfirmed",
] as const;
type ReasonKey = typeof reasonKeys[number];
const isReason = (reason: string): reason is ReasonKey => (reasonKeys as readonly string[]).includes(reason);

/**
 * The draft and the request of New coordination. The screen holds it, so switching sections or widths keeps the goal,
 * and one request is in flight at most. Nothing is read until the panel is opened.
 */
export function useNewCoordination({ host, navigation, project, onRun }: Pick<PluginScreenProps, "host" | "navigation"> & {
  project: string | null;
  onRun(runId: string): void;
}) {
  const readOptions = useRpc(coordinationOptionsRpc);
  const submit = useRpc(runsSubmitRpc);
  const [open, setOpen] = useState(false);
  const [chosen, setChosen] = useState<string | null>(null);
  /** Set when the panel was opened from a workspace: it fixes the project and the directory. */
  const [workspaceId, setWorkspaceId] = useState<string | null>(null);
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<StartOutcome | null>(null);
  const [started, setStarted] = useState<{ runId: string; agentId: string } | null>(null);
  const [basePick, setBasePick] = useState<BasePick | null>(null);
  /** The base the person had in front of them when they wrote the goal or picked one. */
  const [seen, setSeen] = useState<string | null>(null);
  const [moved, setMoved] = useState(false);
  const inFlight = useRef(false);
  const requests = useRef(new Map<string, string>());
  const list = useQuery({
    queryKey: ["zelqio.coordination.projects", host.id],
    queryFn: async () => unwrapResult(await readOptions({})),
    enabled: open, retry: false, refetchOnMount: "always",
  });
  const projects = list.data?.projects ?? [];
  const draft = workspaceId ? null : draftProject(projects.map(item => item.key), chosen, project);
  const detail = useQuery({
    queryKey: ["zelqio.coordination.preview", host.id, workspaceId, draft],
    queryFn: async () => unwrapResult(await readOptions(workspaceId ? { workspaceId } : { projectKey: draft! })),
    enabled: open && (workspaceId !== null || draft !== null), retry: false, refetchOnMount: "always", refetchInterval: 15_000,
  });
  const selected = workspaceId ? detail.data?.selected?.key ?? null : draft;
  const preview = detail.data?.selected?.preview ?? null;
  const cwd = detail.data?.selected?.cwd ?? null;
  const recoveryProject = detail.data?.selected?.recoveryProject;
  const contextUnavailable = !!workspaceId && detail.isSuccess && !detail.data.selected;
  const failure = list.error ?? (selected || workspaceId ? detail.error : null);
  const blocker = startBlocker({ project: selected, goal, preview, failed: failure !== null });
  const base = preview?.base ?? null;
  const picked = basePickFor(basePick, selected, base);
  // Keep the pick through loading, but discard it once a different project or checkout is known.
  if (basePick && ((selected && basePick.project !== selected) || (base && picked === null))) setBasePick(null);
  const token = base ? baseToken(base, picked) : null;
  const openAgent = navigation?.openAgent;
  const conversation = (agentId: string) => openAgent ? () => openAgent({ agentId, serverId: host.id }) : null;
  const close = () => {
    setOpen(false);
    setGoal("");
    setChosen(null);
    setWorkspaceId(null);
    setOutcome(null);
    setBasePick(null);
    setSeen(null);
    setMoved(false);
  };
  const start = async () => {
    // The ref, not the state, refuses a second press that arrives before the next render.
    if (inFlight.current || blocker || !cwd) return;
    setChosen(current => pinProject(current, selected));
    // A refresh moved the base since it was seen: show it and let the next press decide.
    if (seen !== null && seen !== token) {
      setSeen(token);
      setMoved(true);
      return;
    }
    setMoved(false);
    inFlight.current = true;
    setBusy(true);
    setOutcome(null);
    const key = keyFor(requests.current, cwd, goal);
    let result: StartOutcome;
    try {
      result = outcomeOfRun(unwrapResult(await submit({
        prompt: goal.trim(), cwd, role: "orchestrator", capability: "coordinate", key,
        base: base ? chosenBase(base, picked) : null,
        ...(workspaceId ? { workspaceId } : {}),
      })));
    } catch (error) {
      result = outcomeOfError(error);
    }
    inFlight.current = false;
    setBusy(false);
    settleKey(requests.current, cwd, goal, result);
    if (result.kind !== "started") {
      setOutcome(result);
      // A refusal can mean the base moved: show it again before the next press.
      if (result.kind === "rejected") void detail.refetch();
      return;
    }
    close();
    setStarted({ runId: result.runId, agentId: result.agentId });
    onRun(result.runId);
    conversation(result.agentId)?.();
  };
  return {
    open, goal, busy, outcome, started, projects, selected, workspaceId, preview, cwd, blocker, failure, moved, picked,
    recoveryProject, contextUnavailable,
    useOriginalProject: () => {
      if (!recoveryProject || inFlight.current) return;
      setWorkspaceId(null);
      setChosen(recoveryProject);
      setOutcome(null);
      setBasePick(null);
      setSeen(null);
      setMoved(false);
    },
    pickBase: (choice: BaseChoice) => {
      if (!base || !selected) return;
      setBasePick({ choice, project: selected, directory: base.directory });
      setSeen(baseToken(base, choice));
      setMoved(false);
      setOutcome(null);
    },
    loadingProjects: list.isPending && open,
    show: () => { setStarted(null); setOpen(true); },
    /** Opens the panel for one workspace, keeping a goal already written. */
    showWorkspace: (id: string) => {
      if (inFlight.current || (open && workspaceId === id)) return;
      setStarted(null);
      setOpen(true);
      setWorkspaceId(id);
      setChosen(null);
      setOutcome(null);
      setBasePick(null);
      setSeen(null);
      setMoved(false);
    },
    close,
    start,
    // The placeholder is not a choice: only picking a project replaces a pinned one.
    choose: (key: string) => {
      if (!key) return;
      setChosen(key);
      if (key === selected) return;
      setOutcome(null);
      setBasePick(null);
      setSeen(null);
      setMoved(false);
    },
    write: (value: string) => { setChosen(current => pinProject(current, selected)); setSeen(current => current ?? token); setGoal(value); setOutcome(null); },
    retry: () => { void list.refetch(); if (selected || workspaceId) void detail.refetch(); },
    viewRun: (runId: string) => { close(); onRun(runId); },
    dismissStarted: () => setStarted(null),
    conversation,
  };
}

export type NewCoordination = ReturnType<typeof useNewCoordination>;

function Field({ label, children, colors }: { label: string; children: ReactNode; colors: Colors }) {
  return <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: 12, paddingVertical: 6, borderTopWidth: 1, borderColor: colors.border }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: 12, width: 100 }}>{label}</Text>
    <View style={{ flex: 1, minWidth: 0, gap: 2 }}>{children}</View>
  </View>;
}

function Value({ children, colors, muted, warning }: { children: ReactNode; colors: Colors; muted?: boolean; warning?: boolean }) {
  return <Text style={{ color: warning ? colors.statusWarning : muted ? colors.foregroundMuted : colors.foreground, fontSize: muted ? 11 : 12 }}>{children}</Text>;
}

function BaseOption({ checked, title, detail, warning, disabled, onPress, colors }: {
  checked: boolean; title: string; detail: string; warning?: boolean; disabled: boolean; onPress(): void; colors: Colors;
}) {
  return <Pressable accessibilityRole="radio" accessibilityState={{ checked, disabled }} accessibilityLabel={`${title}. ${detail}`}
    disabled={disabled} onPress={onPress} style={{ flexDirection: "row", gap: 8, paddingVertical: 4 }}>
    <Text style={{ color: checked ? colors.foreground : colors.foregroundMuted, fontSize: 12 }}>{checked ? "●" : "○"}</Text>
    <View style={{ flex: 1, minWidth: 0 }}>
      <Value colors={colors}>{title}</Value>
      <Value colors={colors} muted={!warning} warning={warning}>{detail}</Value>
    </View>
  </Pressable>;
}

function Preview({ preview, cwd, colors, picked, onPick, busy }: {
  preview: CoordinatorPreview; cwd: string; colors: Colors; picked: BaseChoice | null; onPick(choice: BaseChoice): void; busy: boolean;
}) {
  const { t } = useTranslation(messages);
  const coordinator = preview.coordinator;
  const base = preview.base;
  const standing = base ? baseStanding(base) : null;
  if (!usableCoordinationLocation(preview.workspace)) {
    return <Field colors={colors} label={t("coordination.directory")}>
      <Value colors={colors}>{cwd}</Value>
      <Value colors={colors} warning>{t(`coordination.workspace.${preview.workspace}`)}</Value>
    </Field>;
  }
  return <>
    <Field colors={colors} label={t("coordination.directory")}>
      <Value colors={colors}>{base?.directory ?? cwd}</Value>
      <Value colors={colors} muted>{t(`coordination.workspace.${preview.workspace}`)}</Value>
    </Field>
    {base ? <Field colors={colors} label={t("coordination.base")}>
      {base.integration ? <View accessibilityRole="radiogroup">
        <BaseOption colors={colors} disabled={busy} checked={baseChoice(base, picked) === "integration"} onPress={() => onPick("integration")}
          title={`${t("coordination.integrationBranch")}: ${base.integration.ref} @ ${base.integration.sha.slice(0, 8)}`}
          detail={t("coordination.asFetched")} />
        <BaseOption colors={colors} disabled={busy} checked={baseChoice(base, picked) === "current"} onPress={() => onPick("current")}
          title={`${t("coordination.openBranch")}: ${branchOfRef(base.ref)} @ ${base.sha.slice(0, 8)}`}
          warning={standing === "differs"} detail={t(standing === "differs" ? "coordination.baseDiffers" : "coordination.baseCurrent", { ...base.integration })} />
      </View> : <>
        <Value colors={colors}>{`${branchOfRef(base.ref)} @ ${base.sha.slice(0, 8)}`}</Value>
        <Value colors={colors} muted>{t("coordination.baseUnknown")}</Value>
      </>}
      {base.uncommitted ? <Value colors={colors} muted>{t("coordination.uncommitted", { count: base.uncommitted })}</Value> : null}
    </Field> : null}
    <Field colors={colors} label={t("coordination.coordinator")}>
      {coordinator ? <>
        <Value colors={colors}>{`${coordinator.provider} · ${coordinator.model}`}</Value>
        <Value colors={colors} muted>{t("coordination.toolsLater")}</Value>
      </> : <>
        <Value colors={colors} warning>{t("coordination.blocker.noCoordinator")}</Value>
        {preview.reasons.map(reason => <Value key={reason} colors={colors} muted>{isReason(reason) ? t(`coordination.reason.${reason}`) : reason}</Value>)}
      </>}
    </Field>
    <Field colors={colors} label={t("coordination.strategy")}>
      <Value colors={colors}>{t(`options.strategy.${preview.strategy}`)}</Value>
      <Value colors={colors} muted>{t(`coordination.source.${preview.strategySource}`)}</Value>
    </Field>
    <Field colors={colors} label={t("coordination.delivery")}>
      <Value colors={colors}>{`${t(`options.workflow.${preview.workflow}`)} · ${t(`options.mode.${preview.mode}`)}`}</Value>
    </Field>
    <Field colors={colors} label={t("coordination.authorizations")}>
      <Value colors={colors}>{`${t("coordination.remote")}: ${t(`options.remote.${preview.remoteAuthorization}`)}`}</Value>
      {preview.remoteAuthorizationNote ? <Value colors={colors} muted>{t(`prefs.scopes.notes.${preview.remoteAuthorizationNote}`)}</Value> : null}
      <Value colors={colors}>{`${t("coordination.localModels")}: ${t(`coordination.local.${preview.localExecution}`)}`}</Value>
      <Value colors={colors} muted>{t(`coordination.permissions.${preview.permissions}`)}</Value>
    </Field>
    <Field colors={colors} label={t("coordination.extraUsage")}>
      <Value colors={colors} warning={preview.extraUsage}>{t(preview.extraUsage ? "coordination.extraAllowed" : "coordination.extraOff")}</Value>
    </Field>
  </>;
}

export function NewCoordinationPanel({ state, colors }: { state: NewCoordination; colors: Colors }) {
  const { t } = useTranslation(messages);
  const { outcome, blocker, preview, projects, busy } = state;
  const empty = !state.workspaceId && !state.loadingProjects && !state.failure && projects.length === 0;
  // Escape closes on web. The text field stops its key events there, so it listens on its own; elsewhere Cancel is the way out.
  const dismiss = (key: string | undefined) => { if (key === "Escape" && !busy) state.close(); };
  const escape = { onKeyDown: (event: { key?: string }) => dismiss(event.key) } as object;
  const message = outcome ? outcome.kind === "accepted" ? t(`coordination.accepted.${outcome.state}`)
    : outcome.kind === "failed" ? [t("coordination.failed"), outcome.message].filter(Boolean).join(" ")
      : outcome.kind === "cancelled" ? t("coordination.cancelled")
      : outcome.kind === "rejected" ? `${t("coordination.rejected")} ${outcome.message}`
        : outcome.kind === "unknown" ? t("coordination.unknown") : null : null;
  return <View {...escape}>
    <Panel colors={colors} title={t("coordination.title")}>
      {state.loadingProjects ? <Line colors={colors} muted>{t("state.loading")}</Line> : null}
      {empty ? <Line colors={colors}>{t("coordination.noProjects")}</Line> : null}
      {state.workspaceId ? state.contextUnavailable ? null : <Line colors={colors}>{`${t("coordination.project")}: ${projects.find(item => item.key === state.selected)?.name ?? state.selected ?? t("state.loading")}`}</Line>
        : projects.length ? <SettingsSelect label={t("coordination.project")} value={state.selected ?? ""}
        options={[...(state.selected ? [] : [{ value: "", label: t("coordination.selectProject") }]), ...projects.map(item => ({ value: item.key, label: item.name || item.key }))]}
        onValueChange={state.choose} disabled={busy} /> : null}
      <View style={{ paddingHorizontal: 12, paddingVertical: 8, gap: 4 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("coordination.goal")}</Text>
        <TextInput autoFocus multiline onKeyPress={event => dismiss(event.nativeEvent.key)} value={state.goal} onChangeText={state.write} editable={!busy} maxLength={goalLimit}
          accessibilityLabel={t("coordination.goal")} placeholder={t("coordination.goalHint")} placeholderTextColor={colors.foregroundMuted}
          style={{ minHeight: 96, textAlignVertical: "top", padding: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 6, color: colors.foreground, backgroundColor: colors.surface0, fontSize: 13 }} />
      </View>
      {preview && state.cwd ? <Preview preview={preview} cwd={state.cwd} colors={colors} picked={state.picked} onPick={state.pickBase} busy={busy} /> : null}
      {state.contextUnavailable ? <Line colors={colors}>{t("coordination.workspace.unverifiable")}</Line> : null}
      {state.recoveryProject && !state.failure ? <View style={{ alignItems: "flex-start", paddingHorizontal: 12, paddingVertical: 6 }}>
        <Button colors={colors} label={t("coordination.useOriginalProject")} disabled={busy} onPress={state.useOriginalProject} />
      </View> : null}
      {state.failure ? <View style={{ paddingBottom: 8 }}>
        <Line colors={colors}>{[t("coordination.blocker.unavailable"), state.failure.message].join(" ")}</Line>
        <View style={{ paddingHorizontal: 12 }}><Button colors={colors} label={t("resources.retry")} onPress={state.retry} /></View>
      </View> : null}
      <View accessibilityLiveRegion="polite">
        {message ? <Text style={{ color: colors.statusWarning, fontSize: 12, paddingHorizontal: 12, paddingVertical: 6 }}>{message}</Text> : null}
        {busy ? <Line colors={colors} muted>{t("coordination.starting")}</Line> : null}
        {!busy && state.moved ? <Line colors={colors}>{t("coordination.baseMoved")}</Line> : null}
        {!busy && blocker && blocker !== "unavailable" && blocker !== "noCoordinator" && blocker !== "workspace" && !empty && !state.contextUnavailable
          ? <Line colors={colors} muted>{t(`coordination.blocker.${blocker}`)}</Line> : null}
      </View>
      <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", gap: 8, padding: 12, borderTopWidth: 1, borderColor: colors.border }}>
        <Button colors={colors} label={t("coordination.cancel")} disabled={busy} onPress={state.close} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          {outcome && "runId" in outcome && outcome.kind !== "started"
            ? <Button colors={colors} label={t("coordination.viewRun")} onPress={() => state.viewRun(outcome.runId)} /> : null}
          <Button colors={colors} label={t(busy ? "coordination.starting" : "coordination.start")} disabled={busy || blocker !== null} onPress={() => void state.start()} />
        </View>
      </View>
    </Panel>
  </View>;
}

/** What stays in Runs after a start: it does not claim the coordination is working, only that the agent exists. */
export function StartedNotice({ state, colors }: { state: NewCoordination; colors: Colors }) {
  const { t } = useTranslation(messages);
  if (!state.started) return null;
  const openConversation = state.conversation(state.started.agentId);
  return <Panel colors={colors} title={t("coordination.startedTitle")}>
    <Line colors={colors}>{t("coordination.startedBody")}</Line>
    {openConversation ? null : <Line colors={colors} muted>{t("coordination.openManually")}</Line>}
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, padding: 12 }}>
      {openConversation ? <Button colors={colors} label={t("coordination.openConversation")} onPress={openConversation} /> : null}
      <Button colors={colors} label={t("coordination.dismiss")} onPress={state.dismissStarted} />
    </View>
  </Panel>;
}
