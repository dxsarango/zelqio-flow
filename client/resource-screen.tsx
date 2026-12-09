import { flowAvailabilityRpc, flowProjectsRpc, flowRunsPageRpc as runsPageRpc } from "../shared/flow-snapshots";

import { useRpc, useTranslation, type PluginScreenProps } from "@getpaseo/plugin/client";
import { SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useInfiniteQuery, useQuery } from "@tanstack/react-query";
import { useEffect, useState, type ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { unwrapResult } from "../shared/rpc";
import type { RunStatus } from "../shared/runs";
import { modelFundingOf, type Funding, type ProviderSetting } from "../shared/settings";
import { displayedUsageStatus, usageListRpc, type UsageStatus } from "../shared/usage";
import { dateFormatter } from "./format";
import { useCatalog, useZelqioSettings } from "./settings-common";
import { messages } from "./translations";
import {
  maxUtilizationPages, mergeRuns, needsMoreRuns, periodStart, summarizeUtilization, topShares, unavailableMetrics, utilizationPeriods,
  type Share, type UtilizationPeriod,
} from "./utilization";

type Colors = PluginScreenProps["theme"]["colors"];
const views = ["providers", "capacity", "utilization"] as const;

export interface ResourceSelection { view: typeof views[number]; selected?: string; showInactive: boolean; period?: UtilizationPeriod }

interface Props {
  project: string | null;
  setProject(project: string | null): void;
  selection: ResourceSelection;
  changeSelection(value: ResourceSelection): void;
  openSettings(): void;
  colors: Colors;
  compact: boolean;
}

function Tag({ text, color, colors }: { text: string; color?: string; colors: Colors }) {
  return <View style={{ borderWidth: 1, borderColor: color ?? colors.border, borderRadius: 4, paddingHorizontal: 6, paddingVertical: 1 }}>
    <Text style={{ color: colors.foreground, fontSize: 11 }}>{text}</Text>
  </View>;
}

function Dot({ color }: { color: string }) {
  return <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
}

function Button({ label, onPress, colors, disabled }: { label: string; onPress(): void; colors: Colors; disabled?: boolean }) {
  return <Pressable accessibilityRole="button" accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress}
    style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 6, paddingHorizontal: 10, paddingVertical: 5, opacity: disabled ? 0.5 : 1, alignSelf: "flex-start" }}>
    <Text style={{ color: colors.foreground, fontSize: 12 }}>{label}</Text>
  </Pressable>;
}

function Panel({ title, children, colors, aside }: { title?: string; children: ReactNode; colors: Colors; aside?: ReactNode }) {
  return <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1, marginBottom: 12, overflow: "hidden" }}>
    {title ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border }}>
      <Text accessibilityRole="header" numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>{title}</Text>
      {aside}
    </View> : null}
    {children}
  </View>;
}

function Line({ children, colors, muted }: { children: ReactNode; colors: Colors; muted?: boolean }) {
  return <Text style={{ color: muted ? colors.foregroundMuted : colors.foreground, fontSize: 12, paddingHorizontal: 12, paddingVertical: 6 }}>{children}</Text>;
}

function Tabs<T extends string>({ items, value, label, onChange, colors }: { items: readonly T[]; value: T; label(item: T): string; onChange(item: T): void; colors: Colors }) {
  return <ScrollView horizontal showsHorizontalScrollIndicator={false} accessibilityRole="tablist" style={{ flexGrow: 0 }}>
    {items.map(item => {
      const active = item === value;
      return <Pressable key={item} accessibilityRole="tab" accessibilityState={{ selected: active }} onPress={() => onChange(item)}
        style={{ paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 2, borderColor: active ? colors.accent : "transparent" }}>
        <Text style={{ color: active ? colors.foreground : colors.foregroundMuted, fontSize: 13, fontWeight: active ? "600" : "400" }}>{label(item)}</Text>
      </Pressable>;
    })}
  </ScrollView>;
}

