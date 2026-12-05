import { activityGetRpc } from "../shared/activity";
import { flowRunsPageRpc as runsPageRpc } from "../shared/flow-snapshots";
import { useRpc, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow, SettingsSection } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { type RunSummary } from "../shared/run-views";
import { dateFormatter, groupRunsUnderParents } from "./format";
import { indexActivity, notableProviders, runActivityFlags } from "./activity-view";
import { messages } from "./translations";

type Props = Pick<PluginScreenProps, "host" | "navigation"> & { project: string | null; openRun(id: string): void };

export function AgentsScreen({ project, host, navigation, openRun }: Props) {
  const { t, locale } = useTranslation(messages);
  const read = useRpc(runsPageRpc);
  const readActivity = useRpc(activityGetRpc);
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
  const byRun = indexActivity(activity.data);
  const providers = notableProviders(activity.data);
  const loadedIds = new Set(query.data.items.map(run => run.id));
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
      {[...groups].map(([project, runs]) => (
        <SettingsSection key={project ?? ""} title={project?.split("/").filter(Boolean).at(-1) ?? t("agentScreen.unknownProject")}>
          {groupRunsUnderParents(runs).map(({ run, depth }) => {
            const session = run.current;
            const details = [run.role, t(`runs.status.${run.status}`), session?.provider, session?.model];
            if (run.parentRunId && !loadedIds.has(run.parentRunId)) details.push(t("agentScreen.parentUnavailable"));
            const { flags, lastEvent } = runActivityFlags(byRun.get(run.id));
            for (const flag of flags) details.push(t(`agentScreen.flag.${flag}`));
            if (lastEvent) details.push(t("agentScreen.lastEvent", { kind: lastEvent.kind, date: dates.format(new Date(lastEvent.at)) }));
            return (
              <View key={run.id} style={{ paddingStart: Math.min(depth, 3) * 12 }}>
                <SettingsAction label={run.title || run.id} hint={details.filter(Boolean).join(" · ")} actionLabel={t("flow.openRun")} onPress={() => openRun(run.id)} />
                {session && navigation?.openAgent ? <SettingsAction label={t("agentScreen.session")} actionLabel={t("agentScreen.openSession")}
                  onPress={() => navigation.openAgent({ agentId: session.agentId, serverId: host.id })} />
                  : <SettingsRow label={t("agentScreen.sessionUnavailable")} />}
              </View>
            );
          })}
        </SettingsSection>
      ))}
    </>
  );
}
