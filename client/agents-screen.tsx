import { activityGetRpc } from "../shared/activity";
import { flowProjectsRpc as projectsListRpc, flowRunsPageRpc as runsPageRpc } from "../shared/flow-snapshots";
import { useRpc, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow, SettingsSection, SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, useWindowDimensions, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { dateFormatter } from "./format";
import { LinkedSessionsPanel } from "./linked-sessions-panel";
import {
  fitNodeWidth, graphColumns, layoutFor, layoutGraph, pathSegments, relationsOf, statusTone, treeRows,
  type Tone, type Topology, type TopologyNode, type TreeRow,
} from "./agent-topology";
import {
  agentFilters, coordinationOf, displayName, focusTopology, isExpanded, pageOfCoordinations, projectViews, summaryTopology, visibleCoordinations,
  type AgentFilter,
} from "./agents-view";
import { messages } from "./translations";

type Colors = PluginScreenProps["theme"]["colors"];
type Props = Pick<PluginScreenProps, "host" | "navigation"> & { project: string | null; setProject(value: string | null): void; colors: Colors; openRun(id: string): void };
type Tab = "summary" | "relations" | "activity";
const tabs: readonly Tab[] = ["summary", "relations", "activity"];
const panelWidth = 320;

const toneColor = (colors: Colors, tone: Tone) => {
  switch (tone) {
    case "active": return colors.accent;
    case "waiting": return colors.statusWarning;
    case "success": return colors.statusSuccess;
    case "danger": return colors.statusDanger;
    default: return colors.foregroundMuted;
  }
};

function Chip({ text, color }: { text: string; color: string }) {
  return (
    <View style={{ borderWidth: 1, borderColor: color, borderRadius: 10, paddingHorizontal: 6, paddingVertical: 1 }}>
      <Text style={{ color, fontSize: 11, fontWeight: "500" }}>{text}</Text>
    </View>
  );
}

function Dot({ color }: { color: string }) {
  return <View importantForAccessibility="no-hide-descendants" style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
}

function Button({ label, onPress, colors, disabled, accessibilityLabel }: { label: string; onPress(): void; colors: Colors; disabled?: boolean; accessibilityLabel?: string }) {
  return (
    <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress}
      style={{ minHeight: 32, justifyContent: "center", paddingHorizontal: 12, borderWidth: 1, borderColor: colors.border, borderRadius: 6, opacity: disabled ? 0.5 : 1 }}>
      <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>{label}</Text>
    </Pressable>
  );
}

