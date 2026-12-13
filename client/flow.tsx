import { flowConnectionRpc, flowConnectRpc } from "../shared/flow-snapshots";

import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { OnboardingScreen } from "./onboarding";
import { NewCoordinationPanel, StartedNotice, useNewCoordination } from "./new-coordination";
import { Button } from "./flow-ui";
import { SettingsScreen } from "./settings";
import { useZelqioSettings } from "./settings-common";
import { AgentsScreen } from "./agents-screen";
import { OverviewScreen } from "./overview-screen";
import { ResourceScreen, type ResourceSelection } from "./resource-screen";
import { RunsScreen } from "./runs-screen";
import { defaultRunFilters, type RunFilters } from "./runs-view";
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
  const [filters, setFilters] = useState<RunFilters>(defaultRunFilters);
  const [resources, setResources] = useState<ResourceSelection>({ view: "providers", showInactive: false });
  const [settingsVisited, setSettingsVisited] = useState(false);
  const [providerSettings, setProviderSettings] = useState<{ category: "providers" }>();
  const [setupOverride, setSetupOverride] = useState<boolean>();
  const [width, setWidth] = useState(0);
  const coordination = useNewCoordination({ host: props.host, navigation: props.navigation, project, onRun: setRunId });
  const { coordinate, at } = props.params;
  const { showWorkspace } = coordination;
  const requested = useRef<string | null>(null);
  useEffect(() => {
    // "Coordinate here" opens this screen with the workspace; each press is handled once.
    if (!coordinate || requested.current === `${coordinate}|${at}`) return;
    requested.current = `${coordinate}|${at}`;
    setSection("runs");
    setRunId(null);
    showWorkspace(coordinate);
  }, [coordinate, at, showWorkspace]);
  const { colors } = props.theme;
  const compact = props.layout.compact || (width > 0 && width < 720);
  const surfaceProps = { ...props, layout: { ...props.layout, compact } };
  const setup = setupOverride ?? (settings.status === "ready" && !settings.values.onboardingCompleted);
  // Its own key: react-native-web observes a node's size only if it had `onLayout` when it mounted.
  if (settings.status === "loading") return <View key="loading" style={{ flex: 1, padding: 24, backgroundColor: colors.surface0 }}>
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
  };
  const openProviderSettings = () => {
    setProviderSettings({ category: "providers" });
    navigate("settings");
  };
  const content = (
    <ScrollView contentContainerStyle={{ padding: compact ? 16 : 24 }}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, marginBottom: 8 }}>
        <Text accessibilityRole="header" style={{ color: colors.foreground, fontSize: 20, fontWeight: "600" }}>{t(`flow.${section}`)}</Text>
        {section === "runs" && !coordination.open ? <Button colors={colors} label={t("coordination.title")} onPress={coordination.show} /> : null}
      </View>
      {section === "overview" ? <OverviewScreen hostId={props.host.id} compact={compact} colors={colors} project={project} setProject={changeProject}
        openRun={id => { setRunId(id); setSection("runs"); }} openResources={() => navigate("resources")} openAgents={() => navigate("agents")} openSettings={() => navigate("settings")}
        openRuns={view => { if (view) setFilters({ ...defaultRunFilters, view }); setRunId(null); navigate("runs"); }} /> : null}
      {section === "runs" ? <StartedNotice state={coordination} colors={colors} /> : null}
      {section === "runs" ? <RunsScreen host={props.host} navigation={props.navigation} colors={colors} width={width} project={project} setProject={changeProject}
        filters={filters} setFilters={setFilters} runId={runId} setRunId={setRunId}
        compose={coordination.open ? <NewCoordinationPanel state={coordination} colors={colors} /> : null} /> : null}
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
          <SettingsScreen {...surfaceProps} categoryRequest={providerSettings} powerStatus={!setup && section === "settings"} />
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