// ----- Providers -----

type Catalog = NonNullable<ReturnType<typeof useCatalog>["catalog"]>;
type CatalogProvider = Catalog["providers"][number];
const groups = ["primary", "auxiliary", "unconfigured", "inactive"] as const;
type Group = typeof groups[number];

/** The routing function: how the owner's saved settings use a provider that Paseo reports ready. */
function groupOf(item: CatalogProvider, config: ProviderSetting | undefined): Group {
  if (item.status !== "ready" || !item.enabled || config?.use === "off") return "inactive";
  return config ? (config.use === "primary" ? "primary" : "auxiliary") : "unconfigured";
}

function ProviderInspector({ provider, config, configured, colors, openSettings, close }: {
  provider: CatalogProvider; config: ProviderSetting | undefined; configured: boolean; colors: Colors; openSettings(): void; close?(): void;
}) {
  const { t, locale } = useTranslation(messages);
  const read = useRpc(flowAvailabilityRpc);
  const availability = useQuery({
    queryKey: ["zelqio.flow.localAvailability", provider.id],
    queryFn: async () => unwrapResult(await read({ provider: provider.id })),
    refetchInterval: 30_000,
    retry: false,
  });
  const date = dateFormatter(locale, "short");
  const row = (label: string, value: string) => <View style={{ flexDirection: "row", gap: 8, paddingHorizontal: 12, paddingVertical: 4 }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: 12, width: 110 }}>{label}</Text>
    <Text selectable style={{ color: colors.foreground, fontSize: 12, flex: 1 }}>{value}</Text>
  </View>;
  const unconfigured = t(configured ? "resourceView.unconfigured" : "flow.unknown");
  const authorized = config && config.use !== "off"
    ? (config.models?.length ? t("resourceView.modelsAuthorized", { count: config.models.length }) : t("resourceView.defaultOnly"))
    : config ? t("options.use.off") : unconfigured;
  return <Panel title={provider.label} colors={colors} aside={close ? <Button label={t("resourceView.back")} onPress={close} colors={colors} /> : null}>
    <View style={{ paddingVertical: 4 }}>
      {row(t("resourceView.field.id"), provider.id)}
      {row(t("resourceView.field.availability"), t(provider.enabled ? `providers.status.${provider.status}` : "resources.disabled"))}
      {row(t("resourceView.field.authorization"), authorized)}
      {row(t("resourceView.field.role"), config ? t(`options.use.${config.use}`) : unconfigured)}
      {row(t("resourceView.field.funding"), config ? `${t(`options.funding.${config.funding}`)} · ${t("resourceView.declaredOnly")}` : unconfigured)}
    </View>
    <Text style={{ color: colors.foregroundMuted, fontSize: 11, fontWeight: "600", paddingHorizontal: 12, paddingTop: 6, paddingBottom: 4 }}>
      {t("resourceView.models", { count: provider.models.length })}
    </Text>
    {availability.isError ? <Line colors={colors} muted>{t("resourceView.probesUnavailable")}</Line> : null}
    {provider.models.length === 0 ? <Line colors={colors} muted>{t("resourceView.noModels")}</Line> : null}
    {provider.models.map(model => {
      const funding = config ? modelFundingOf(config, model.id) : null;
      const eligible = !!config && config.use !== "off" && (config.models ? config.models.includes(model.id) : model.isDefault);
      const probe = availability.isError ? undefined : availability.data?.models.find(item => item.provider === provider.id && item.model === model.id);
      const local = funding === "local"
        ? [probe ? t(`resourceView.probe.${probe.detail}`) : t(availability.isPending ? "state.loading" : "flow.unknown"), probe && date.format(new Date(probe.checkedAt))].filter(Boolean).join(" · ")
        : "";
      return <View key={model.id} style={{ paddingHorizontal: 12, paddingVertical: 5, borderTopWidth: 1, borderColor: colors.border }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
          <Dot color={eligible ? colors.statusSuccess : colors.foregroundMuted} />
          <Text selectable numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, flex: 1 }}>{model.id}</Text>
          {funding ? <Tag text={t(`options.funding.${funding}`)} colors={colors} /> : null}
        </View>
        <Text style={{ color: colors.foregroundMuted, fontSize: 11, marginLeft: 14 }}>{[
          t(eligible ? "resourceView.allowed" : config ? "resourceView.notAllowed" : configured ? "resourceView.unconfigured" : "flow.unknown"),
          t(model.selectable ? "resourceView.selectable" : "resourceView.notSelectable"),
          local,
        ].filter(Boolean).join(" · ")}</Text>
      </View>;
    })}
    <View style={{ padding: 12, borderTopWidth: 1, borderColor: colors.border }}>
      <Button label={t("resourceView.configure")} onPress={openSettings} colors={colors} />
    </View>
  </Panel>;
}