function Field({ label, value, colors }: { label: string; value: string; colors: Colors }) {
  return (
    <View style={{ paddingVertical: 4 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{label}</Text>
      <Text selectable style={{ color: colors.foreground, fontSize: 13 }}>{value}</Text>
    </View>
  );
}

export function AgentsScreen({ project, setProject, host, navigation, colors, openRun }: Props) {
  const { t, locale } = useTranslation(messages);
  const read = useRpc(runsPageRpc);
  const readActivity = useRpc(activityGetRpc);
  const readProjects = useRpc(projectsListRpc);
  const window = useWindowDimensions();
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [hiddenProjects, setHiddenProjects] = useState<ReadonlySet<string>>(new Set());
  const [pages, setPages] = useState<ReadonlyMap<string, number>>(new Map());
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>("summary");
  const [graph, setGraph] = useState(false);
  const [graphMode, setGraphMode] = useState<"focus" | "summary">("focus");
  const [filter, setFilter] = useState<AgentFilter>("active");
  const [search, setSearch] = useState("");
  const [open, setOpen] = useState(false);
  const [width, setWidth] = useState(0);
  // Older runs load page by page with the existing cursor; nothing here changes what is retained.
  const query = useInfiniteQuery({
    queryKey: ["zelqio.flow.agents", host.id, project],
    queryFn: async ({ pageParam }) => unwrapResult(await read({ limit: 100, ...(pageParam ? { cursor: pageParam } : {}), ...(project ? { projectKey: project } : {}) })),
    initialPageParam: "",
    getNextPageParam: last => last.nextCursor ?? undefined,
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
  const projects = useQuery({ queryKey: ["zelqio.flow.projects"], queryFn: async () => unwrapResult(await readProjects({})), retry: false });
  const runs = useMemo(() => query.data?.pages.flatMap(page => page.items) ?? [], [query.data]);
  const snapshotAt = query.data?.pages[0]?.generatedAt;
  const views = useMemo(() => projectViews(runs, activity.data, snapshotAt), [runs, activity.data, snapshotAt]);
  if (query.isPending) return <SettingsSection title=""><SettingsRow label={t("state.loading")} /></SettingsSection>;
  if (query.isError && !query.data) return <SettingsSection title=""><SettingsAction label={t("runs.unavailable")} actionLabel={t("resources.retry")} onPress={() => void query.refetch()} /></SettingsSection>;
  if (!query.data) return null;
  const first = query.data.pages[0]!;
  const now = first.generatedAt;
  const dates = dateFormatter(locale, "short");
  const known = projects.data?.projects ?? [];
  const choices = [{ value: "", label: t("flow.all") }, ...known.map(item => ({ value: item.key, label: item.name || item.key }))];
  if (project && !known.some(item => item.key === project)) choices.push({ value: project, label: project });
  const projectName = (key: string | null) => known.find(item => item.key === key)?.name || key?.split("/").filter(Boolean).at(-1) || t("agentScreen.unknownProject");
  const visible = views.map(view => ({ view, list: visibleCoordinations(view, filter, search, now) }));
  const shownCount = visible.reduce((sum, entry) => sum + entry.list.length, 0);
  const recentCount = views.reduce((sum, view) => sum + visibleCoordinations(view, "recent", "", now).length, 0);
  const found = coordinationOf(views, selected);
  const node = found ? found.view.topology.nodes.get(selected!) ?? null : null;
  const mode = width ? layoutFor(width) : "intermediate";
  const detailOnly = mode === "narrow" && open && node !== null;
  const panel = mode === "wide" || (mode === "intermediate" && open && node !== null);
  const flip = <T,>(set: ReadonlySet<T>, id: T) => { const next = new Set(set); if (!next.delete(id)) next.add(id); return next; };
  const select = (id: string) => {
    setSelected(id);
    setTab("summary");
    if (mode === "narrow") setOpen(true);
  };
  const label = (item: TopologyNode) => displayName(item);
  const statusText = (item: TopologyNode) => t(`runs.status.${item.status}`);
  const flags = (item: TopologyNode): Array<{ text: string; tone: Tone }> => {
    const out: Array<{ text: string; tone: Tone }> = [];
    if (item.stalled) out.push({ text: t("agentScreen.flag.stalled"), tone: "waiting" });
    if (item.attention) out.push({ text: t("agentScreen.flag.attention"), tone: "danger" });
    if (item.past) out.push({ text: t("agentScreen.flag.past"), tone: "neutral" });
    if (item.attempts > 1) out.push({ text: t("agentScreen.flag.retried"), tone: "neutral" });
    if (item.parentMissing) out.push({ text: t("agentScreen.parentUnavailable"), tone: "neutral" });
    return out;
  };
  const target = (item: TopologyNode) => [item.provider, item.model].filter(Boolean).join(" · ");
  const tabButton = (text: string, active: boolean, onPress: () => void) => (
    <Pressable key={text} accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={onPress}
      style={{ minHeight: 36, justifyContent: "center", paddingHorizontal: 12, borderBottomWidth: 2, borderColor: active ? colors.accent : "transparent" }}>
      <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontWeight: active ? "600" : "400", fontSize: 13 }}>{text}</Text>
    </Pressable>
  );
  const link = (item: TopologyNode) => (
    <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={`${label(item)}, ${statusText(item)}`} accessibilityHint={t("agentScreen.select")} onPress={() => select(item.id)}
      style={{ minHeight: 32, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 4 }}>
      <Dot color={toneColor(colors, statusTone(item.status))} />
      <Text style={{ color: colors.foreground, fontSize: 13, flex: 1 }}>{label(item)}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{statusText(item)}</Text>
    </Pressable>
  );
  const compact = mode !== "narrow";
  const summary = node ? runs.find(run => run.id === node.id) : undefined;
  const inspectorBody = node && found ? (
    <View accessibilityLabel={t("agentScreen.inspector", { name: label(node) })} style={{ gap: 8 }}>
      <View style={{ flexDirection: "row", alignItems: "flex-start", gap: 8 }}>
        <View style={{ flex: 1, gap: 6 }}>
          <Text accessibilityRole="header" selectable style={{ color: colors.foreground, fontSize: 16, fontWeight: "600" }}>{label(node)}</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
            <Chip text={statusText(node)} color={toneColor(colors, statusTone(node.status))} />
            {flags(node).map(flag => <Chip key={flag.text} text={flag.text} color={toneColor(colors, flag.tone)} />)}
          </View>
        </View>
        {mode !== "wide" ? <Button colors={colors} label={t(mode === "narrow" ? "agentScreen.back" : "agentScreen.hideInspector")} onPress={() => setOpen(false)} /> : null}
      </View>
      <View accessibilityRole="tablist" style={{ flexDirection: "row", borderBottomWidth: 1, borderColor: colors.border }}>
        {tabs.map(item => tabButton(t(`agentScreen.tab.${item}`), tab === item, () => setTab(item)))}
      </View>
      {tab === "summary" ? <View>
        <Field colors={colors} label={t("agentScreen.field.role")} value={node.role} />
        <Field colors={colors} label={t("agentScreen.field.target")} value={target(node) || t("agentScreen.none")} />
        <Field colors={colors} label={t("agentScreen.field.attempts")} value={t("agentScreen.attemptsValue", { attempts: node.attempts, reassigned: node.reassignments })} />
        {summary ? <Field colors={colors} label={t("agentScreen.field.updated")} value={dates.format(new Date(summary.updatedAt))} /> : null}
        <Field colors={colors} label={t("agentScreen.field.id")} value={node.id} />
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, paddingTop: 8 }}>
          {node.agentId && navigation?.openAgent
            ? <Button colors={colors} label={t("agentScreen.openSession")} onPress={() => navigation.openAgent({ agentId: node.agentId!, serverId: host.id })} />
            : <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("agentScreen.sessionUnavailable")}</Text>}
          <Button colors={colors} label={t("flow.openRun")} onPress={() => openRun(node.id)} />
        </View>
      </View> : null}
      {tab === "relations" ? <Relations topology={found.view.topology} id={node.id} link={link} colors={colors} /> : null}
      {tab === "activity" ? <View style={{ gap: 2 }}>
        {!node.observed ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("agentScreen.activityUnavailable")}</Text> : null}
        {node.lastEvent ? <Field colors={colors} label={t("agentScreen.field.lastEvent")} value={t("agentScreen.lastEvent", { kind: node.lastEvent.kind, date: dates.format(new Date(node.lastEvent.at)) })} /> : null}
        {Object.entries(summary?.history ?? {}).map(([kind, count]) => <Field key={kind} colors={colors} label={kind} value={String(count)} />)}
        <View style={{ paddingTop: 8, flexDirection: "row" }}><Button colors={colors} label={t("flow.openRun")} onPress={() => openRun(node.id)} /></View>
      </View> : null}
    </View>
  ) : <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t("agentScreen.noSelection")}</Text>;
  // Beside the list the inspector keeps its own scroll, so a long tree never pushes it out of view.
  const inspector = (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderStyle: node ? "solid" : "dashed", borderRadius: 8, backgroundColor: node ? colors.surface1 : "transparent", overflow: "hidden" }}>
      {detailOnly ? <View style={{ padding: 12 }}>{inspectorBody}</View>
        : <ScrollView style={{ maxHeight: Math.max(320, window.height - 200) }} contentContainerStyle={{ padding: 12 }}>{inspectorBody}</ScrollView>}
    </View>
  );
  const treeRow = (row: TreeRow) => {
    const item = row.node, root = row.depth === 0, active = selected === item.id, tone = toneColor(colors, statusTone(item.status));
    const itemFlags = flags(item);
    const chips = <>{itemFlags.map(flag => <Chip key={flag.text} text={flag.text} color={toneColor(colors, flag.tone)} />)}</>;
    return (
      <View key={item.id} style={{ flexDirection: "row", alignItems: "stretch", backgroundColor: active ? colors.surface2 : "transparent", borderStartWidth: 3, borderStartColor: active ? colors.accent : "transparent", paddingStart: 5 }}>
        {Array.from({ length: Math.min(row.depth, 6) }, (_, level) => <View key={level} style={{ width: 16, borderStartWidth: 1, borderStartColor: colors.border, marginStart: level === 0 ? 7 : 0 }} />)}
        {row.expandable
          ? <Pressable accessibilityRole="button" accessibilityLabel={t(row.expanded ? "agentScreen.collapse" : "agentScreen.expand", { name: label(item) })} hitSlop={8}
            accessibilityState={{ expanded: row.expanded }} onPress={() => setChosen(current => new Map(current).set(item.id, !row.expanded))} style={{ width: 24, alignItems: "center", justifyContent: "center" }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{row.expanded ? "▾" : "▸"}</Text>
          </Pressable>
          : <View style={{ width: 24 }} />}
        <Pressable accessibilityRole="button" accessibilityLabel={`${label(item)}, ${statusText(item)}`} accessibilityHint={t("agentScreen.select")} accessibilityState={{ selected: active }} onPress={() => select(item.id)}
          style={{ flex: 1, minHeight: compact ? 32 : 40, flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: compact ? 3 : 5, paddingEnd: 8 }}>
          <Dot color={tone} />
          <View style={{ flex: 1, minWidth: compact ? 140 : 0 }}>
            <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: root ? 14 : 13, fontWeight: root || row.expandable ? "600" : "400" }}>
              {label(item)}{row.expandable && !row.expanded ? <Text style={{ color: colors.foregroundMuted, fontWeight: "400" }}>{`  +${item.children.length}`}</Text> : null}
            </Text>
            {!compact ? <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>{[item.role, target(item)].filter(Boolean).join(" · ")}</Text> : null}
            {!compact && itemFlags.length ? <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 4, paddingTop: 2 }}>{chips}</View> : null}
          </View>
          {compact ? <>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, flexShrink: 1, minWidth: 0 }}>{[item.role, target(item)].filter(Boolean).join(" · ")}</Text>
            {chips}
          </> : null}
          <Text style={{ color: tone, fontSize: 11, fontWeight: "500", minWidth: compact ? 92 : undefined, textAlign: "right" }}>{statusText(item)}</Text>
        </Pressable>
      </View>
    );
  };
  const projectBlock = ({ view, list }: typeof visible[number]) => {
    const id = view.key ?? "";
    const hidden = hiddenProjects.has(id);
    const limit = pages.get(id) ?? pageOfCoordinations;
    // Coordinations keep the recency order of the list, not the topology order; rows of one coordination keep their tree order.
    const rank = new Map(list.slice(0, limit).map((item, index) => [item.root.id, index]));
    const rows = hidden ? [] : treeRows(view.topology, item => isExpanded(view.topology, item, chosen))
      .filter(row => rank.has(row.root)).sort((a, b) => rank.get(a.root)! - rank.get(b.root)!);
    const live = list.filter(item => item.live).length;
    return (
      <View key={id} style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, overflow: "hidden", backgroundColor: colors.surface0 }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: !hidden }} accessibilityLabel={t(hidden ? "agentScreen.expand" : "agentScreen.collapse", { name: projectName(view.key) })}
          onPress={() => setHiddenProjects(current => flip(current, id))}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 6, backgroundColor: colors.surface1, borderBottomWidth: hidden ? 0 : 1, borderColor: colors.border }}>
          <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{hidden ? "▸" : "▾"}</Text>
          <Text accessibilityRole="header" numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, fontWeight: "600", flex: 1 }}>{projectName(view.key)}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{[t("agentScreen.coordinations", { count: list.length }), t("agentScreen.liveCount", { count: live })].join(" · ")}</Text>
        </Pressable>
        {!hidden ? <View style={{ paddingVertical: 2 }}>{rows.map(treeRow)}</View> : null}
        {!hidden && list.length > limit ? <View style={{ padding: 8, flexDirection: "row" }}>
          <Button colors={colors} label={t("agentScreen.showMore", { count: Math.min(pageOfCoordinations, list.length - limit) })} onPress={() => setPages(current => new Map(current).set(id, limit + pageOfCoordinations))} />
        </View> : null}
      </View>
    );
  };
  const focus = found?.coordination ?? visible.find(entry => entry.list.length)?.list[0];
  const focusView = found?.view ?? visible.find(entry => entry.list.length)?.view;
  // A selection outside the current filter does not narrow the summary to an empty project.
  const summaryEntry = visible.find(entry => entry.view === focusView && entry.list.length) ?? visible.find(entry => entry.list.length);
  const graphTopology = graphMode === "summary"
    ? summaryTopology(runs, summaryEntry?.list ?? [], activity.data, now)
    : focus ? focusTopology(runs, focus, activity.data, now) : null;
  const empty = shownCount === 0 ? (
    <View style={{ borderWidth: 1, borderColor: colors.border, borderStyle: "dashed", borderRadius: 8, padding: 16, gap: 8 }}>
      <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
        {search.trim() ? t("agentScreen.noMatch") : !runs.length ? t("agentScreen.empty") : filter === "active" ? t("agentScreen.noActive") : t("agentScreen.noMatch")}</Text>
      {!search.trim() && !runs.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t("runs.empty")}</Text> : null}
      {filter === "active" && !search.trim() && runs.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t("agentScreen.noActiveHint", { count: recentCount })}</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {filter !== "recent" && recentCount ? <Button colors={colors} label={t("agentScreen.showRecent")} onPress={() => setFilter("recent")} /> : null}
        {filter !== "all" && runs.length ? <Button colors={colors} label={t("agentScreen.showAll")} onPress={() => setFilter("all")} /> : null}
        {search.trim() ? <Button colors={colors} label={t("agentScreen.clearSearch")} onPress={() => setSearch("")} /> : null}
      </View>
    </View>
  ) : null;
  const body = (
    <View style={{ flex: 1, minWidth: 0, gap: 12 }}>
      {empty}
      {graph && graphTopology && !empty ? (
        <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, overflow: "hidden", backgroundColor: colors.surface0 }}>
          <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", paddingHorizontal: 8, backgroundColor: colors.surface1, borderBottomWidth: 1, borderColor: colors.border }}>
            <View accessibilityRole="tablist" style={{ flexDirection: "row" }}>
              {tabButton(t("agentScreen.graphMode.focus"), graphMode === "focus", () => setGraphMode("focus"))}
              {tabButton(t("agentScreen.graphMode.summary"), graphMode === "summary", () => setGraphMode("summary"))}
            </View>
            <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11, flexShrink: 1 }}>
              {graphMode === "focus" && focus ? label(focus.root) : t("agentScreen.summaryOf", { count: graphTopology.nodes.size, name: projectName((summaryEntry?.view ?? focusView)?.key ?? null) })}</Text>
          </View>
          <Graph topology={graphTopology} colors={colors} selected={selected} select={id => { select(id); if (graphMode === "summary") setGraphMode("focus"); }} label={label} />
        </View>
      ) : null}
      {!graph ? visible.filter(entry => entry.list.length).map(projectBlock) : null}
    </View>
  );
  const filterTabs = (
    <View accessibilityRole="tablist" style={{ flexDirection: "row" }}>
      {agentFilters.map(item => tabButton(t(`agentScreen.filter.${item}`), filter === item, () => setFilter(item)))}
    </View>
  );
  return (
    <View onLayout={event => setWidth(event.nativeEvent.layout.width)} style={{ gap: 12 }}>
      {detailOnly ? inspector : <>
        <SettingsSection title="">
          <SettingsSelect label={t("flow.scope")} options={choices} value={project ?? ""} onValueChange={key => { setSelected(null); setProject(key || null); }} />
        </SettingsSection>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
          {filterTabs}
          <View accessibilityRole="tablist" style={{ flexDirection: "row" }}>
            {tabButton(t("agentScreen.view.tree"), !graph, () => setGraph(false))}
            {tabButton(t("agentScreen.view.graph"), graph, () => setGraph(true))}
          </View>
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
          <TextInput value={search} onChangeText={setSearch} placeholder={t("agentScreen.search")} accessibilityLabel={t("agentScreen.search")} placeholderTextColor={colors.foregroundMuted}
            style={{ flexGrow: 1, flexBasis: 220, minHeight: 32, paddingHorizontal: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 6, color: colors.foreground, backgroundColor: colors.surface1, fontSize: 13 }} />
          {mode === "intermediate" && node && !open ? <Button colors={colors} label={t("agentScreen.showInspector")} onPress={() => setOpen(true)} /> : null}
          <Button colors={colors} label={t("agentScreen.refresh")} disabled={query.isFetching} onPress={() => void query.refetch()} />
        </View>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>
          {[t("agentScreen.snapshot", { date: dates.format(new Date(first.generatedAt)) }), t("agentScreen.loaded", { count: runs.length, total: first.total })].join(" · ")}</Text>
        {query.isRefetchError ? <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("agentScreen.refreshFailed")}</Text> : null}
        <LinkedSessionsPanel colors={colors} project={project} />
        {activity.isError ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("agentScreen.activityUnavailable")}</Text> : null}
        <View style={{ flexDirection: panel ? "row" : "column", alignItems: panel ? "flex-start" : "stretch", gap: 16 }}>
          {body}
          {panel ? <View style={{ width: panelWidth }}>{inspector}</View> : null}
        </View>
        {query.hasNextPage ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Button colors={colors} label={t(query.isFetchNextPageError ? "resources.retry" : "agentScreen.loadOlder")} disabled={query.isFetchingNextPage} onPress={() => void query.fetchNextPage()} />
          {query.isFetchNextPageError ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("agentScreen.olderUnavailable")}</Text> : null}
        </View> : null}
      </>}
    </View>
  );
}

