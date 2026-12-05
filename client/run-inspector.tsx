import { flowEvidenceRpc as evidencePreviewRpc, flowProjectsRpc as projectsListRpc, flowRunsGetRpc as runsGetRpc, flowRunsPageRpc as runsPageRpc } from "../shared/flow-snapshots";

import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { Linking, Text } from "react-native";
import { unwrapResult } from "../shared/rpc";
import { type RunDetailData } from "../shared/run-views";
import { runStatus } from "../shared/runs";
import { dateFormatter } from "./format";
import { RunsSection } from "./status";
import { messages } from "./translations";

export interface RunFilters { status: "" | RunDetailData["status"]; cursors: string[] }

export function RunIndex({ project, changeProject, filters, changeFilters, open }: {
  project: string | null;
  changeProject(project: string | null): void;
  filters: RunFilters;
  changeFilters(filters: RunFilters): void;
  open(id: string): void;
}) {
  const { t, locale } = useTranslation(messages);
  const read = useRpc(runsPageRpc);
  const readProjects = useRpc(projectsListRpc);
  const { status, cursors } = filters;
  const [operations, setOperations] = useState(false);
  const cursor = cursors.at(-1);
  const projects = useQuery({
    queryKey: ["zelqio.flow.projects"],
    queryFn: async () => unwrapResult(await readProjects({})),
    retry: false,
  });
  const page = useQuery({
    queryKey: ["zelqio.flow.runs", project, status, cursor ?? null],
    queryFn: async () => unwrapResult(await read({ limit: 25, ...(cursor ? { cursor } : {}), ...(project ? { projectKey: project } : {}), ...(status ? { status } : {}) })),
    enabled: !operations,
    refetchInterval: 15_000,
    retry: false,
  });
  const options = [{ value: "", label: t("flow.all") }, ...(projects.data?.projects ?? []).map(p => ({ value: p.key, label: p.name || p.key }))];
  if (project && !options.some(item => item.value === project)) options.push({ value: project, label: project });
  const dates = dateFormatter(locale, "short");
  if (operations) return <>
    <SettingsSection title=""><SettingsAction label={t("runInspector.operations")} actionLabel={t("flow.back")} onPress={() => setOperations(false)} /></SettingsSection>
    <RunsSection project={project} />
  </>;
  return <SettingsSection title="">
    <SettingsSelect label={t("flow.scope")} value={project ?? ""} options={options} onValueChange={value => changeProject(value || null)} />
    {projects.isError ? <SettingsAction label={t("flow.projectError")} actionLabel={t("resources.retry")} onPress={() => void projects.refetch()} /> : null}
    <SettingsSelect label={t("runInspector.status")} value={status}
      options={[{ value: "" as const, label: t("runInspector.allStatuses") }, ...runStatus.options.map(value => ({ value, label: t(`runs.status.${value}`) }))]}
      onValueChange={value => changeFilters({ status: value, cursors: [] })} />
    <SettingsAction label={t("runInspector.operations")} actionLabel={t("flow.openSection")} onPress={() => setOperations(true)} />
    {page.isPending ? <SettingsRow label={t("runs.loading")} /> : null}
    {page.isError ? <SettingsAction label={t("runs.unavailable")} actionLabel={t("resources.retry")} onPress={() => void page.refetch()} /> : null}
    {page.data?.items.length === 0 && !page.isError ? <SettingsRow label={t("runs.empty")} /> : null}
    {!page.isError ? page.data?.items.map(run => (
      <SettingsAction key={run.id} label={run.title || run.id}
        hint={[t(`runs.status.${run.status}`), run.current?.provider, run.current?.model, dates.format(new Date(run.updatedAt))].filter(Boolean).join(" · ")}
        actionLabel={t("flow.openRun")} onPress={() => open(run.id)} />
    )) : null}
    {cursors.length > 0 ? <SettingsAction label={t("flow.runs")} actionLabel={t("runInspector.previous")} onPress={() => changeFilters({ status, cursors: cursors.slice(0, -1) })} /> : null}
    {page.data?.nextCursor && !page.isError ? <SettingsAction label={t("flow.runs")} actionLabel={t("runInspector.next")} onPress={() => {
      const next = page.data?.nextCursor;
      if (next) changeFilters({ status, cursors: [...cursors, next] });
    }} /> : null}
  </SettingsSection>;
}