function ProvidersView({ selection, changeSelection, openSettings, colors, compact }: Props) {
  const { t } = useTranslation(messages);
  const { catalog, loading, failed, retry } = useCatalog();
  const settings = useZelqioSettings();
  const configured = settings.status === "ready" ? settings.values.providers : undefined;
  const providers = catalog?.providers ?? [];
  const selected = providers.find(item => item.id === selection.selected);
  const select = (id?: string) => changeSelection({ ...selection, selected: id });
  const inspector = selected
    ? <ProviderInspector key={selected.id} provider={selected} config={configured?.[selected.id]} configured={!!configured} colors={colors}
      openSettings={openSettings} close={compact ? () => select(undefined) : undefined} />
    : null;
  if (compact && inspector) return inspector;
  const tone = (group: Group) => group === "inactive" ? colors.foregroundMuted : group === "unconfigured" ? colors.statusWarning : colors.statusSuccess;
  const usable = providers.some(item => groupOf(item, configured?.[item.id]) !== "inactive");
  const list = <View style={compact ? undefined : { flex: 1, minWidth: 0 }}>
    {loading ? <Panel colors={colors}><Line colors={colors}>{t("providers.loading")}</Line></Panel> : null}
    {failed ? <Panel colors={colors}><Line colors={colors}>{t("providers.unavailable")}</Line>
      <View style={{ padding: 12 }}><Button label={t("resources.retry")} onPress={retry} colors={colors} /></View></Panel> : null}
    {!failed && catalog && !usable ? <Panel colors={colors}><Line colors={colors}>{t("resources.noReadyProviders")}</Line></Panel> : null}
    {!failed && catalog ? groups.map(group => {
      const items = providers.filter(item => groupOf(item, configured?.[item.id]) === group);
      if (!items.length) return null;
      const hidden = group === "inactive" && !selection.showInactive;
      return <Panel key={group} colors={colors} title={t(`resourceView.group.${group}`, { count: items.length })}
        aside={group === "inactive" ? <Button label={t(hidden ? "resourceView.showInactive" : "resourceView.hideInactive")} colors={colors}
          onPress={() => changeSelection({ ...selection, showInactive: !selection.showInactive })} /> : null}>
        {hidden ? null : items.map((item, index) => {
          const config = configured?.[item.id];
          const active = item.id === selection.selected;
          const authorized = config && config.use !== "off"
            ? (config.models?.length ? t("resourceView.modelsAuthorized", { count: config.models.length }) : t("resourceView.defaultOnly")) : null;
          const state = t(item.enabled ? `providers.status.${item.status}` : "resources.disabled");
          return <Pressable key={item.id} accessibilityRole="button" accessibilityState={{ selected: active }}
            accessibilityLabel={[item.label, state, authorized, config && t(`options.funding.${config.funding}`)].filter(Boolean).join(", ")}
            accessibilityHint={t("resourceView.inspect")} onPress={() => select(item.id)}
            style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderTopWidth: index ? 1 : 0, borderColor: colors.border, backgroundColor: active ? colors.surface2 : undefined }}>
            <Dot color={tone(group)} />
            <View style={{ flex: 1, minWidth: 0 }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13 }}>{item.label}</Text>
              <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>{[state, authorized].filter(Boolean).join(" · ")}</Text>
            </View>
            {config ? <Tag text={t(`options.funding.${config.funding}`)} colors={colors} /> : null}
          </Pressable>;
        })}
      </Panel>;
    }) : null}
  </View>;
  if (compact) return list;
  return <View style={{ flexDirection: "row", gap: 12, alignItems: "flex-start" }}>
    {list}
    <View style={{ width: 380 }}>
      {inspector ?? <Panel colors={colors}><Line colors={colors} muted>{t("resourceView.selectProvider")}</Line></Panel>}
    </View>
  </View>;
}

