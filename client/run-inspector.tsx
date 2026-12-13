import { flowEvidenceRpc as evidencePreviewRpc, flowRunsAcknowledgeRpc, flowRunsGetRpc as runsGetRpc } from "../shared/flow-snapshots";

import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type ReactNode } from "react";
import { Linking, Text, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { sessionStateRpc } from "../shared/session-state";
import type { RunDetailData } from "../shared/run-views";
import { anchorRef } from "../shared/runs";
import { isRootCoordinator } from "./runs-view";
import { dateFormatter } from "./format";
import { Button, Dot, Line, Panel, Tabs, Tag, toneColor, type Colors } from "./flow-ui";
import { statusTone } from "./agent-topology";
import { attentionMessage, awaitingManualMerge, classifyRun } from "./run-attention";
import { messages } from "./translations";
import { agentOutcomeStatusKey, splitInspectorEvidence } from "./run-inspector-view";

const panes = ["result", "events", "agents", "delivery"] as const;
type Pane = typeof panes[number];
const eventLimit = 30;
const eventKinds = ["queued", "started", "exhausted", "reassigned", "waiting", "resumed", "delivered", "failed", "cancelled", "stalled", "progress", "reconciled"] as const;
type EventKind = typeof eventKinds[number];
const isEventKind = (kind: string): kind is EventKind => (eventKinds as readonly string[]).includes(kind);

function Field({ label, value, colors }: { label: string; value: ReactNode; colors: Colors }) {
  return <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: 12, paddingVertical: 4 }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: 12, width: 110 }}>{label}</Text>
    <Text selectable style={{ color: colors.foreground, fontSize: 12, flex: 1 }}>{value}</Text>
  </View>;
}

