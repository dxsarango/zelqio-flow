import { activityGetRpc } from "../shared/activity";
import { flowRunsPageRpc as runsPageRpc } from "../shared/flow-snapshots";
import { useRpc, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { type RunSummary } from "../shared/run-views";
import { dateFormatter } from "./format";
import { notableProviders } from "./activity-view";
import { buildTopology, edgeLine, graphMetrics, layoutGraph, relationsOf, treeRows, type Topology, type TopologyNode } from "./agent-topology";
import { messages } from "./translations";

type Colors = PluginScreenProps["theme"]["colors"];
type Props = Pick<PluginScreenProps, "host" | "navigation"> & { project: string | null; colors: Colors; openRun(id: string): void };
type Tab = "summary" | "relations" | "activity";
const tabs: readonly Tab[] = ["summary", "relations", "activity"];

export function AgentsScreen({ project, host, navigation, colors, openRun }: Props) {
  const { t, locale } = useTranslation(messages);
  const read = useRpc(runsPageRpc);
  const readActivity = useRpc(activityGetRpc);
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("summary");
  const [graph, setGraph] = useState(false);
  const query = useQuery({
    queryKey: ["zelqio.flow.agents", host.id, project],
    queryFn: async () => unwrapResult(await read({ limit: 100, ...(project ? { projectKey: project } : {}) })),
    refetchInterval: 15_000,
    retry: false,
  });
  // Activity is complementary: when it is unavailable the view keeps the recorded data and says so.
  const activity = useQuery({
    queryKey: ["zelqio.flow.agents.activity", host.id],
    queryFn: async () => unwrapResult(await readActivity({ limit: 200 })),
    refetchInterval: 15_000,
    retry: false,
  });
  if (query.isPending) return <SettingsSection title=""><SettingsRow label={t("state.loading")} /></SettingsSection>;
  if (query.isError) return <SettingsSection title=""><SettingsAction label={t("runs.unavailable")} actionLabel={t("resources.retry")} onPress={() => void query.refetch()} /></SettingsSection>;
  const dates = dateFormatter(locale, "short");
  const groups = new Map<string | null, RunSummary[]>();
  for (const run of query.data.items) {
    const group = groups.get(run.projectKey) ?? [];
    group.push(run);
    groups.set(run.projectKey, group);
  }
  const topologies = [...groups].map(([key, runs]) => ({ key, topology: buildTopology(runs, activity.data) }));
  const providers = notableProviders(activity.data);
  const owner = selected ? topologies.find(entry => entry.topology.nodes.has(selected)) : undefined;
  const node = owner && selected ? owner.topology.nodes.get(selected) ?? null : null;
  const toggle = (id: string) => setCollapsed(current => {
    const next = new Set(current);
    if (!next.delete(id)) next.add(id);
    return next;
  });
  const select = (id: string) => { setSelected(id); setTab("summary"); };
  const label = (item: TopologyNode) => item.title || item.id;
  const details = (item: TopologyNode) => {
    const parts: Array<string | null> = [item.role, t(`runs.status.${item.status}`), item.provider, item.model];
    if (item.parentMissing) parts.push(t("agentScreen.parentUnavailable"));
    if (item.stalled) parts.push(t("agentScreen.flag.stalled"));
    if (item.attention) parts.push(t("agentScreen.flag.attention"));
    if (item.attempts > 1) parts.push(t("agentScreen.flag.retried"));
    return parts.filter(Boolean).join(" · ");
  };
  const chip = (text: string, active: boolean, onPress: () => void, role: "tab" | "button" = "tab") => (
    <Pressable key={text} accessibilityRole={role} accessibilityState={{ selected: active }} onPress={onPress}
      style={{ minHeight: 44, justifyContent: "center", paddingHorizontal: 12, borderBottomWidth: 2, borderColor: active ? colors.foreground : "transparent" }}>
      <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "600" : "400" }}>{text}</Text>
    </Pressable>
  );
  const link = (item: TopologyNode) => <SettingsAction key={item.id} label={label(item)} hint={details(item)} actionLabel={t("agentScreen.select")} onPress={() => select(item.id)} />;
  return (
    <>
      <SettingsSection title="">
        <SettingsRow label={t("agentScreen.snapshot", { date: dates.format(new Date(query.data.generatedAt)) })} hint={t("agentScreen.recorded")} />
        {query.data.nextCursor ? <SettingsRow label={t("flow.older", { count: query.data.items.length, total: query.data.total })} /> : null}
        {!groups.size ? <SettingsRow label={t("agentScreen.empty")} /> : null}
        <SettingsAction label={t("agentScreen.refreshLabel")} actionLabel={t("agentScreen.refresh")} disabled={query.isFetching} onPress={() => void query.refetch()} />
      </SettingsSection>
      <SettingsSection title={t("agentScreen.providers")}>
        {activity.isError ? <SettingsRow label={t("agentScreen.activityUnavailable")} /> : null}
        {activity.data && !providers.length ? <SettingsRow label={t("agentScreen.noProviderActivity")} /> : null}
        {providers.map(provider => (
          <SettingsRow key={provider.providerId} label={provider.providerId}
            hint={[t(`agentScreen.state.${provider.activity.state}`), t(`agentScreen.quota.${provider.quota.state}`), ...provider.blockers].join(" · ")} />
        ))}
      </SettingsSection>
      {groups.size ? <View accessibilityRole="tablist" style={{ flexDirection: "row", borderBottomWidth: 1, borderColor: colors.border }}>
        {chip(t("agentScreen.view.tree"), !graph, () => setGraph(false))}
        {chip(t("agentScreen.view.graph"), graph, () => setGraph(true))}
      </View> : null}
      {topologies.map(({ key, topology }) => (
        <SettingsSection key={key ?? ""} title={key?.split("/").filter(Boolean).at(-1) ?? t("agentScreen.unknownProject")}>
          {graph
            ? <Graph topology={topology} colors={colors} selected={selected} select={select} label={label} />
            : treeRows(topology, collapsed).map(row => (
              <View key={row.node.id} style={{ flexDirection: "row", alignItems: "center", paddingStart: Math.min(row.depth, 4) * 16 }}>
                {row.expandable
                  ? <Pressable accessibilityRole="button" accessibilityLabel={t(row.expanded ? "agentScreen.collapse" : "agentScreen.expand", { name: label(row.node) })}
                    accessibilityState={{ expanded: row.expanded }} onPress={() => toggle(row.node.id)} style={{ width: 44, minHeight: 44, alignItems: "center", justifyContent: "center" }}>
                    <Text style={{ color: colors.foregroundMuted }}>{row.expanded ? "▾" : "▸"}</Text>
                  </Pressable>
                  : <View style={{ width: 44 }} />}
                <View style={{ flex: 1 }}>
                  <SettingsAction label={label(row.node)} hint={details(row.node)} actionLabel={selected === row.node.id ? t("agentScreen.selected") : t("agentScreen.select")} onPress={() => select(row.node.id)} />
                </View>
              </View>
            ))}
        </SettingsSection>
      ))}
      {node && owner ? (
        <SettingsSection title={t("agentScreen.inspector", { name: label(node) })}>
          <View accessibilityRole="tablist" style={{ flexDirection: "row", borderBottomWidth: 1, borderColor: colors.border }}>
            {tabs.map(item => chip(t(`agentScreen.tab.${item}`), tab === item, () => setTab(item)))}
          </View>
          {tab === "summary" ? <>
            <SettingsRow label={t("agentScreen.field.role")} hint={node.role} />
            <SettingsRow label={t("agentScreen.field.status")} hint={t(`runs.status.${node.status}`)} />
            <SettingsRow label={t("agentScreen.field.target")} hint={[node.provider, node.model].filter(Boolean).join(" · ") || t("agentScreen.none")} />
            <SettingsRow label={t("agentScreen.field.attempts")} hint={t("agentScreen.attemptsValue", { attempts: node.attempts, reassigned: node.reassignments })} />
            {node.agentId && navigation?.openAgent
              ? <SettingsAction label={t("agentScreen.session")} actionLabel={t("agentScreen.openSession")} onPress={() => navigation.openAgent({ agentId: node.agentId!, serverId: host.id })} />
              : <SettingsRow label={t("agentScreen.sessionUnavailable")} />}
            <SettingsAction label={t("flow.openRun")} actionLabel={t("flow.openRun")} onPress={() => openRun(node.id)} />
          </> : null}
          {tab === "relations" ? <Relations topology={owner.topology} id={node.id} link={link} /> : null}
          {tab === "activity" ? <>
            {!node.observed ? <SettingsRow label={t("agentScreen.activityUnavailable")} /> : null}
            {node.stalled ? <SettingsRow label={t("agentScreen.flag.stalled")} /> : null}
            {node.attention ? <SettingsRow label={t("agentScreen.flag.attention")} /> : null}
            {node.lastEvent ? <SettingsRow label={t("agentScreen.lastEvent", { kind: node.lastEvent.kind, date: dates.format(new Date(node.lastEvent.at)) })} /> : null}
            {Object.entries(query.data.items.find(run => run.id === node.id)?.history ?? {}).map(([kind, count]) => <SettingsRow key={kind} label={kind} hint={String(count)} />)}
            <SettingsAction label={t("flow.openRun")} actionLabel={t("flow.openRun")} onPress={() => openRun(node.id)} />
          </> : null}
        </SettingsSection>
      ) : null}
    </>
  );
}

