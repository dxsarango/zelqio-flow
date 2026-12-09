import { flowConnectionRpc, flowConnectRpc, flowProjectsRpc as projectsListRpc, flowRunsPageRpc as runsPageRpc } from "../shared/flow-snapshots";

import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { type RunSummary } from "../shared/run-views";
import { dateFormatter } from "./format";
import { OnboardingScreen } from "./onboarding";
import { SettingsScreen } from "./settings";
import { useZelqioSettings } from "./settings-common";
import { AgentsScreen } from "./agents-screen";
import { ResourceScreen, type ResourceSelection } from "./resource-screen";
import { RunIndex, RunInspector, type RunFilters } from "./run-inspector";
import { messages } from "./translations";

const sections = ["overview", "runs", "agents", "resources", "settings"] as const;
type Section = typeof sections[number];

function needsAttention(run: RunSummary) {
  return run.attention || run.stalled || run.outcome?.state === "needs_review" ||
    run.local?.state === "proposed" || run.local?.state === "postponed" ||
    ["blocked", "review", "manual", "remote_denied"].includes(run.delivery?.state ?? "");
}

function attentionMessage(run: RunSummary) {
  if (run.local?.state === "proposed" || run.local?.state === "postponed") return "flow.modelApproval";
  if (run.stalled) return "flow.stalled";
  const delivery = run.delivery;
  if (delivery && ["blocked", "review", "manual", "remote_denied"].includes(delivery.state)) {
    switch (delivery.reason) {
      case "integration_worktree_dirty": return "flow.deliveryReasons.integrationDirty";
      case "sensitive_content": return "flow.deliveryReasons.sensitiveContent";
      case "main_checkout": return "flow.deliveryReasons.mainCheckout";
      case "operation_pending": return "flow.deliveryReasons.operationPending";
    }
    if (delivery.state === "review") return "flow.deliveryReview";
    if (delivery.state === "manual") return "flow.deliveryReasons.manual";
    if (delivery.state === "remote_denied") return "flow.deliveryReasons.remoteDenied";
    return "flow.deliveryReasons.blocked";
  }
  return run.outcome?.state === "needs_review" ? "flow.outcomeReview" : "flow.actionNeeded";
}