function DeliveryPane({ run, colors }: { run: RunDetailData; colors: Colors }) {
  const { t, locale } = useTranslation(messages);
  const dates = dateFormatter(locale, "short");
  const read = useRpc(evidencePreviewRpc);
  const query = useQuery({
    queryKey: ["zelqio.flow.evidence", run.id, run.delivery?.sha],
    queryFn: async () => unwrapResult(await read({ runId: run.id })),
    retry: false,
  });
  const delivery = query.data;
  const projection = delivery?.available && delivery.projection.candidateSha === run.delivery?.sha ? delivery.projection : null;
  const url = run.delivery?.prUrl;
  const checks = run.delivery?.fix?.checks;
  const state = run.delivery?.state;
  const known = ["pending", "no_changes", "local", "remote_denied", "review", "checks", "merged", "direct", "integrated", "blocked", "unmanaged", "manual"] as const;
  const label = awaitingManualMerge(run) ? t("runInspector.awaitingManualMerge")
    : state && (known as readonly string[]).includes(state) ? t(`runs.git.${state as typeof known[number]}`) : state;
  const safeUrl = url && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/.test(url) ? url : null;
  return <>
    {!run.delivery && !run.git ? <Line colors={colors} muted>{t("runList.noDelivery")}</Line> : null}
    <View style={{ paddingVertical: 4 }}>
      {run.delivery ? <Field colors={colors} label={t("runInspector.deliveryState")} value={label} /> : null}
      {run.delivery?.reason ? <Field colors={colors} label={t("runList.reason")} value={run.delivery.reason} /> : null}
      {run.resolution ? <>
        <Field colors={colors} label={t("runList.resolution")} value={t(run.resolution.relation === "same" ? "runList.mergedSame" : "runList.mergedContained")} />
        {run.resolution.relation === "contained" ? <Field colors={colors} label={t("runList.mergedHead")} value={run.resolution.mergedHeadSha} /> : null}
        <Field colors={colors} label={t("runList.mergeCommit")} value={run.resolution.mergeSha} />
        {run.resolution.reviewedSha ? <Field colors={colors} label={t("runList.reviewed")} value={run.resolution.reviewedSha} /> : null}
      </> : null}
      {run.git ? <Field colors={colors} label={t("runList.branch")} value={`${run.git.branch} (${t("runInspector.base", { ref: anchorRef(run.git.baseRef) })})`} /> : null}
      {run.git ? <Field colors={colors} label={t("runList.baseSha")} value={run.git.baseSha.slice(0, 12)} /> : null}
      {run.delivery?.sha ? <Field colors={colors} label={t("runList.candidate")} value={run.delivery.sha} /> : null}
      {run.delivery?.iteration ? <Field colors={colors} label={t("runList.iteration")} value={String(run.delivery.iteration)} /> : null}
      {run.effective ? <Field colors={colors} label={t("runInspector.workflow")} value={t(`options.workflow.${run.effective.workflow}`)} /> : null}
      {run.effective ? <Field colors={colors} label={t("runInspector.remote")} value={t(`options.remote.${run.effective.remoteAuthorization}`)} /> : null}
      {run.delivery?.approval ? <Field colors={colors} label={t("runList.approval")} value={t("runInspector.approvalExpires", { at: dates.format(new Date(run.delivery.approval.expiresAt)) })} /> : null}
    </View>
    {checks?.length ? <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingVertical: 6 }}>
      {checks.map(check => <View key={check.name} style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingVertical: 2 }}>
        <Dot color={check.status === "passed" ? colors.statusSuccess : colors.statusDanger} />
        <Text style={{ color: colors.foreground, fontSize: 12 }}>{`${check.name}: ${check.status}`}</Text>
      </View>)}
    </View> : null}
    <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingVertical: 6 }}>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", paddingHorizontal: 12, paddingBottom: 4 }}>{t("runList.evidence")}</Text>
      {query.isPending ? <Line colors={colors} muted>{t("state.loading")}</Line> : null}
      {query.isError ? <Line colors={colors} muted>{t("runInspector.evidenceMissing")}</Line> : null}
      {!query.isPending && !query.isError && !projection ? <Line colors={colors} muted>{t("runInspector.evidenceMissing")}</Line> : null}
      {projection ? (() => {
        const evidence = splitInspectorEvidence(projection.evidence);
        return <>
          {evidence.agentOutcome ? <View style={{ borderBottomWidth: 1, borderColor: colors.border, paddingVertical: 6 }}>
            <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", paddingHorizontal: 12, paddingBottom: 4 }}>{t("runInspector.agentOutcome")}</Text>
            <View style={{ paddingHorizontal: 12, paddingVertical: 3 }}>
              <Text selectable style={{ color: colors.foreground, fontSize: 12 }}>{t(agentOutcomeStatusKey(run.outcome?.state))}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t("runInspector.agentOutcomeNote")}</Text>
            </View>
          </View> : null}
          {evidence.local.map(check => (
            <View key={`local:${check.command}`} style={{ paddingHorizontal: 12, paddingVertical: 3 }}>
              <Text selectable style={{ color: colors.foreground, fontSize: 12 }}>{`${t("runInspector.localChecks")}: ${check.command}`}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{[check.status, ...check.limitations].join(" · ")}</Text>
            </View>
          ))}
          {evidence.local.length === 0 ? <Line colors={colors} muted>{t("runInspector.noLocalChecks")}</Line> : null}
          {evidence.ci.map(check => (
            <View key={`ci:${check.command}`} style={{ paddingHorizontal: 12, paddingVertical: 3 }}>
              <Text selectable style={{ color: colors.foreground, fontSize: 12 }}>{`CI: ${check.command}`}</Text>
              <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{[check.status, ...check.limitations].join(" · ")}</Text>
            </View>
          ))}
          <Field colors={colors} label={t("runInspector.preview")} value={t(`runInspector.health.${projection.preview.health}`)} />
        </>;
      })() : null}
    </View>
    {safeUrl ? <View style={{ padding: 12, borderTopWidth: 1, borderColor: colors.border }}>
      <Button colors={colors} label={t("runs.git.open")} onPress={() => void Linking.openURL(safeUrl).catch(() => undefined)} />
    </View> : null}
  </>;
}

