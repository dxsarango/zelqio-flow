import { flowProjectsRpc as projectsListRpc } from "../shared/flow-snapshots";

import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsSelect, TextInput } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useMemo, useState, type ReactNode } from "react";
import { Pressable, Text, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { runStatus } from "../shared/runs";
import { layoutFor } from "./agent-topology";
import { dateFormatter } from "./format";
import { LinkedSessionsPanel } from "./linked-sessions-panel";
import { Button, Line, Panel, RunRow, Tabs, type Colors } from "./flow-ui";
import { RunInspector } from "./run-inspector";
import { attentionMessage, classifyRun, pendingDelivery, runViews } from "./run-attention";
import { groupRuns, periods, visibleGroups, type RunFilters } from "./runs-view";
import { RunsSection } from "./status";
import { messages } from "./translations";
import { useRunActivity } from "./use-run-activity";

const pageOfGroups = 20;
const panelWidth = 400;

type Props = Pick<PluginScreenProps, "host" | "navigation"> & {
  colors: Colors;
  width: number;
  project: string | null;
  setProject(value: string | null): void;
  filters: RunFilters;
  setFilters(value: RunFilters): void;
  runId: string | null;
  setRunId(id: string | null): void;
  /** New coordination while it is open: beside the list on a wide surface, in its place otherwise. */
  compose?: ReactNode;
};

export function RunsScreen({ host, navigation, colors, width, project, setProject, filters, setFilters, runId, setRunId, compose }: Props) {
  const { t, locale } = useTranslation(messages);
  const readProjects = useRpc(projectsListRpc);
  const [operations, setOperations] = useState(false);
  const [measured, setMeasured] = useState(0);
  const [chosen, setChosen] = useState<ReadonlyMap<string, boolean>>(new Map());
  const [shown, setShown] = useState<ReadonlyMap<string, number>>(new Map());
  const { query, runs, counts, first } = useRunActivity(host.id, project);
  const projects = useQuery({ queryKey: ["zelqio.flow.projects"], queryFn: async () => unwrapResult(await readProjects({})), retry: false });
  const groups = useMemo(() => groupRuns(runs), [runs]);
  const titles = useMemo(() => new Map(runs.map(run => [run.id, run.title || `${run.role} · ${run.id.slice(0, 8)}`])), [runs]);
  const dates = dateFormatter(locale, "short");
  const available = measured || width;
  const mode = available ? layoutFor(available) : "intermediate";
  const wide = mode === "wide";
  const inspector = runId
    ? <RunInspector key={runId} id={runId} colors={colors} host={host} navigation={navigation} titles={titles} openRun={setRunId} openOperations={() => setOperations(true)}
      close={wide ? undefined : () => setRunId(null)} />
    : <Panel colors={colors}><Line colors={colors} muted>{t("runList.select")}</Line></Panel>;
  if (compose && !wide) return <View onLayout={event => setMeasured(event.nativeEvent.layout.width)}>{compose}</View>;
  if (operations && !compose) return <>
    <View style={{ marginBottom: 8 }}><Button colors={colors} label={t("flow.back")} onPress={() => setOperations(false)} /></View>
    <RunsSection project={project} />
  </>;
  // Its own key, so the measured list mounts as a new node (see the loading view of the screen).
  if (!first) return <View key="pending" style={{ gap: 12 }}>
    <Panel colors={colors}><Line colors={colors}>{t(query.isPending ? "runs.loading" : "runs.unavailable")}</Line>
      <View style={{ padding: 12, flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        <Button colors={colors} label={t("resources.retry")} disabled={query.isFetching} onPress={() => void query.refetch()} />
        <Button colors={colors} label={t("runInspector.operations")} onPress={() => setOperations(true)} />
      </View></Panel>
    {compose ?? (runId ? inspector : null)}
  </View>;
  const now = first.generatedAt;
  const known = projects.data?.projects ?? [];
  const choices = [{ value: "", label: t("flow.all") }, ...known.map(item => ({ value: item.key, label: item.name || item.key }))];
  if (project && !known.some(item => item.key === project)) choices.push({ value: project, label: project });
  const projectName = (key: string | null) => known.find(item => item.key === key)?.name || key?.split("/").filter(Boolean).at(-1) || null;
  const list = visibleGroups(groups, filters, now);
  const detailOnly = !wide && runId !== null;
  const set = (patch: Partial<RunFilters>) => setFilters({ ...filters, ...patch });
  const limit = shown.get(filters.view) ?? pageOfGroups;
  const filtered = filters.search.trim() !== "" || filters.status !== "" || (filters.view === "history" && filters.period !== "all");
  const note = (run: typeof runs[number]) => {
    if (classifyRun(run).attention) return t(attentionMessage(run));
    if (run.status === "waiting_quota" && run.resumeAt) return t("runs.waitingUntil", { at: dates.format(new Date(run.resumeAt)) });
    const delivery = pendingDelivery(run);
    return delivery ? t(`runs.git.${delivery}`) : undefined;
  };
  const rows = list.slice(0, limit).map(group => {
    const root = group.root;
    const delegated = group.members.length - 1;
    const open = chosen.get(root.id) ?? (filters.view !== "history" || !classifyRun(root).history);
    const members = open ? group.members : group.members.slice(0, 1);
    return <View key={root.id} style={{ borderTopWidth: 1, borderColor: colors.border }}>
      {members.map(({ run, depth }, index) => <RunRow key={run.id} run={run} colors={colors} first={index === 0} indent={depth} selected={run.id === runId}
        projectName={depth === 0 && !project ? projectName(run.projectKey) : null} note={note(run)} onPress={() => setRunId(run.id)} />)}
      {delegated > 0 ? <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
        accessibilityLabel={t(open ? "runList.collapse" : "runList.expand", { name: titles.get(root.id) ?? root.id })}
        onPress={() => setChosen(current => new Map(current).set(root.id, !open))}
        style={{ paddingHorizontal: 12, paddingVertical: 4, backgroundColor: colors.surface0 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{`${open ? "▾" : "▸"} ${t("runList.delegated", { count: delegated })}`}</Text>
      </Pressable> : null}
    </View>;
  });
  const empty = list.length === 0 ? (
    <View style={{ padding: 16, gap: 6 }}>
      <Text style={{ color: colors.foreground, fontSize: 14, fontWeight: "600" }}>
        {first.total === 0 ? t("runList.emptyNone") : filtered ? t("runList.noMatch") : t(`runList.emptyView.${filters.view}`)}</Text>
      {first.total === 0 ? <Text style={{ color: colors.foregroundMuted, fontSize: 13 }}>{t("runs.empty")}</Text> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
        {filtered ? <Button colors={colors} label={t("runList.clearFilters")} onPress={() => set({ status: "", search: "", period: "all" })} /> : null}
        {!filtered && filters.view === "active" && counts.attention > 0 ? <Button colors={colors} label={t("runList.view.attention")} onPress={() => set({ view: "attention" })} /> : null}
      </View>
    </View>
  ) : null;
  if (detailOnly) return inspector;
  return <View style={{ gap: 8 }} onLayout={event => setMeasured(event.nativeEvent.layout.width)}>
    <LinkedSessionsPanel colors={colors} project={project} />
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "flex-end", justifyContent: "space-between", borderBottomWidth: 1, borderColor: colors.border }}>
      <Tabs items={runViews} value={filters.view} colors={colors} label={item => `${t(`runList.view.${item}`)} (${counts[item]})`} onChange={view => set({ view })} />
      {filters.view === "history" ? <Tabs items={periods} value={filters.period} colors={colors} label={item => t(`runList.period.${item}`)} onChange={period => set({ period })} /> : null}
    </View>
    <Line colors={colors} muted>{t("runList.countHint")}</Line>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
      <TextInput value={filters.search} onChangeText={search => set({ search })} placeholder={t("runList.search")} accessibilityLabel={t("runList.search")} placeholderTextColor={colors.foregroundMuted}
        style={{ flexGrow: 1, flexBasis: 220, minHeight: 32, paddingHorizontal: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 6, color: colors.foreground, backgroundColor: colors.surface1, fontSize: 13 }} />
      <Button colors={colors} label={t("runs.refresh")} disabled={query.isFetching} onPress={() => void query.refetch()} />
      <Button colors={colors} label={t("runInspector.operations")} onPress={() => setOperations(true)} />
    </View>
    <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
      <View style={{ flexGrow: 1, flexBasis: 220 }}><SettingsSelect label={t("flow.scope")} value={project ?? ""} options={choices} onValueChange={value => setProject(value || null)} /></View>
      <View style={{ flexGrow: 1, flexBasis: 220 }}><SettingsSelect label={t("runInspector.status")} value={filters.status}
        options={[{ value: "" as const, label: t("runInspector.allStatuses") }, ...runStatus.options.map(value => ({ value, label: t(`runs.status.${value}`) }))]}
        onValueChange={status => set({ status })} /></View>
    </View>
    <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted, fontSize: 11 }}>
      {[t("agentScreen.snapshot", { date: dates.format(new Date(now)) }), t("agentScreen.loaded", { count: runs.length, total: first.total })].join(" · ")}</Text>
    {projects.isError ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("flow.projectError")}</Text> : null}
    {query.isRefetchError ? <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("agentScreen.refreshFailed")}</Text> : null}
    <View style={{ flexDirection: wide ? "row" : "column", alignItems: wide ? "flex-start" : "stretch", gap: 16 }}>
      <View style={{ flex: 1, minWidth: 0 }}>
        <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, overflow: "hidden", backgroundColor: colors.surface1 }}>
          {empty ?? rows}
        </View>
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingTop: 8 }}>
          {list.length > limit ? <Button colors={colors} label={t("runList.showMore", { count: Math.min(pageOfGroups, list.length - limit) })} onPress={() => setShown(current => new Map(current).set(filters.view, limit + pageOfGroups))} /> : null}
          {query.hasNextPage ? <Button colors={colors} label={t(query.isFetchNextPageError ? "resources.retry" : "agentScreen.loadOlder")} disabled={query.isFetching} onPress={() => void query.fetchNextPage()} /> : null}
          {query.isFetchNextPageError ? <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("agentScreen.olderUnavailable")}</Text> : null}
        </View>
      </View>
      {wide ? <View style={{ width: panelWidth }}>{compose ?? inspector}</View> : null}
    </View>
  </View>;
}
