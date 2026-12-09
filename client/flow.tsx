import { flowConnectionRpc, flowConnectRpc } from "../shared/flow-snapshots";

import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { OnboardingScreen } from "./onboarding";
import { SettingsScreen } from "./settings";
import { useZelqioSettings } from "./settings-common";
import { AgentsScreen } from "./agents-screen";
import { OverviewScreen } from "./overview-screen";
import { ResourceScreen, type ResourceSelection } from "./resource-screen";
import { RunIndex, RunInspector, type RunFilters } from "./run-inspector";
import { messages } from "./translations";

const sections = ["overview", "runs", "agents", "resources", "settings"] as const;
type Section = typeof sections[number];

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
      {section === "overview" ? <OverviewScreen compact={compact} colors={colors} project={project} setProject={changeProject}
        openRun={id => { setRunId(id); setSection("runs"); }} openResources={() => navigate("resources")} openAgents={() => navigate("agents")} openSettings={() => navigate("settings")}
        openRuns={() => { setRunId(null); navigate("runs"); }} /> : null}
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