function Overview({ openRun, compact, colors, project, setProject, openResources, openRuns }: {
  openRun(id: string): void;
  compact: boolean;
  colors: PluginScreenProps["theme"]["colors"];
  project: string | null;
  setProject(value: string | null): void;
  openResources(): void;
  openRuns(): void;
}) {
  const { t, locale } = useTranslation(messages);
  const settings = useZelqioSettings();
  const readProjects = useRpc(projectsListRpc);
  const readRuns = useRpc(runsPageRpc);
  const projects = useQuery({
    queryKey: ["zelqio.flow.projects"],
    queryFn: async () => unwrapResult(await readProjects({})),
    retry: false,
  });
  const runs = useQuery({
    queryKey: ["zelqio.flow.overview", project],
    queryFn: async () => unwrapResult(await readRuns({ limit: 100, ...(project ? { projectKey: project } : {}) })),
    staleTime: 20_000,
    refetchInterval: 15_000,
    retry: false,
  });
  const known = projects.data?.projects ?? [];
  const choices = [{ value: "", label: t("flow.all") }, ...known.map(item => ({ value: item.key, label: item.name || item.key }))];
  if (project && !known.some(item => item.key === project)) choices.push({ value: project, label: project });
  const dates = dateFormatter(locale, "short");
  const items = runs.data?.items ?? [];
  const observation = runs.data ? dates.format(new Date(runs.data.generatedAt)) : null;
  const active = (run: RunSummary) => run.status === "running" || run.status === "waiting_quota" || run.status === "queued";
  const groups = [
    { key: "attention", items: items.filter(run => run.status !== "delivered" && needsAttention(run)) },
    { key: "current", items: items.filter(run => !needsAttention(run) && active(run)) },
    { key: "recordedDeliveryFollowUp", items: items.filter(run => run.status === "delivered" && needsAttention(run)) },
    { key: "recent", items: items.filter(run => !needsAttention(run) && run.status === "delivered") },
  ] as const;
  const stats = [
    ["activeCount", "running"], ["waitCount", "waiting_quota"], ["queueCount", "queued"], ["deliveredCount", "delivered"],
  ] as const;
  return (
    <>
      <SettingsSection title="">
        <SettingsSelect label={t("flow.scope")} options={choices} value={project ?? ""} onValueChange={key => setProject(key || null)} />
        {projects.isPending ? <SettingsRow label={t("state.loading")} /> : null}
        {projects.isError ? <SettingsAction label={t("flow.projectError")} actionLabel={t("resources.retry")} onPress={() => void projects.refetch()} /> : null}
        {runs.isPending ? <SettingsRow label={t("runs.loading")} /> : null}
        {runs.isError ? <SettingsAction label={t("runs.unavailable")} actionLabel={t("resources.retry")} onPress={() => void runs.refetch()} /> : null}
        {observation && !runs.isError ? <SettingsRow
          label={t("flow.observed", { at: observation })}
          hint={runs.isPaused || runs.isStale ? t("flow.cached") : runs.isFetching ? t("flow.refreshing") : undefined} /> : null}
      </SettingsSection>
      {runs.data && !runs.isError ? (
        <>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 12, padding: 12, borderBottomWidth: 1, borderColor: colors.border }}>
            {stats.map(([key, status]) => <Text key={key} style={{ color: colors.foreground, fontSize: 13 }}>{t(`flow.${key}`, { count: items.filter(run => run.status === status).length })}</Text>)}
          </View>
          {runs.data.total > items.length ? <Text style={{ color: colors.foregroundMuted, padding: 12 }}>{t("flow.older", { count: items.length, total: runs.data.total })}</Text> : null}
          <View style={{ flexDirection: compact ? "column" : "row", gap: compact ? 8 : 24 }}>
            <View style={{ flex: 1, minWidth: 0 }}>
              {groups.map(group => (
                <SettingsSection key={group.key} title={t(`flow.${group.key}`)}>
                  {group.items.length === 0 ? <SettingsRow label={t("flow.none")} /> : null}
                  {group.items.length > 6 ? <SettingsAction label={t("flow.groupLimit", { count: group.items.length })}
                    actionLabel={t("flow.runs")} onPress={openRuns} /> : null}
                  {group.items.slice(0, 6).map(run => {
                    const followUp = group.key === "recordedDeliveryFollowUp";
                    const note = group.key === "attention" || followUp ? t(attentionMessage(run)) : "";
                    const status = followUp ? t("flow.agentCompleted") : t(`runs.status.${run.status}`);
                    return <SettingsAction key={run.id} label={run.title || run.id}
                      hint={[status, note, run.current?.provider, dates.format(new Date(run.updatedAt))].filter(Boolean).join(" · ")}
                      actionLabel={t("flow.openRun")} onPress={() => openRun(run.id)} />;
                  })}
                </SettingsSection>
              ))}
            </View>
            <View style={compact ? undefined : { flexBasis: 280, minWidth: 0 }}>
              <SettingsSection title={t("flow.context")}>
                <SettingsRow label={t("flow.configuration")} hint={settings.status === "ready"
                  ? [t(`options.mode.${settings.values.mode}`), t(`options.strategy.${settings.values.strategy}`)].join(" · ")
                  : t(settings.status === "loading" ? "state.loading" : "flow.unknown")} />
                <SettingsAction label={t("flow.resources")} actionLabel={t("flow.openSection")} onPress={openResources} />
              </SettingsSection>
            </View>
          </View>
        </>
      ) : null}
    </>
  );
}