function Relations({ topology, id, link, colors }: { topology: Topology; id: string; link(item: TopologyNode): ReactNode; colors: Colors }) {
  const { t } = useTranslation(messages);
  const relations = relationsOf(topology, id);
  if (!relations) return null;
  const empty = !relations.parent && !relations.parentMissing && !relations.children.length && !relations.dependsOn.length && !relations.dependents.length && !relations.dependsOnMissing.length;
  const heading = (text: string) => <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", paddingTop: 6 }}>{text}</Text>;
  const note = (text: string) => <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{text}</Text>;
  return (
    <View>
      {empty ? note(t("agentScreen.noRelations")) : null}
      {relations.parent ? <>{heading(t("agentScreen.relation.parent"))}{link(relations.parent)}</> : null}
      {relations.parentMissing ? <>{heading(t("agentScreen.relation.parent"))}{note(t("agentScreen.parentUnavailable"))}</> : null}
      {relations.children.length ? <>{heading(t("agentScreen.relation.children"))}{relations.children.map(link)}</> : null}
      {relations.dependsOn.length || relations.dependsOnMissing.length ? <>
        {heading(t("agentScreen.relation.dependsOn"))}
        {relations.dependsOn.map(link)}
        {relations.dependsOnMissing.map(missing => <Text key={missing} style={{ color: colors.foregroundMuted, fontSize: 12 }}>{`${missing} · ${t("agentScreen.dependencyUnavailable")}`}</Text>)}
      </> : null}
      {relations.dependents.length ? <>{heading(t("agentScreen.relation.dependents"))}{relations.dependents.map(link)}</> : null}
    </View>
  );
}