// ----- Capacity -----

function CapacityView({ colors }: { colors: Colors }) {
  const { t, locale } = useTranslation(messages);
  const [now, setNow] = useState(Date.now);
  const read = useRpc(usageListRpc);
  const usage = useQuery({
    queryKey: ["zelqio.usage"],
    queryFn: async () => unwrapResult(await read({})),
    staleTime: 30_000,
    refetchInterval: 30_000,
    retry: false,
  });
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);
  const reports = usage.data?.reports ?? [];
  const unavailable = usage.isError || usage.data?.status === "unavailable";
  const dates = dateFormatter(locale, "short");
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
  const tone = (status: UsageStatus) => status === "fresh" ? colors.statusSuccess : status === "exhausted" ? colors.statusDanger
    : status === "stale" || status === "reset" ? colors.statusWarning : colors.foregroundMuted;
  return <View style={{ maxWidth: 760 }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginBottom: 8 }}>{t("resourceView.capacityNote")}</Text>
    {usage.isPending ? <Panel colors={colors}><Line colors={colors}>{t("resources.loadingUsage")}</Line></Panel> : null}
    {unavailable ? <Panel colors={colors}><Line colors={colors}>{t("resources.usageUnavailable")}</Line></Panel> : null}
    {usage.data?.status === "available" && !reports.length ? <Panel colors={colors}><Line colors={colors}>{t("resources.noReports")}</Line></Panel> : null}
    {reports.map((report, index) => {
      const observed = report.fetchedAt
        ? t(report.fetchedAtExact === false ? "resourceView.observedAfter" : "resources.observed", { at: dates.format(new Date(report.fetchedAt)) })
        : t("resourceView.ageUnknown");
      return <Panel key={JSON.stringify([report.sourceId, index])} colors={colors} title={report.sourceId}
        aside={<Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{observed}</Text>}>
        {!report.windows.length ? <Line colors={colors} muted>{t(report.status === "error" ? "resources.sourceError" : "resources.status.unknown")}</Line> : null}
        {report.windows.map((window, windowIndex) => {
          const status = displayedUsageStatus(window, report.fetchedAt, !unavailable, now);
          const label = window.durationSeconds === 18_000 ? t("resources.fiveHours") : window.durationSeconds === 604_800 ? t("resources.weekly") : window.id;
          const remaining = status === "reset" ? null : window.remainingPct;
          const used = status === "reset" ? null : window.usedPct ?? null;
          const value = [
            remaining !== null ? t("resources.remaining", { value: percent.format(remaining / 100) }) : null,
            used !== null ? t("resourceView.used", { value: percent.format(used / 100) }) : null,
            (remaining !== null || used !== null) && status === "unknown" ? t("resourceView.ageUnverified") : null,
            window.resetsAt ? t("resources.resetAt", { at: dates.format(new Date(window.resetsAt)) }) : null,
          ].filter(Boolean).join(" · ");
          const current = status === "fresh" || status === "exhausted";
          return <View key={JSON.stringify([window.id, windowIndex])} accessible accessibilityLabel={[label, t(`resources.status.${status}`), value].filter(Boolean).join(", ")}
            style={{ paddingHorizontal: 12, paddingVertical: 6, borderTopWidth: windowIndex ? 1 : 0, borderColor: colors.border }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, flex: 1 }}>{label}</Text>
              <Dot color={tone(status)} />
              <Text style={{ color: colors.foreground, fontSize: 11 }}>{t(`resources.status.${status}`)}</Text>
            </View>
            {remaining !== null ? <View style={{ height: 6, borderRadius: 3, backgroundColor: colors.surface2, marginVertical: 4, overflow: "hidden" }}>
              <View style={{ width: `${remaining}%`, height: 6, borderRadius: 3, backgroundColor: current ? colors.accent : colors.foregroundMuted }} />
            </View> : null}
            {value ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{value}</Text> : null}
          </View>;
        })}
      </Panel>;
    })}
    {!usage.isPending ? <Button label={t("resources.refresh")} onPress={() => void usage.refetch()} disabled={usage.isFetching} colors={colors} /> : null}
  </View>;
}