export function RunInspector({ id, close, navigation, host, colors, openRun, titles, openOperations }: Pick<PluginScreenProps, "navigation" | "host"> & {
  id: string; close?(): void; colors: Colors; openRun(id: string): void; titles: ReadonlyMap<string, string>; openOperations(): void;
}) {
  const { t, locale } = useTranslation(messages);
  const [pane, setPane] = useState<Pane>("result");
  const [details, setDetails] = useState(false);
  const [allEvents, setAllEvents] = useState(false);
  const read = useRpc(runsGetRpc);
  const query = useQuery({ queryKey: ["zelqio.flow.run", id], queryFn: async () => unwrapResult(await read({ id })), refetchInterval: 15_000, retry: false });
  const run = query.data;
  // Only a live coordinator has an authority to show. The reading changes nothing and reconciles nothing.
  const coordinator = !!run && run.parentRunId === null && run.capability === "coordinate" && (run.status === "running" || run.status === "waiting_quota");
  const readSession = useRpc(sessionStateRpc);
  const session = useQuery({ queryKey: ["zelqio.flow.session", id, run?.current?.agentId ?? null], queryFn: async () => unwrapResult(await readSession({ runId: id })), enabled: coordinator, refetchInterval: 5_000, retry: false });
  // A reading that failed to refresh, or of another attempt than the one shown, says nothing about its authority.
  const authority = session.isError || !session.data || session.data.epoch !== run?.attempts ? null : session.data.authority;
  const dates = dateFormatter(locale, "short");
  const client = useQueryClient();
  const mark = useRpc(flowRunsAcknowledgeRpc);
  const acknowledge = useMutation({
    mutationFn: async (incident: string) => unwrapResult(await mark({ id, incident })),
    // Also after a refusal: the run may have changed since it was read.
    onSettled: () => Promise.all([query.refetch(), client.invalidateQueries({ queryKey: ["zelqio.flow.run-activity"] })]),
  });
  const aside = close ? <Button colors={colors} label={t("runList.back")} onPress={close} /> : null;
  if (query.isPending) return <Panel colors={colors} title={id} aside={aside}><Line colors={colors}>{t("runs.loading")}</Line></Panel>;
  if (!run) return <Panel colors={colors} title={id} aside={aside}>
    <Line colors={colors}>{t("runs.unavailable")}</Line>
    <View style={{ padding: 12 }}><Button colors={colors} label={t("resources.retry")} onPress={() => void query.refetch()} /></View>
  </Panel>;
  const summary = run;
  const stale = query.isRefetchError
    ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingTop: 8 }}>
      <Text accessibilityLiveRegion="polite" style={{ color: colors.statusWarning, fontSize: 12 }}>{t("runList.stale")}</Text>
      <Button colors={colors} label={t("resources.retry")} onPress={() => void query.refetch()} />
    </View> : null;
  const name = run.title || `${run.role} · ${run.id.slice(0, 8)}`;
  const open = run.status === "running" || run.status === "waiting_quota" || run.status === "queued";
  const attention = classifyRun(run).attention;
  const why: string[] = [];
  if (run.status === "failed") why.push(run.error?.text ?? t("runList.failedNoReason"));
  if (run.status === "waiting_quota") why.push(run.resumeAt ? t("runs.waitingUntil", { at: dates.format(new Date(run.resumeAt)) }) : t("runList.waitingNoTime"));
  if (run.status === "queued") why.push(t("runList.queuedWhy"));
  if (attention && run.status !== "failed") why.push(t(attentionMessage(run)), ...(run.outcome?.notes ?? []));
  if (run.delivery?.reason && attention) why.push(run.delivery.reason);
  const outcome = run.outcome ? t(run.outcome.state === "ok" ? "runList.outcome.ok" : "runList.outcome.needsReview") : t("runList.outcome.notAssessed");
  const events = [...run.events].reverse();
  const shownEvents = allEvents ? events : events.slice(0, eventLimit);
  const target = (agentId: string) => navigation?.openAgent ? () => navigation.openAgent({ agentId, serverId: host.id }) : null;
  const parent = summary.parentRunId;
  const conversation = coordinator && run.current ? target(run.current.agentId) : null;
  return <Panel colors={colors} title={name} aside={aside}>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 6, paddingHorizontal: 12, paddingTop: 8 }}>
      <Dot color={toneColor(colors, statusTone(run.status))} />
      <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{t(`runs.status.${run.status}`)}</Text>
      <Tag colors={colors} text={outcome} />
      {run.attempts > 1 ? <Tag colors={colors} text={t("runList.attempts", { count: run.attempts })} /> : null}
    </View>
    {stale}
    {coordinator ? <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: 8, paddingHorizontal: 12, paddingTop: 8 }}>
      <Text accessibilityLiveRegion="polite" style={{ color: authority === "authoritative" ? colors.foreground : colors.statusWarning, fontSize: 12 }}>
        {`${t("coordination.authority")}: ${authority ? t(`coordination.verdict.${authority}`) : t("flow.unknown")}`}</Text>
      {conversation ? <Button colors={colors} label={t("coordination.openConversation")} onPress={conversation} /> : null}
    </View> : null}
    <View style={{ borderBottomWidth: 1, borderColor: colors.border }}>
      <Tabs<Pane> items={panes} value={pane} label={item => t(`runInspector.${item}` as const)} onChange={setPane} colors={colors} />
    </View>
    {pane === "result" ? <>
      {why.length ? <View style={{ margin: 12, padding: 10, borderWidth: 1, borderColor: run.status === "failed" ? colors.statusDanger : colors.statusWarning, borderRadius: 6, gap: 4 }}>
        <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "600" }}>{t(run.acknowledgement ? "runList.why.seen" : open && !attention ? "runList.why.waiting" : "runList.why.title")}</Text>
        {why.map((line, index) => <Text key={index} selectable style={{ color: colors.foreground, fontSize: 12 }}>{line}</Text>)}
      </View> : null}
      {attention && run.acknowledgeable ? <View style={{ paddingHorizontal: 12, paddingBottom: 8, gap: 4 }}>
        <Button colors={colors} label={t("runInspector.acknowledge")} disabled={acknowledge.isPending} onPress={() => acknowledge.mutate(run.acknowledgeable!)} />
        <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t("runInspector.acknowledgeHint")}</Text>
        {acknowledge.error ? <Text accessibilityLiveRegion="polite" selectable style={{ color: colors.statusWarning, fontSize: 12 }}>{acknowledge.error.message}</Text> : null}
      </View> : null}
      {run.acknowledgement ? <Line colors={colors} muted>{t("runInspector.acknowledged", { at: dates.format(new Date(run.acknowledgement.at)) })}</Line> : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", paddingHorizontal: 12, paddingTop: 8 }}>{t("runList.request")}</Text>
      <Text selectable style={{ color: colors.foreground, fontSize: 12, paddingHorizontal: 12, paddingBottom: 6 }}>{run.prompt.text}{run.prompt.truncated ? " …" : ""}</Text>
      <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", paddingHorizontal: 12, paddingTop: 6 }}>{t("runInspector.result")}</Text>
      <Text selectable style={{ color: run.result ? colors.foreground : colors.foregroundMuted, fontSize: 12, paddingHorizontal: 12, paddingBottom: 6 }}>
        {run.result ? run.result.text : t("runInspector.resultMissing")}{run.result?.truncated ? " …" : ""}</Text>
      {run.result?.truncated || run.error?.truncated ? <Line colors={colors} muted>{t("flow.truncated")}</Line> : null}
      <View style={{ padding: 12, flexDirection: "row", flexWrap: "wrap", gap: 8, borderTopWidth: 1, borderColor: colors.border }}>
        <Button colors={colors} label={t(details ? "runList.hideDetails" : "runList.details")} onPress={() => setDetails(value => !value)} />
        <Button colors={colors} label={t("runInspector.operations")} onPress={openOperations} />
      </View>
      {details ? <View style={{ paddingBottom: 8 }}>
        <Field colors={colors} label={t("runList.id")} value={run.id} />
        <Field colors={colors} label={t("runList.role")} value={`${run.role} · ${run.capability}`} />
        <Field colors={colors} label={t("runList.created")} value={dates.format(new Date(run.createdAt))} />
        <Field colors={colors} label={t("runList.updated")} value={dates.format(new Date(run.updatedAt))} />
        <Field colors={colors} label={t("runInspector.requested")} value={run.requested?.mode || run.requested?.strategy
          ? [run.requested.mode ? t(`options.mode.${run.requested.mode}`) : "", run.requested.strategy ? t(`options.strategy.${run.requested.strategy}`) : ""].filter(Boolean).join(" · ") : t("runInspector.inherited")} />
        <Field colors={colors} label={t("runInspector.effective")} value={run.effective ? [t(`options.mode.${run.effective.mode}`), t(`options.strategy.${run.effective.strategy}`)].join(" · ") : t("flow.unknown")} />
      </View> : null}
    </> : null}
    {pane === "events" ? <View style={{ paddingVertical: 4 }}>
      {events.length === 0 ? <Line colors={colors} muted>{t("runInspector.eventsMissing")}</Line> : shownEvents.map((event, index) => (
        <View key={index} style={{ paddingHorizontal: 12, paddingVertical: 5, borderTopWidth: index ? 1 : 0, borderColor: colors.border }}>
          <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>{isEventKind(event.kind) ? t(`runList.event.${event.kind}`) : event.kind}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{[dates.format(new Date(event.at)), event.provider, event.model].filter(Boolean).join(" · ")}</Text>
          {event.note ? <Text selectable style={{ color: colors.foreground, fontSize: 11 }}>{event.note}</Text> : null}
        </View>
      ))}
      {events.length > eventLimit && !allEvents ? <View style={{ padding: 8 }}><Button colors={colors} label={t("runList.showMore", { count: events.length - eventLimit })} onPress={() => setAllEvents(true)} /></View> : null}
    </View> : null}
    {pane === "agents" ? <View style={{ paddingVertical: 4 }}>
      {run.current ? <>
        <Field colors={colors} label={t("runList.resource")} value={`${run.current.provider} · ${run.current.model}`} />
        <Field colors={colors} label={t("runList.role")} value={`${run.role} · ${run.capability}`} />
        <Field colors={colors} label={t("runList.attemptsLabel")} value={String(run.attempts)} />
        <View style={{ padding: 12 }}>
          {target(run.current.agentId) ? <Button colors={colors} label={t("runInspector.openAgent")} onPress={target(run.current.agentId)!} /> : <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("agentScreen.sessionUnavailable")}</Text>}
        </View>
      </> : <Line colors={colors} muted>{t("runInspector.agentMissing")}</Line>}
      <View style={{ borderTopWidth: 1, borderColor: colors.border, paddingVertical: 6 }}>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", paddingHorizontal: 12, paddingBottom: 4 }}>{t("runList.coordination")}</Text>
        {parent ? <View style={{ paddingHorizontal: 12, paddingBottom: 6 }}><Button colors={colors} label={t("runList.parent", { name: titles.get(parent) ?? parent.slice(0, 8) })} onPress={() => openRun(parent)} /></View> : <Line colors={colors} muted>{t(isRootCoordinator(run) ? "runList.rootCoordinator" : "runList.noParent")}</Line>}
        {run.childRunIds.length ? run.childRunIds.map(child => <View key={child} style={{ paddingHorizontal: 12, paddingBottom: 6 }}>
          <Button colors={colors} label={titles.get(child) ?? child.slice(0, 8)} onPress={() => openRun(child)} /></View>) : <Line colors={colors} muted>{t("runList.noChildren")}</Line>}
      </View>
    </View> : null}
    {pane === "delivery" ? <DeliveryPane run={run} colors={colors} /> : null}
  </Panel>;
}