/** Read-only complement of the tree: only recorded relations are drawn. The tree and the Relations tab are the textual alternative. */
function Graph({ topology, colors, selected, select, label }: {
  topology: Topology; colors: Colors; selected: string | null; select(id: string): void; label(item: TopologyNode): string;
}) {
  const { t } = useTranslation(messages);
  const [available, setAvailable] = useState(0);
  const [scale, setScale] = useState(1);
  const columns = graphColumns(topology);
  const layout = layoutGraph(topology, { nodeWidth: fitNodeWidth(columns > 1 ? columns : Math.min(3, topology.order.length), available - 16), available: available - 16 });
  const pad = 8;
  const zoom = (step: number) => setScale(current => Math.min(1.6, Math.max(0.5, Math.round((current + step) * 10) / 10)));
  const outerWidth = (layout.width + pad * 2) * scale, outerHeight = (layout.height + pad * 2) * scale;
  const stroke = (connected: boolean) => (connected ? 3 : 2);
  return (
    <View onLayout={event => setAvailable(event.nativeEvent.layout.width)}>
      <View style={{ flexDirection: "row", justifyContent: "flex-end", gap: 6, padding: 6 }}>
        <Button colors={colors} label="−" accessibilityLabel={t("agentScreen.zoomOut")} disabled={scale <= 0.5} onPress={() => zoom(-0.2)} />
        <Button colors={colors} label={`${Math.round(scale * 100)}%`} accessibilityLabel={t("agentScreen.fit")} disabled={scale === 1} onPress={() => setScale(1)} />
        <Button colors={colors} label="+" accessibilityLabel={t("agentScreen.zoomIn")} disabled={scale >= 1.6} onPress={() => zoom(0.2)} />
      </View>
      <ScrollView horizontal accessibilityLabel={t("agentScreen.graph.label")}>
       <View style={{ width: outerWidth, height: outerHeight, overflow: "hidden" }}>
        <View style={{ width: layout.width + pad * 2, height: layout.height + pad * 2, transform: [{ scale }], transformOrigin: "top left" }}>
          <View pointerEvents="none" importantForAccessibility="no-hide-descendants" style={{ position: "absolute", left: pad, top: pad }}>
            {layout.edges.map(edge => {
              const connected = selected !== null && (edge.from === selected || edge.to === selected);
              const color = edge.kind === "dependency" ? colors.accent : colors.foregroundMuted;
              const thickness = stroke(connected);
              const last = edge.path.at(-1);
              return (
                <View key={`${edge.kind}:${edge.from}:${edge.to}`} style={{ opacity: selected === null || connected ? 1 : 0.3 }}>
                  {pathSegments(edge.path, thickness).map((segment, index) => (
                    <View key={index} style={{
                      position: "absolute", left: segment.left, top: segment.top, ...(edge.kind === "dependency"
                        ? segment.horizontal ? { width: segment.width, height: 0, borderTopWidth: thickness, borderStyle: "dashed", borderColor: color } : { width: 0, height: segment.height, borderLeftWidth: thickness, borderStyle: "dashed", borderColor: color }
                        : { width: segment.width, height: segment.height, backgroundColor: color }),
                    }} />
                  ))}
                  {last ? <Text style={{ position: "absolute", left: last.x - 10, top: last.y - 8, color, fontSize: 11, lineHeight: 16 }}>▶</Text> : null}
                </View>
              );
            })}
          </View>
          {layout.nodes.map(item => {
            const node = topology.nodes.get(item.id)!;
            const active = selected === item.id;
            const tone = toneColor(colors, statusTone(node.status));
            const warn = node.attention || node.stalled;
            return (
              <Pressable key={item.id} accessibilityRole="button" accessibilityLabel={`${label(node)}, ${t(`runs.status.${node.status}`)}`} accessibilityState={{ selected: active }}
                onPress={() => select(item.id)} style={{
                  position: "absolute", left: item.x + pad, top: item.y + pad, width: item.width, height: item.height, borderRadius: 8, overflow: "hidden",
                  borderWidth: active ? 2 : 1, borderColor: active ? colors.accent : colors.border, backgroundColor: colors.surface1, paddingStart: 12, paddingEnd: 8, justifyContent: "center",
                }}>
                <View style={{ position: "absolute", left: 0, top: 0, bottom: 0, width: 4, backgroundColor: tone }} />
                <Text numberOfLines={2} style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{label(node)}</Text>
                <Text numberOfLines={1} style={{ color: warn ? colors.statusWarning : colors.foregroundMuted, fontSize: 11 }}>{`${warn ? "⚠ " : ""}${t(`runs.status.${node.status}`)} · ${node.role}`}</Text>
              </Pressable>
            );
          })}
        </View>
       </View>
      </ScrollView>
      {!layout.nodes.length ? <Text style={{ color: colors.foregroundMuted, fontSize: 13, padding: 12 }}>{t("agentScreen.empty")}</Text> : (
        <View accessibilityLabel={t("agentScreen.graph.legend")} style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 12, paddingHorizontal: 12, paddingBottom: 8 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ width: 24, height: 2, backgroundColor: colors.foregroundMuted }} />
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t("agentScreen.graph.delegation")}</Text>
          </View>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <View style={{ width: 24, height: 0, borderTopWidth: 2, borderStyle: "dashed", borderColor: colors.accent }} />
            <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t("agentScreen.graph.dependency")}</Text>
          </View>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11, flexShrink: 1 }}>{t("agentScreen.graph.legendText")}</Text>
        </View>
      )}
    </View>
  );
}