export function FlowScreen(props: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const settings = useZelqioSettings();
  const readConnection = useRpc(flowConnectionRpc);
  const connect = useRpc(flowConnectRpc);
  const attemptedHost = useRef<string | null>(null);
  const connection = useQuery({
    queryKey: ["zelqio.flow.connect", props.host.id],
    queryFn: async () => {
      const initial = attemptedHost.current !== props.host.id;
      attemptedHost.current = props.host.id;
      const observed = unwrapResult(await readConnection({}));
      return initial && !observed.connected ? unwrapResult(await connect({})) : observed;
    },
    enabled: settings.status === "ready" && settings.values.onboardingCompleted,
    retry: false,
    refetchInterval: 15_000,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
  });
  const reconnect = useMutation({
    mutationFn: async () => {
      unwrapResult(await connect({}));
      await connection.refetch();
    },
  });
  const [section, setSection] = useState<Section>("overview");
  const [project, setProject] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [filters, setFilters] = useState<RunFilters>({ status: "", cursors: [] });
  const [resources, setResources] = useState<ResourceSelection>({ view: "providers", showInactive: false });
  const [settingsVisited, setSettingsVisited] = useState(false);
  const [providerSettings, setProviderSettings] = useState<{ category: "providers" }>();
  const [setupOverride, setSetupOverride] = useState<boolean>();
  const [width, setWidth] = useState(0);
  const { colors } = props.theme;
  const compact = props.layout.compact || (width > 0 && width < 720);
  const surfaceProps = { ...props, layout: { ...props.layout, compact } };
  const setup = setupOverride ?? (settings.status === "ready" && !settings.values.onboardingCompleted);
  if (settings.status === "loading") return <View style={{ flex: 1, padding: 24, backgroundColor: colors.surface0 }}>
    <Text accessibilityLiveRegion="polite" style={{ color: colors.foreground }}>{t("state.loading")}</Text>
  </View>;
  const navigate = (next: Section) => {
    if (next === "settings") setSettingsVisited(true);
    setSection(next);
  };
  const changeProject = (next: string | null) => {
    if (next === project) return;
    setProject(next);
    setRunId(null);
    setFilters(current => ({ ...current, cursors: [] }));
  };
  const openProviderSettings = () => {
    setProviderSettings({ category: "providers" });
    navigate("settings");
  };
  const content = (
    <ScrollView contentContainerStyle={{ padding: compact ? 16 : 24 }}>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 20, fontWeight: "600", marginBottom: 8 }}>{t(`flow.${section}`)}</Text>
      {section === "overview" ? <Overview compact={compact} colors={colors} project={project} setProject={changeProject}
        openRun={id => { setRunId(id); setSection("runs"); }} openResources={() => navigate("resources")} openRuns={() => { setRunId(null); navigate("runs"); }} /> : null}
      {section === "runs" ? <>
        <View style={runId ? { display: "none" } : undefined}>
          <RunIndex project={project} changeProject={changeProject} filters={filters} changeFilters={setFilters} open={setRunId} />
        </View>
        {runId ? <RunInspector {...props} key={runId} id={runId} close={() => setRunId(null)} /> : null}
      </> : null}
      {section === "agents" ? <AgentsScreen project={project} setProject={changeProject} host={props.host} navigation={props.navigation} colors={colors} openRun={id => { setRunId(id); setSection("runs"); }} /> : null}
      {section === "resources" ? <ResourceScreen project={project} setProject={changeProject} selection={resources} changeSelection={setResources} openSettings={openProviderSettings} colors={colors} compact={compact} /> : null}
    </ScrollView>
  );
  return (
    <View testID="zelqio-flow-shell" style={{ flex: 1, backgroundColor: colors.surface0 }} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
      {!setup && (compact ? <SettingsSelect label={t("flow.openSection")} value={section}
        options={sections.map(value => ({ value, label: t(`flow.${value}`) }))} onValueChange={navigate} /> : (
        <View style={{ flexDirection: "row", borderBottomWidth: 1, borderColor: colors.border, paddingHorizontal: 24 }}>
          {sections.map(item => (
            <Pressable key={item} accessibilityRole="tab" accessibilityState={{ selected: section === item }} onPress={() => navigate(item)}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 12, borderBottomWidth: 2, borderColor: section === item ? colors.foreground : "transparent" }}>
              <Text style={{ color: section === item ? colors.foreground : colors.foregroundMuted, fontWeight: section === item ? "600" : "400" }}>{t(`flow.${item}`)}</Text>
            </Pressable>
          ))}
        </View>
      ))}
      {!setup && (connection.isError || connection.data?.connected === false || reconnect.isError)
        ? <SettingsAction label={t("flow.runtimeDisconnected")} actionLabel={t("flow.reconnect")}
          disabled={reconnect.isPending} onPress={() => reconnect.mutate()} /> : null}
      {settingsVisited ? (
        <View style={{ flex: 1, display: !setup && section === "settings" ? "flex" : "none" }}
          accessibilityElementsHidden={setup || section !== "settings"} importantForAccessibility={setup || section !== "settings" ? "no-hide-descendants" : "auto"}>
          <SettingsSection title=""><SettingsAction label={t("setup.title")} actionLabel={t("flow.setup")} onPress={() => setSetupOverride(true)} /></SettingsSection>
          <SettingsScreen {...surfaceProps} categoryRequest={providerSettings} />
        </View>
      ) : null}
      {setup ? (
        <OnboardingScreen {...surfaceProps}
          onComplete={() => { setSection("overview"); setSetupOverride(false); }}
          onClose={setupOverride ? () => { navigate("settings"); setSetupOverride(false); } : undefined} />
      ) : section !== "settings" ? <View style={{ flex: 1 }}>{content}</View> : null}
    </View>
  );
}
