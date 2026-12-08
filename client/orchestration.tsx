import type { PluginComposer, PluginComposerItemProps } from "@getpaseo/plugin/client";
import { useComposer, useRpc, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Action, Toggle } from "@getpaseo/plugin/client/ui";
import { useQuery } from "@tanstack/react-query";
import { useRef, useState } from "react";
import { Text } from "react-native";
import { draftOrchestration, draftPreference, orchestrationMetadataPatch, type DraftOrchestration } from "../shared/orchestration";
import { unwrapResult } from "../shared/rpc";
import { managedRunId, sessionStateRpc, type SessionAuthority, type SessionState } from "../shared/session-state";
import { zelqioMark } from "./brand";
import { messages } from "./translations";

type Tone = "muted" | "success" | "warning" | "danger";

const toneOf: Record<SessionAuthority, Tone> = {
  authoritative: "success",
  unverified: "warning",
  reconcile: "warning",
  revoked: "danger",
  none: "muted",
};

/**
 * The composer item is a write control only where it configures a new agent. Inside a running agent Zelqio shows a
 * read-only pill above the composer instead (client/session-pill.tsx): enabling or disabling coordination on an
 * existing session has not been verified against the host's contracts and permissions.
 */
export function DraftOrchestrationControl({ theme }: PluginComposerItemProps) {
  const composer = useComposer();
  if (composer.context === "agent") return null;
  return <DraftControl theme={theme} composer={composer} />;
}

export type SessionTone = Tone;

/** What Zelqio observes of a running agent's session, from its own metadata and the read-only session.state RPC. */
export interface SessionView {
  /** False when Zelqio neither manages the session nor was asked to: there is nothing to show. */
  shown: boolean;
  label: string;
  short: string;
  tone: Tone;
  detail: string[];
}

export function useSessionView(metadata: Readonly<Record<string, unknown>>): SessionView {
  const { t } = useTranslation(messages);
  const runId = managedRunId(metadata);
  const intent = draftOrchestration(metadata);
  const read = useRpc(sessionStateRpc);
  const query = useQuery({
    queryKey: ["zelqio.session.state", runId],
    queryFn: async () => unwrapResult(await read({ runId: runId! })),
    enabled: runId !== null,
    staleTime: 15_000,
    refetchInterval: 15_000,
    retry: false,
  });

  const state: SessionState | null = runId === null ? null : query.data ?? null;
  let label = t("session.unmanaged");
  let short = t("session.short.unmanaged");
  let tone: Tone = "muted";
  if (runId !== null && query.isError) {
    label = t("session.unknown"); short = t("session.short.unknown"); tone = "warning";
  } else if (runId !== null && state === null) {
    label = t("session.checking"); short = t("session.short.checking");
  } else if (runId === null && intent === "automatic") {
    label = t("session.linkedUnstamped"); short = t("session.short.unconfirmed"); tone = "warning";
  } else if (state !== null) {
    switch (state.status) {
      case "active": label = t("session.active"); short = t("session.short.active"); tone = toneOf[state.authority]; break;
      case "waiting_quota": label = t("session.waitingQuota"); short = t("session.short.waitingQuota"); tone = "warning"; break;
      case "finished": label = t("session.finished"); short = t("session.short.finished"); break;
      case "linked": label = t("session.linked"); short = t("session.short.unconfirmed"); tone = toneOf[state.authority]; break;
    }
  }
  const detail = [
    state?.provider && state.model ? `${state.provider} · ${state.model}` : state?.model ?? null,
    state?.epoch !== null && state?.epoch !== undefined ? t("session.epoch", { epoch: String(state.epoch) }) : null,
    state?.reason ?? null,
  ].filter((entry): entry is string => !!entry);
  return { shown: runId !== null || intent === "automatic", label, short, tone, detail };
}

export function toneColor(tone: Tone, colors: PluginComposerItemProps["theme"]["colors"]): string {
  return tone === "muted" ? colors.foregroundMuted
    : tone === "success" ? colors.statusSuccess
      : tone === "warning" ? colors.statusWarning : colors.statusDanger;
}

function DraftControl({ theme, composer }: { theme: PluginComposerItemProps["theme"]; composer: PluginComposer }) {
  const { t } = useTranslation(messages);
  const preference = useSettings(draftPreference);
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);

  const mode = draftOrchestration(composer.agent.metadata);
  const colors = theme.colors;
  const automatic = mode === "automatic";
  const remembered = preference.status === "ready" ? preference.values.remembered : null;
  const canRemember = preference.status === "ready" && remembered !== mode;

  const apply = async (next: DraftOrchestration) => {
    if (pending.current || next === mode) return;
    pending.current = true;
    setSaving(true);
    setFailed(false);
    try {
      await composer.setMetadata(orchestrationMetadataPatch(next));
    } catch {
      setFailed(true);
    } finally {
      pending.current = false;
      setSaving(false);
    }
  };

  const remember = async () => {
    if (preference.status !== "ready") return;
    await preference.save({ remembered: mode }, preference.revision);
  };

  return (
    <>
      <Toggle
        title={t("orchestration.control", { mode: t(`orchestration.${mode}`) })}
        icon={zelqioMark}
        value={automatic}
        disabled={saving}
        onValueChange={({ value }) => void apply(value ? "automatic" : "disabled")}
      />
      {failed ? (
        <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: 12, marginTop: 3 }}>
          {t("orchestration.saveFailed")}
        </Text>
      ) : null}
      {!automatic && remembered === "automatic" ? (
        <Text style={{ color: colors.foregroundMuted, fontSize: 12, marginTop: 3 }}>
          {t("orchestration.rememberedAutomatic")}
        </Text>
      ) : null}
      {canRemember ? (
        <Action
          title={t("orchestration.remember")}
          icon="Bookmark"
          disabled={saving || preference.saving}
          onPress={remember}
        />
      ) : null}
      {preference.saveError ? (
        <Text accessibilityRole="alert" style={{ color: colors.statusDanger, fontSize: 12 }}>
          {t("orchestration.rememberFailed")}
        </Text>
      ) : null}
    </>
  );
}