// ----- Utilization -----

type Quality = "observed" | "estimated" | "unavailable";

function QualityTag({ quality, colors }: { quality: Quality; colors: Colors }) {
  const { t } = useTranslation(messages);
  return <Tag text={t(`resourceView.quality.${quality}`)} colors={colors}
    color={quality === "observed" ? colors.statusSuccess : quality === "estimated" ? colors.statusWarning : colors.border} />;
}

function Tile({ label, value, hint, colors }: { label: string; value: number; hint?: string; colors: Colors }) {
  return <View accessible accessibilityLabel={[label, String(value), hint].filter(Boolean).join(", ")}
    style={{ minWidth: 140, flexGrow: 1, flexBasis: 140, padding: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1 }}>
    <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{label}</Text>
    <Text style={{ color: colors.foreground, fontSize: 20, fontWeight: "600" }}>{value}</Text>
    {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{hint}</Text> : null}
  </View>;
}

function Bars({ title, shares, total, label, quality, note, colors }: {
  title: string; shares: Share[]; total: number; label(key: string | null): string; quality: Quality; note?: string; colors: Colors;
}) {
  const { t, locale } = useTranslation(messages);
  const percent = new Intl.NumberFormat(locale, { style: "percent", maximumFractionDigits: 0 });
  return <Panel title={title} colors={colors} aside={<QualityTag quality={quality} colors={colors} />}>
    <View style={{ paddingVertical: 6 }}>
      {total === 0 ? <Line colors={colors} muted>{t("resourceView.noData")}</Line> : topShares(shares, 6).map(share => {
        const name = share.key === "__other__" ? t("resourceView.other") : label(share.key);
        const ratio = share.count / total;
        return <View key={String(share.key)} accessible accessibilityLabel={t("resourceView.barLabel", { name, count: share.count, total, percent: percent.format(ratio) })}
          style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 3 }}>
          <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 12, width: "34%" }}>{name}</Text>
          <View style={{ flex: 1, height: 8, borderRadius: 4, backgroundColor: colors.surface2, overflow: "hidden" }}>
            <View style={{ width: `${Math.max(ratio * 100, 2)}%`, height: 8, borderRadius: 4, backgroundColor: colors.accent }} />
          </View>
          <Text style={{ color: colors.foreground, fontSize: 11, minWidth: 64, textAlign: "right" }}>{`${share.count} · ${percent.format(ratio)}`}</Text>
        </View>;
      })}
    </View>
    <Text style={{ color: colors.foregroundMuted, fontSize: 11, paddingHorizontal: 12, paddingBottom: 8 }}>
      {[t("resourceView.denominator", { count: total }), note].filter(Boolean).join(" · ")}
    </Text>
  </Panel>;
}

