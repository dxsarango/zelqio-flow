
import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { projectsListRpc } from "../shared/local-state";
import { unwrapResult } from "../shared/rpc";
import { runsGetRpc, runsPageRpc, type RunSummary } from "../shared/run-views";
import { dateFormatter } from "./format";
import { OnboardingScreen } from "./onboarding";
import { SettingsScreen } from "./settings";
import { useZelqioSettings } from "./settings-common";
import { ProvidersSection, RoutingPreferences, RunsSection, UsageSection } from "./status";
import { messages } from "./translations";

const sections = ["overview", "runs", "agents", "resources", "settings"] as const;
type Section = typeof sections[number];

function needsAttention(run: RunSummary) {
  return run.attention || run.stalled || run.outcome?.state === "needs_review" ||
    run.local?.state === "proposed" || run.local?.state === "postponed" ||
    ["blocked", "review", "manual", "remote_denied"].includes(run.delivery?.state ?? "");
}

function Overview({ openRun, compact, colors, project, setProject, openResources }: {
  openRun(id: string): void;
  compact: boolean;
  colors: PluginScreenProps["theme"]["colors"];
  project: string | null;
  setProject(value: string | null): void;
  openResources(): void;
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
    refetchInterval: 15_000,
    retry: false,
  });
  const known = projects.data?.projects ?? [];
  const choices = [{ value: "", label: t("flow.all") }, ...known.map(item => ({ value: item.key, label: item.name || item.key }))];
  if (project && !known.some(item => item.key === project)) choices.push({ value: project, label: project });
  const dates = dateFormatter(locale, "short");
  const items = runs.data?.items ?? [];
  const active = (run: RunSummary) => run.status === "running" || run.status === "waiting_quota" || run.status === "queued";
  const groups = [
    { key: "attention", items: items.filter(needsAttention) },
    { key: "current", items: items.filter(run => !needsAttention(run) && active(run)) },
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
                  {group.items.slice(0, 6).map(run => {
                    const pendingModel = run.local?.state === "proposed" || run.local?.state === "postponed";
                    const note = pendingModel ? t("flow.modelApproval") : needsAttention(run)
                      ? t(run.delivery?.state === "review" ? "flow.deliveryReview" : "flow.actionNeeded") : "";
                    return <SettingsAction key={run.id} label={run.title || run.id}
                      hint={[t(`runs.status.${run.status}`), note, run.current?.provider, dates.format(new Date(run.updatedAt))].filter(Boolean).join(" · ")}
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

function RunSummaryView({ id, close }: { id: string; close(): void }) {
  const { t } = useTranslation(messages);
  const read = useRpc(runsGetRpc);
  const query = useQuery({ queryKey: ["zelqio.flow.run", id], queryFn: async () => unwrapResult(await read({ id })), retry: false });
  const run = query.data;
  return (
    <SettingsSection title={t("flow.details")}>
      <SettingsAction label={id} actionLabel={t("flow.back")} onPress={close} />
      {query.isPending ? <SettingsRow label={t("runs.loading")} /> : null}
      {query.isError ? <SettingsAction label={t("runs.unavailable")} actionLabel={t("resources.retry")} onPress={() => void query.refetch()} /> : null}
      {run ? <>
        <SettingsRow label={run.title || run.id} hint={t(`runs.status.${run.status}`)} />
        {run.current ? <SettingsRow label={run.current.provider} hint={run.current.model} /> : null}
        {run.local?.state === "proposed" || run.local?.state === "postponed" ? <SettingsRow label={t("flow.modelApproval")} /> : null}
        {run.delivery?.sha ? <SettingsRow label={run.delivery.sha} hint={run.delivery.reason ?? undefined} /> : null}
        {run.result ? <SettingsRow label={run.result.text} hint={run.result.truncated ? t("flow.truncated") : undefined} /> : null}
      </> : null}
    </SettingsSection>
  );
}

export function FlowScreen(props: PluginScreenProps) {
  const { t } = useTranslation(messages);
  const settings = useZelqioSettings();
  const [section, setSection] = useState<Section>("overview");
  const [project, setProject] = useState<string | null>(null);
  const [runId, setRunId] = useState<string | null>(null);
  const [setupOverride, setSetupOverride] = useState<boolean>();
  const [width, setWidth] = useState(0);
  const { colors } = props.theme;
  const compact = props.layout.compact || width < 720;
  const setup = setupOverride ?? (settings.status === "ready" && !settings.values.onboardingCompleted);
  if (setup) return <OnboardingScreen {...props} onComplete={() => { setSection("overview"); setSetupOverride(false); }} />;
  const navigate = (next: Section) => { if (next === "runs") setRunId(null); setSection(next); };
  const content = section === "settings" ? (
    <>
      <SettingsSection title=""><SettingsAction label={t("setup.title")} actionLabel={t("flow.setup")} onPress={() => setSetupOverride(true)} /></SettingsSection>
      <SettingsScreen {...props} />
    </>
  ) : (
    <ScrollView contentContainerStyle={{ padding: compact ? 16 : 24 }}>
      <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 20, fontWeight: "600", marginBottom: 8 }}>{t(`flow.${section}`)}</Text>
      {section === "overview" ? <Overview compact={compact} colors={colors} project={project} setProject={setProject}
        openRun={id => { setRunId(id); setSection("runs"); }} openResources={() => navigate("resources")} /> : null}
      {section === "runs" ? (runId ? <RunSummaryView id={runId} close={() => setRunId(null)} /> : <RunsSection />) : null}
      {section === "agents" ? <SettingsSection title=""><SettingsRow label={t("flow.unavailable")} /></SettingsSection> : null}
      {section === "resources" ? <><ProvidersSection /><UsageSection /><RoutingPreferences /></> : null}
    </ScrollView>
  );
  return (
    <View testID="zelqio-flow-shell" style={{ flex: 1, backgroundColor: colors.surface0 }} onLayout={event => setWidth(event.nativeEvent.layout.width)}>
      {compact ? <SettingsSelect label={t("flow.openSection")} value={section}
        options={sections.map(value => ({ value, label: t(`flow.${value}`) }))} onValueChange={navigate} /> : (
        <View style={{ flexDirection: "row", borderBottomWidth: 1, borderColor: colors.border, paddingHorizontal: 24 }}>
          {sections.map(item => (
            <Pressable key={item} accessibilityRole="tab" accessibilityState={{ selected: section === item }} onPress={() => navigate(item)}
              style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 12, borderBottomWidth: 2, borderColor: section === item ? colors.foreground : "transparent" }}>
              <Text style={{ color: section === item ? colors.foreground : colors.foregroundMuted, fontWeight: section === item ? "600" : "400" }}>{t(`flow.${item}`)}</Text>
            </Pressable>
          ))}
        </View>
      )}
      <View style={{ flex: 1 }}>{content}</View>
    </View>
  );
}