function Relations({ topology, id, link }: { topology: Topology; id: string; link(item: TopologyNode): ReactNode }) {
  const { t } = useTranslation(messages);
  const relations = relationsOf(topology, id);
  if (!relations) return null;
  const empty = !relations.parent && !relations.parentMissing && !relations.children.length && !relations.dependsOn.length && !relations.dependents.length && !relations.dependsOnMissing.length;
  return <>
    {empty ? <SettingsRow label={t("agentScreen.noRelations")} /> : null}
    {relations.parent ? <><SettingsRow label={t("agentScreen.relation.parent")} />{link(relations.parent)}</> : null}
    {relations.parentMissing ? <SettingsRow label={t("agentScreen.relation.parent")} hint={t("agentScreen.parentUnavailable")} /> : null}
    {relations.children.length ? <><SettingsRow label={t("agentScreen.relation.children")} />{relations.children.map(link)}</> : null}
    {relations.dependsOn.length || relations.dependsOnMissing.length ? <>
      <SettingsRow label={t("agentScreen.relation.dependsOn")} />
      {relations.dependsOn.map(link)}
      {relations.dependsOnMissing.map(missing => <SettingsRow key={missing} label={missing} hint={t("agentScreen.dependencyUnavailable")} />)}
    </> : null}
    {relations.dependents.length ? <><SettingsRow label={t("agentScreen.relation.dependents")} />{relations.dependents.map(link)}</> : null}
  </>;
}

