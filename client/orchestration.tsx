import type { PluginComposerItemProps } from "@getpaseo/plugin/client";
import { useComposer, useSettings, useTranslation } from "@getpaseo/plugin/client";
import { Action, Toggle } from "@getpaseo/plugin/client/ui";
import { useRef, useState } from "react";
import { Text } from "react-native";
import { draftOrchestration, draftPreference, orchestrationMetadataPatch, type DraftOrchestration } from "../shared/orchestration";
import { zelqioMark } from "./brand";
import { messages } from "./translations";


export function DraftOrchestrationControl({ theme }: PluginComposerItemProps) {
  const composer = useComposer();
  const { t } = useTranslation(messages);
  const preference = useSettings(draftPreference);
  const pending = useRef(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  if (composer.context === "agent") return null;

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
