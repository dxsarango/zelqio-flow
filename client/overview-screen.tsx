import { flowProjectsRpc as projectsListRpc } from "../shared/flow-snapshots";

import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import type { RunSummary } from "../shared/run-views";
import { dateFormatter } from "./format";
import { Button, Line, Panel, RunRow, Stat, Tag, type Colors } from "./flow-ui";
import { LinkedSessionsPanel } from "./linked-sessions-panel";
import { summarizeOverview } from "./overview-view";
import { attentionMessage, pendingDelivery, runViews, type RunView } from "./run-attention";
import { useZelqioSettings } from "./settings-common";
import { messages } from "./translations";
import { useRunActivity } from "./use-run-activity";

const preview = 6;

interface Props {
  hostId: string;
  colors: Colors;
  compact: boolean;
  project: string | null;
  setProject(value: string | null): void;
  openRun(id: string): void;
  openRuns(view?: RunView): void;
  openAgents(): void;
  openResources(): void;
  openSettings(): void;
}

export function OverviewScreen({ hostId, colors, compact, project, setProject, openRun, openRuns, openAgents, openResources, openSettings }: Props) {
  const { t, locale } = useTranslation(messages);
  const settings = useZelqioSettings();
  const readProjects = useRpc(projectsListRpc);
  const projects = useQuery({ queryKey: ["zelqio.flow.projects"], queryFn: async () => unwrapResult(await readProjects({})), retry: false });
  const { query, runs, counts, first: page } = useRunActivity(hostId, project);
  const known = projects.data?.projects ?? [];
  const choices = [{ value: "", label: t("flow.all") }, ...known.map(item => ({ value: item.key, label: item.name || item.key }))];
  if (project && !known.some(item => item.key === project)) choices.push({ value: project, label: project });
  const projectName = (key: string | null) => known.find(item => item.key === key)?.name || key?.split("/").filter(Boolean).at(-1) || t("agentScreen.unknownProject");
  const dates = dateFormatter(locale, "short");
  const data = page ? summarizeOverview(runs) : null;
  const scoped = !project;
  const section = (view: RunView, list: RunSummary[], note: (run: RunSummary) => string | undefined, empty?: string) => (
    <Panel title={t(`runList.view.${view}`)} colors={colors} aside={list.length ? <Tag text={String(list.length)} colors={colors} /> : null}>
      {list.length === 0 ? <Line colors={colors} muted>{empty ?? t("flow.none")}</Line> : list.slice(0, preview).map((run, index) => (
        <RunRow key={run.id} run={run} colors={colors} first={index === 0} note={note(run)} onPress={() => openRun(run.id)} projectName={scoped && run.projectKey ? projectName(run.projectKey) : null} />
      ))}
      {list.length > preview ? <View style={{ padding: 8, borderTopWidth: 1, borderColor: colors.border }}>
        <Button colors={colors} label={t("overview.moreInRuns", { count: list.length - preview })} onPress={() => openRuns(view)} />
      </View> : null}
    </Panel>
  );
  const activeNote = (run: RunSummary) => {
    if (run.status === "waiting_quota" && run.resumeAt) return t("runs.waitingUntil", { at: dates.format(new Date(run.resumeAt)) });
    const delivery = pendingDelivery(run);
    return delivery ? t(`runs.git.${delivery}`) : undefined;
  };
  const empty = page && page.total === 0;
  return <>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 8 }}>
      <View style={{ flexGrow: 1, minWidth: 220 }}>
        <SettingsSelect label={t("flow.scope")} options={choices} value={project ?? ""} onValueChange={key => setProject(key || null)} />
      </View>
      <Button colors={colors} label={t("runs.refresh")} disabled={query.isFetching} onPress={() => void Promise.all([query.refetch(), projects.refetch()])} />
    </View>
    {projects.isError ? <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginBottom: 8 }}>{t("flow.projectError")}</Text> : null}
    {query.isPending ? <Panel colors={colors}><Line colors={colors}>{t("runs.loading")}</Line></Panel> : null}
    {query.isError && !query.isFetchNextPageError ? <Panel colors={colors}>
      <Line colors={colors}>{t("overview.stateUnknown")}</Line>
      <View style={{ padding: 12 }}><Button colors={colors} label={t("resources.retry")} onPress={() => void query.refetch()} /></View>
    </Panel> : null}
    {page && data ? <>
      <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted, fontSize: 12, marginBottom: 8 }}>{[
        t("flow.observed", { at: dates.format(new Date(page.generatedAt)) }),
        query.isError ? t("flow.cached") : null,
        page.total > runs.length ? t("flow.older", { count: runs.length, total: page.total }) : null,
      ].filter(Boolean).join(" · ")}</Text>
      {query.isFetchNextPageError ? <View style={{ marginBottom: 8 }}>
        <Line colors={colors} muted>{t("agentScreen.olderUnavailable")}</Line>
        <Button colors={colors} label={t("resources.retry")} onPress={() => void query.fetchNextPage()} />
      </View> : null}
      <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
        {runViews.map(view => <Stat key={view} colors={colors} label={t(`runList.view.${view}`)} value={counts[view]} onPress={() => openRuns(view)} />)}
      </View>
      <Line colors={colors} muted>{t("runList.countHint")}</Line>
      {empty ? <><LinkedSessionsPanel colors={colors} project={project} /><Panel colors={colors} title={t("overview.emptyTitle")}>
        <Line colors={colors}>{t("runs.empty")}</Line>
        <View style={{ padding: 12, flexDirection: "row", flexWrap: "wrap", gap: 8 }}>
          <Button colors={colors} label={t("flow.resources")} onPress={openResources} />
          <Button colors={colors} label={t("flow.settings")} onPress={openSettings} />
        </View>
      </Panel></> : <>
        <View style={{ flexDirection: compact ? "column" : "row", gap: 12, alignItems: "flex-start" }}>
          <View style={{ flex: 1, minWidth: 0, alignSelf: "stretch" }}>
            {section("attention", data.attention, run => t(attentionMessage(run)), query.isError ? t("overview.stateUnknown") : t("overview.noAttention"))}
            <LinkedSessionsPanel colors={colors} project={project} />
            {section("active", data.active, activeNote)}
            {section("history", data.history, () => undefined)}
          </View>
          <View style={compact ? { alignSelf: "stretch" } : { width: 300 }}>
            <Panel title={t("overview.projects")} colors={colors}>
              {data.projects.map((row, index) => {
                const active = row.key === project;
                return <View key={String(row.key)} style={{ borderTopWidth: index ? 1 : 0, borderColor: colors.border, paddingHorizontal: 12, paddingVertical: 8, backgroundColor: active ? colors.surface2 : undefined }}>
                  <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13 }}>{projectName(row.key)}</Text>
                  <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t("overview.projectLine", { active: row.active, attention: row.attention, history: row.history })}</Text>
                  {row.key !== null && !active ? <View style={{ paddingTop: 4 }}><Button colors={colors} label={t("overview.filterProject")} onPress={() => setProject(row.key)} /></View> : null}
                </View>;
              })}
            </Panel>
            <Panel title={t("flow.context")} colors={colors}>
              <Line colors={colors} muted>{settings.status === "ready"
                ? [t(`options.mode.${settings.values.mode}`), t(`options.strategy.${settings.values.strategy}`)].join(" · ")
                : t(settings.status === "loading" ? "state.loading" : "flow.unknown")}</Line>
              <View style={{ padding: 12, flexDirection: "row", flexWrap: "wrap", gap: 8, borderTopWidth: 1, borderColor: colors.border }}>
                <Button colors={colors} label={t("flow.runs")} onPress={() => openRuns()} />
                <Button colors={colors} label={t("flow.agents")} onPress={openAgents} />
                <Button colors={colors} label={t("flow.resources")} onPress={openResources} />
              </View>
            </Panel>
          </View>
        </View>
      </>}
    </> : null}
  </>;
}