/** Read-only complement of the tree: only recorded relations are drawn. The Relations tab is the accessible alternative. */
function Graph({ topology, colors, selected, select, label }: {
  topology: Topology; colors: Colors; selected: string | null; select(id: string): void; label(item: TopologyNode): string;
}) {
  const { t } = useTranslation(messages);
  const layout = layoutGraph(topology);
  const byId = new Map(layout.nodes.map(item => [item.id, item]));
  const { width, height } = graphMetrics;
  return <>
    <ScrollView horizontal accessibilityLabel={t("agentScreen.graph.label")}>
      <View style={{ width: layout.width + 16, height: layout.height + 16, padding: 8 }}>
        {layout.edges.map(edge => {
          const from = byId.get(edge.from), to = byId.get(edge.to);
          if (!from || !to) return null;
          const line = edgeLine(from, to);
          return <View key={`${edge.kind}:${edge.from}:${edge.to}`} importantForAccessibility="no-hide-descendants" style={{
            position: "absolute", left: line.left + 8 + (Math.cos(line.angle) * line.length - line.length) / 2, top: line.top + 8 + Math.sin(line.angle) * line.length / 2, width: line.length, height: 0,
            borderTopWidth: 2, borderStyle: edge.kind === "dependency" ? "dashed" : "solid", borderColor: edge.kind === "dependency" ? colors.foregroundMuted : colors.foreground,
            transform: [{ rotate: `${line.angle}rad` }],
          }} />;
        })}
        {layout.nodes.map(item => {
          const node = topology.nodes.get(item.id)!;
          return <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={`${label(node)}, ${t(`runs.status.${node.status}`)}`} accessibilityState={{ selected: selected === item.id }}
            onPress={() => select(item.id)} style={{
              position: "absolute", left: item.x + 8, top: item.y + 8, width, height, borderRadius: 8, borderWidth: selected === item.id ? 2 : 1, borderColor: selected === item.id ? colors.foreground : colors.border,
              backgroundColor: colors.surface0, paddingHorizontal: 8, justifyContent: "center",
            }}>
            <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{label(node)}</Text>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t(`runs.status.${node.status}`)}</Text>
          </Pressable>;
        })}
      </View>
    </ScrollView>
    <SettingsRow label={t("agentScreen.graph.legend")} hint={t("agentScreen.graph.legendText")} />
    {!layout.nodes.length ? <SettingsRow label={t("agentScreen.empty")} /> : null}
  </>;
}
