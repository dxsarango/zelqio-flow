import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useQuery } from "@tanstack/react-query";
import { Text, View } from "react-native";
import { linkedSessionsRpc } from "../shared/linked-sessions";
import { unwrapResult } from "../shared/rpc";
import { dateFormatter } from "./format";
import { Dot, Panel, Tag, type Colors } from "./flow-ui";
import { messages } from "./translations";

/**
 * Read-only: native conversations that Zelqio routed or adopted and that are working now without a live run.
 * They are shown as native activity with the authority unconfirmed; they are never counted as runs.
 */
export function LinkedSessionsPanel({ colors, project }: { colors: Colors; project: string | null }) {
  const { t, locale } = useTranslation(messages);
  const read = useRpc(linkedSessionsRpc);
  const query = useQuery({
    queryKey: ["zelqio.flow.sessions"],
    queryFn: async () => unwrapResult(await read({})),
    staleTime: 10_000,
    refetchInterval: 15_000,
    retry: false,
  });
  const dates = dateFormatter(locale, "short");
  const sessions = (query.data?.sessions ?? []).filter(item => !project || item.projectKey === project);
  const partial = query.data && !query.data.complete;
  if (sessions.length === 0) return partial ? <Text style={{ color: colors.foregroundMuted, fontSize: 11, marginBottom: 12 }}>{t("linkedSessions.partial")}</Text> : null;
  return <Panel colors={colors} title={t("linkedSessions.title")} aside={<Tag text={String(sessions.length)} colors={colors} />}>
    <Text style={{ color: colors.foregroundMuted, fontSize: 12, paddingHorizontal: 12, paddingTop: 8 }}>{t("linkedSessions.hint")}</Text>
    {sessions.map((item, index) => <View key={item.agentId} style={{ borderTopWidth: index ? 1 : 0, borderColor: colors.border, paddingHorizontal: 12, paddingVertical: 8, gap: 2 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Dot color={colors.accent} />
        <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, flex: 1 }}>{item.title || item.agentId}</Text>
        <Tag text={t(item.pendingPermissions > 0 ? "linkedSessions.permission" : "linkedSessions.working")} colors={colors} />
      </View>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{[
        t("linkedSessions.unconfirmed"),
        t(item.linkage === "no_run" ? "linkedSessions.noRun" : "linkedSessions.afterRun"),
        item.turnStartedAt ? t("linkedSessions.since", { at: dates.format(new Date(item.turnStartedAt)) }) : null,
      ].filter(Boolean).join(" · ")}</Text>
    </View>)}
    {query.data && !query.data.complete ? <Text style={{ color: colors.foregroundMuted, fontSize: 11, padding: 12 }}>{t("linkedSessions.partial")}</Text> : null}
  </Panel>;
}