function UtilizationView({ project, setProject, selection, changeSelection, colors }: Props) {
  const { t, locale } = useTranslation(messages);
  const period = selection.period ?? "week";
  const settings = useZelqioSettings();
  const readRuns = useRpc(runsPageRpc);
  const readProjects = useRpc(flowProjectsRpc);
  const projects = useQuery({ queryKey: ["zelqio.flow.projects"], queryFn: async () => unwrapResult(await readProjects({})), retry: false });
  const runs = useInfiniteQuery({
    queryKey: ["zelqio.flow.utilization", project],
    queryFn: async ({ pageParam }) => unwrapResult(await readRuns({ limit: 100, ...(pageParam ? { cursor: pageParam } : {}), ...(project ? { projectKey: project } : {}) })),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: last => last.nextCursor ?? undefined,
    staleTime: 30_000,
    retry: false,
  });
  const loaded = runs.data?.pages.flatMap(page => page.items) ?? [];
  const total = runs.data?.pages[0]?.total ?? 0;
  const pages = runs.data?.pages.length ?? 0;
  const pagedAt = runs.data?.pages[0]?.generatedAt ?? 0;
  const more = needsMoreRuns(loaded, !!runs.hasNextPage, pages, period, pagedAt);
  const { fetchNextPage, isFetchingNextPage, isError } = runs;
  useEffect(() => {
    if (more && !isFetchingNextPage && !isError) void fetchNextPage();
  }, [more, isFetchingNextPage, isError, fetchNextPage]);
  // The newest page, read again once paging ends, holds the runs that moved above the cursor while older pages loaded.
  const settled = !!runs.data && !more && !isFetchingNextPage;
  const head = useQuery({
    queryKey: ["zelqio.flow.utilization.head", project, runs.dataUpdatedAt],
    queryFn: async () => unwrapResult(await readRuns({ limit: 100, ...(project ? { projectKey: project } : {}) })),
    enabled: settled && pages > 1,
    retry: false,
  });
  const now = head.data?.generatedAt ?? runs.data?.pages[0]?.generatedAt ?? 0;
  const merged = mergeRuns(loaded, head.data?.items ?? []);
  const configured = settings.status === "ready" ? settings.values.providers : undefined;
  const summary = summarizeUtilization(merged, period, now, (provider, model) => {
    const config = configured?.[provider];
    return config ? modelFundingOf(config, model) : null;
  });
  const last = loaded[loaded.length - 1];
  const truncated = !!runs.hasNextPage && pages >= maxUtilizationPages && last !== undefined && last.updatedAt >= periodStart(period, pagedAt);
  const known = projects.data?.projects ?? [];
  const choices = [{ value: "", label: t("flow.all") }, ...known.map(item => ({ value: item.key, label: item.name || item.key }))];
  if (project && !known.some(item => item.key === project)) choices.push({ value: project, label: project });
  const unknown = t("resourceView.notRecorded");
  const dates = dateFormatter(locale, "short");
  return <>
    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, marginBottom: 8 }}>
      <Tabs items={utilizationPeriods} value={period} label={item => t(`resourceView.period.${item}`)} colors={colors}
        onChange={item => changeSelection({ ...selection, period: item })} />
      <View style={{ flexGrow: 1, minWidth: 220 }}>
        <SettingsSelect label={t("flow.scope")} options={choices} value={project ?? ""} onValueChange={key => setProject(key || null)} />
      </View>
    </View>
    {runs.isPending ? <Panel colors={colors}><Line colors={colors}>{t("state.loading")}</Line></Panel> : null}
    {runs.isError ? <Panel colors={colors}><Line colors={colors}>{t("runs.unavailable")}</Line>
      <View style={{ padding: 12 }}><Button label={t("resources.retry")} onPress={() => void runs.refetch()} colors={colors} /></View></Panel> : null}
    {runs.data ? <>
      <Text accessibilityLiveRegion="polite" style={{ color: colors.foregroundMuted, fontSize: 12, marginBottom: 8 }}>{[
        t("resourceView.coverage", { count: summary.runs, loaded: merged.length, total: Math.max(head.data?.total ?? total, merged.length) }),
        more || isFetchingNextPage ? t("resourceView.reading") : null,
        truncated ? t("resourceView.truncated", { count: loaded.length }) : null,
        t("resourceView.observedAt", { at: dates.format(new Date(now)) }),
      ].filter(Boolean).join(" · ")}</Text>
      {head.isError ? <Panel colors={colors}><Line colors={colors}>{t("resourceView.headUnavailable")}</Line>
        <View style={{ padding: 12 }}><Button label={t("resources.retry")} onPress={() => void head.refetch()} disabled={head.isFetching} colors={colors} /></View></Panel> : null}
      {summary.runs === 0 && !more ? <Panel colors={colors}><Line colors={colors}>{t("resourceView.noRuns")}</Line></Panel> : <>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 8, marginBottom: 12 }}>
          <Tile label={t("resourceView.tile.runs")} value={summary.runs} colors={colors}
            hint={t("resourceView.tile.runsHint", { coordinations: summary.coordinations, delegated: summary.delegated })} />
          <Tile label={t("resourceView.tile.attempts")} value={summary.attempts} colors={colors} hint={t("resourceView.tile.retried", { count: summary.retried })} />
          <Tile label={t("resourceView.tile.reassignments")} value={summary.reassignments} colors={colors} hint={t("resourceView.tile.reassignedRuns", { count: summary.reassignedRuns })} />
          <Tile label={t("resourceView.tile.recoveries")} value={summary.recoveries} colors={colors} hint={t("resourceView.tile.exhaustions", { count: summary.exhaustions })} />
        </View>
        <Bars title={t("resourceView.byProvider")} shares={summary.provider} total={summary.assigned} label={key => key ?? unknown} quality="observed" colors={colors}
          note={t("resourceView.currentNote")} />
        <Bars title={t("resourceView.byModel")} shares={summary.model} total={summary.assigned} label={key => key ?? unknown} quality="observed" colors={colors} />
        <Bars title={t("resourceView.byFunding")} shares={summary.funding} total={summary.assigned} quality="estimated" colors={colors}
          label={key => key ? t(`options.funding.${key as Funding}`) : t("resourceView.fundingUnknown")} note={t("resourceView.fundingNote")} />
        <Bars title={t("resourceView.byRole")} shares={summary.role} total={summary.runs} label={key => key ?? unknown} quality="observed" colors={colors} />
        <Bars title={t("resourceView.byStatus")} shares={summary.status} total={summary.runs} label={key => key ? t(`runs.status.${key as RunStatus}`) : unknown} quality="observed" colors={colors} />
      </>}
      <Panel title={t("resourceView.unavailableTitle")} colors={colors} aside={<QualityTag quality="unavailable" colors={colors} />}>
        {unavailableMetrics.map((metric, index) => <View key={metric} style={{ paddingHorizontal: 12, paddingVertical: 6, borderTopWidth: index ? 1 : 0, borderColor: colors.border }}>
          <Text style={{ color: colors.foreground, fontSize: 12 }}>{t(`resourceView.metric.${metric}.label`)}</Text>
          <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{t(`resourceView.metric.${metric}.reason`)}</Text>
        </View>)}
      </Panel>
    </> : null}
  </>;
}

export function ResourceScreen(props: Props) {
  const { t } = useTranslation(messages);
  const { selection, changeSelection, colors } = props;
  return <>
    <View accessibilityLabel={t("resourceView.view")} style={{ borderBottomWidth: 1, borderColor: colors.border, marginBottom: 12 }}>
      <Tabs items={views} value={selection.view} label={item => t(`resourceView.${item}`)} colors={colors}
        onChange={item => changeSelection({ ...selection, view: item })} />
    </View>
    {selection.view === "providers" ? <ProvidersView {...props} /> : null}
    {selection.view === "capacity" ? <CapacityView colors={colors} /> : null}
    {selection.view === "utilization" ? <UtilizationView {...props} /> : null}
  </>;
}
