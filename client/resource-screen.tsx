import { flowAvailabilityRpc, flowRunsPageRpc as runsPageRpc } from "../shared/flow-snapshots";

import { useRpc, useTranslation } from "@getpaseo/plugin/client";
import { SettingsAction, SettingsRow, SettingsSection, SettingsSelect } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { unwrapResult } from "../shared/rpc";
import { modelFundingOf } from "../shared/settings";
import { dateFormatter } from "./format";
import { useCatalog, useZelqioSettings } from "./settings-common";
import { UsageSection } from "./status";
import { messages } from "./translations";

const views = ["providers", "capacity", "utilization"] as const;

export interface ResourceSelection { view: typeof views[number]; selected?: string; showInactive: boolean }

function ProviderCatalog({ selection, changeSelection, openSettings }: { selection: ResourceSelection; changeSelection(value: ResourceSelection): void; openSettings(): void }) {
  const { t, locale } = useTranslation(messages);
  const { catalog, loading, failed, retry } = useCatalog();
  const settings = useZelqioSettings();
  const read = useRpc(flowAvailabilityRpc);
  const { selected, showInactive } = selection;
  const select = (value?: string) => changeSelection({ ...selection, selected: value });
  const provider = catalog?.providers.find(item => item.id === selected);
  const configured = settings.status === "ready" ? settings.values.providers : undefined;
  const availability = useQuery({
    queryKey: ["zelqio.flow.localAvailability", selected],
    queryFn: async () => unwrapResult(await read({ provider: selected ?? "" })),
    enabled: !!provider,
    refetchInterval: 30_000,
    retry: false,
  });
  const date = dateFormatter(locale, "short");
  if (provider) {
    const config = configured?.[provider.id];
    return <SettingsSection title={provider.label}>
      <SettingsAction label={provider.id} actionLabel={t("resourceView.back")} onPress={() => select(undefined)} />
      <SettingsRow label={t(provider.enabled ? `providers.status.${provider.status}` : "resources.disabled")}
        hint={config ? t("resourceView.configuredUse", { value: t(`options.use.${config.use}`) }) : t(configured ? "resourceView.unconfigured" : "flow.unknown")} />
      {availability.isError ? <SettingsAction label={t("resourceView.probesUnavailable")} actionLabel={t("resources.retry")} onPress={() => void availability.refetch()} /> : null}
      {provider.models.length === 0 ? <SettingsRow label={t("resourceView.noModels")} /> : null}
      {provider.models.map(model => {
        const funding = config ? modelFundingOf(config, model.id) : null;
        const eligible = config && config.use !== "off" && (config.models ? config.models.includes(model.id) : model.isDefault);
        const probe = availability.isError ? undefined : availability.data?.models.find(row => row.provider === provider.id && row.model === model.id);
        const availabilityLabel = probe ? t(`resourceView.probe.${probe.detail}`) : t(availability.isPending ? "state.loading" : "flow.unknown");
        const hint = [
          funding ? t("resourceView.declared", { value: t(`options.funding.${funding}`) }) : "",
          t(eligible ? "resourceView.allowed" : config ? "resourceView.notAllowed" : configured ? "resourceView.unconfigured" : "flow.unknown"),
          t(model.selectable ? "resourceView.selectable" : "resourceView.notSelectable"),
          funding === "local" ? [availabilityLabel, probe && date.format(new Date(probe.checkedAt))].filter(Boolean).join(" · ") : "",
          model.thinkingOptions.map(option => option.label).join(", "),
        ].filter(Boolean).join(" · ");
        return <SettingsRow key={model.id} label={model.id} hint={hint} />;
      })}
      <SettingsAction label={t("flow.settings")} actionLabel={t("flow.openSection")} onPress={openSettings} />
    </SettingsSection>;
  }
  const providers = catalog?.providers ?? [];
  const isAvailable = (item: typeof providers[number]) => item.status === "ready" && item.enabled && configured?.[item.id]?.use !== "off";
  const available = providers.filter(isAvailable);
  const inactive = providers.filter(item => !isAvailable(item));
  const row = (item: typeof providers[number]) => (
    <SettingsAction key={item.id} label={item.label} actionLabel={t("resourceView.inspect")}
      hint={[t(item.enabled ? `providers.status.${item.status}` : "resources.disabled"),
        configured?.[item.id] ? t("resourceView.configuredUse", { value: t(`options.use.${configured[item.id].use}`) })
          : t(configured ? "resourceView.unconfigured" : "flow.unknown")].join(" · ")} onPress={() => select(item.id)} />
  );
  return <SettingsSection title={t("providers.title")}>
    {loading ? <SettingsRow label={t("providers.loading")} /> : null}
    {failed ? <SettingsAction label={t("providers.unavailable")} actionLabel={t("resources.retry")} onPress={retry} /> : null}
    {!failed && catalog ? <>
      {available.length === 0 ? <SettingsRow label={t("resources.noReadyProviders")} /> : null}
      {available.map(row)}
      {inactive.length ? <SettingsAction label={t("resourceView.inactive", { count: inactive.length })}
        actionLabel={t(showInactive ? "resourceView.hideInactive" : "resourceView.showInactive")} onPress={() => changeSelection({ ...selection, showInactive: !showInactive })} /> : null}
      {showInactive ? inactive.map(row) : null}
    </> : null}
  </SettingsSection>;
}

function Utilization({ project }: { project: string | null }) {
  const { t } = useTranslation(messages);
  const read = useRpc(runsPageRpc);
  const query = useQuery({
    queryKey: ["zelqio.flow.utilization", project],
    queryFn: async () => unwrapResult(await read({ limit: 100, ...(project ? { projectKey: project } : {}) })),
    refetchInterval: 15_000,
    retry: false,
  });
  const counts = new Map<string | null, number>();
  for (const run of query.data?.items ?? []) {
    const id = run.current?.provider ?? null;
    counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return <SettingsSection title={t("resourceView.utilization")}>
    {query.isPending ? <SettingsRow label={t("state.loading")} /> : null}
    {query.isError ? <SettingsAction label={t("runs.unavailable")} actionLabel={t("resources.retry")} onPress={() => void query.refetch()} /> : null}
    {query.data && !query.isError ? <>
      <SettingsRow label={t("resourceView.samples", { count: query.data.items.length, total: query.data.total })} />
      {[...counts].map(([id, count]) => <SettingsRow key={JSON.stringify(id)} label={id ?? t("flow.unknown")} hint={t("resourceView.recordedRuns", { count })} />)}
      <SettingsRow label={t("resourceView.noSavings")} />
    </> : null}
  </SettingsSection>;
}

export function ResourceScreen({ project, selection, changeSelection, openSettings }: { project: string | null; selection: ResourceSelection; changeSelection(value: ResourceSelection): void; openSettings(): void }) {
  const { t } = useTranslation(messages);
  const { view } = selection;
  return <>
    <SettingsSection title=""><SettingsSelect<typeof views[number]> label={t("resourceView.view")} value={view}
      options={views.map(value => ({ value, label: t(`resourceView.${value}`) }))} onValueChange={value => changeSelection({ ...selection, view: value })} /></SettingsSection>
    {view === "providers" ? <ProviderCatalog selection={selection} changeSelection={changeSelection} openSettings={openSettings} /> : null}
    {view === "capacity" ? <UsageSection /> : null}
    {view === "utilization" ? <Utilization project={project} /> : null}
  </>;
}