function DeliveryEvidence({ run }: { run: RunDetailData }) {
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
  const deliveryLabel = (state: string) => {
    switch (state) {
      case "pending": return t("runs.git.pending");
      case "no_changes": return t("runs.git.no_changes");
      case "local": return t("runs.git.local");
      case "remote_denied": return t("runs.git.remote_denied");
      case "review": return t("runs.git.review");
      case "checks": return t("runs.git.checks");
      case "merged": return t("runs.git.merged");
      case "direct": return t("runs.git.direct");
      case "integrated": return t("runs.git.integrated");
      case "blocked": return t("runs.git.blocked");
      case "unmanaged": return t("runs.git.unmanaged");
      case "manual": return t("runs.git.manual");
      default: return state;
    }
  };
  return <>
    {run.effective ? <>
      <SettingsRow label={t("runInspector.workflow")} hint={t(`options.workflow.${run.effective.workflow}`)} />
      <SettingsRow label={t("runInspector.remote")} hint={t(`options.remote.${run.effective.remoteAuthorization}`)} />
    </> : null}
    {run.git ? <>
      <SettingsRow label={t("runs.git.branch", { branch: run.git.branch })} hint={t("runInspector.base", { ref: run.git.baseRef })} />
      <SettingsRow label={t("runInspector.base", { ref: run.git.baseSha.slice(0, 12) })} />
    </> : null}
    {run.delivery ? <SettingsRow label={t("runInspector.deliveryState")} hint={deliveryLabel(run.delivery.state)} /> : null}
    {run.delivery?.iteration ? <SettingsRow label={t("runInspector.iteration", { count: run.delivery.iteration })} /> : null}
    {checks?.length ? <SettingsRow label={t("runInspector.checks", { checks: checks.map(check => `${check.name}: ${check.status}`).join(" · ") })} /> : null}
    {run.delivery?.approval ? <SettingsRow label={t("runInspector.approvalExpires", { at: dates.format(new Date(run.delivery.approval.expiresAt)) })} /> : null}
    {run.delivery?.sha ? <SettingsRow label={run.delivery.sha} hint={run.delivery.reason ?? undefined} /> : null}
    {query.isPending ? <SettingsRow label={t("state.loading")} /> : null}
    {query.isError ? <SettingsAction label={t("runInspector.evidenceMissing")} actionLabel={t("resources.retry")} onPress={() => void query.refetch()} /> : null}
    {!query.isPending && !query.isError && !projection ? <SettingsRow label={t("runInspector.evidenceMissing")} /> : null}
    {projection ? <>
      {(["local", "ci"] as const).map(kind => (
        <SettingsSection key={kind} title={kind === "ci" ? "CI" : t("runInspector.localChecks")}>
          {projection.evidence[kind].length ? projection.evidence[kind].map(check => (
            <SettingsRow key={check.command} label={check.command} hint={[check.status, ...check.limitations].join(" · ")} />
          )) : <SettingsRow label={t("runInspector.evidenceMissing")} />}
        </SettingsSection>
      ))}
      <SettingsRow label={t("runInspector.preview")} hint={t(`runInspector.health.${projection.preview.health}`)} />
    </> : null}
    {url && /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/[1-9][0-9]*$/.test(url)
      ? <SettingsAction label={url} actionLabel={t("runs.git.open")} onPress={() => void Linking.openURL(url).catch(() => undefined)} /> : null}
  </>;
}

const panes = ["result", "events", "agents", "delivery"] as const;

export function RunInspector({ id, close, navigation, host, theme }: Pick<PluginScreenProps, "navigation" | "host" | "theme"> & { id: string; close(): void }) {
  const { t, locale } = useTranslation(messages);
  const [pane, setPane] = useState<typeof panes[number]>("result");
  const read = useRpc(runsGetRpc);
  const query = useQuery({ queryKey: ["zelqio.flow.run", id], queryFn: async () => unwrapResult(await read({ id })), refetchInterval: 15_000, retry: false });
  const run = query.isError ? undefined : query.data;
  const dates = dateFormatter(locale, "short");
  return (
    <SettingsSection title={t("flow.details")}>
      <SettingsAction label={id} actionLabel={t("flow.back")} onPress={close} />
      {query.isPending ? <SettingsRow label={t("runs.loading")} /> : null}
      {query.isError ? <SettingsAction label={t("runs.unavailable")} actionLabel={t("resources.retry")} onPress={() => void query.refetch()} /> : null}
      {run ? <>
        <SettingsRow label={run.title || run.id} hint={t(`runs.status.${run.status}`)} />
        <SettingsSelect<typeof panes[number]> label={t("runInspector.view")} value={pane} options={panes.map(value => ({ value, label: t(`runInspector.${value}`) }))} onValueChange={setPane} />
        {pane === "result" ? <>
          {run.local?.state === "proposed" || run.local?.state === "postponed" ? <SettingsRow label={t("flow.modelApproval")} /> : null}
          {run.attention || run.outcome?.state === "needs_review"
            ? <SettingsRow label={t("flow.actionNeeded")} hint={run.outcome?.notes.join(" · ")} /> : null}
          <SettingsRow label={t("runInspector.requested")} hint={run.requested?.mode || run.requested?.strategy
            ? [run.requested.mode ? t(`options.mode.${run.requested.mode}`) : "", run.requested.strategy ? t(`options.strategy.${run.requested.strategy}`) : ""].filter(Boolean).join(" · ")
            : t("runInspector.inherited")} />
          <SettingsRow label={t("runInspector.effective")} hint={run.effective
            ? [t(`options.mode.${run.effective.mode}`), t(`options.strategy.${run.effective.strategy}`)].join(" · ")
            : t("flow.unknown")} />
          <Text selectable style={{ color: theme.colors.foreground, padding: 12 }}>{run.result?.text ?? run.error?.text ?? t("runInspector.resultMissing")}</Text>
          {run.result?.truncated || run.error?.truncated ? <SettingsRow label={t("flow.truncated")} /> : null}
        </> : null}
        {pane === "events" ? run.events.length ? [...run.events].reverse().map((event, index) => (
          <SettingsRow key={index} label={dates.format(new Date(event.at))}
            hint={[event.kind, event.provider, event.model, event.note].filter(Boolean).join(" · ")} />
        )) : <SettingsRow label={t("runInspector.eventsMissing")} /> : null}
        {pane === "agents" ? run.current ? navigation?.openAgent ? (
          <SettingsAction label={run.current.provider} hint={run.current.model} actionLabel={t("runInspector.openAgent")}
            onPress={() => navigation.openAgent({ agentId: run.current!.agentId, serverId: host.id })} />
        ) : <SettingsRow label={run.current.provider} hint={run.current.model} /> : <SettingsRow label={t("runInspector.agentMissing")} /> : null}
        {pane === "delivery" ? <DeliveryEvidence run={run} /> : null}
      </> : null}
    </SettingsSection>
  );
}
