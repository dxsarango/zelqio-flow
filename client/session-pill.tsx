import type { PluginComposerPillItemProps, PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import type { PluginIconProps } from "@getpaseo/plugin";
import { useComposers, useTranslation } from "@getpaseo/plugin/client";
import { ComposerPill, Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Pressable, Text, View } from "react-native";
import { zelqioMark } from "./brand";
import { toneColor, useSessionView } from "./orchestration";
import { messages } from "./translations";

const empty: Readonly<Record<string, unknown>> = {};

function useAgentSessionView(agentId: string) {
  const [composer] = useComposers({ agentId });
  return { present: composer !== undefined, view: useSessionView(composer?.agent.metadata ?? empty) };
}

/**
 * A read-only pill above a running agent's composer: what Zelqio observes of that session. It appears only when Zelqio
 * manages the session or was asked to; it writes nothing and offers no switch.
 */
export function SessionPillItem({ agentId, theme, openPopover }: PluginComposerPillItemProps) {
  const { present, view } = useAgentSessionView(agentId);
  const color = toneColor(view.tone, theme.colors);
  const icon = useMemo(() => function ToneIcon({ size }: PluginIconProps) { return <Icon icon={zelqioMark} size={size} color={color} />; }, [color]);
  if (!present || !view.shown) return null;
  // Paseo caps a pill at 160 px, so the label is the compact state alone: Zelqio's own mark already names the source,
  // and the full label stays as the tooltip and accessible name.
  return <ComposerPill icon={icon} label={view.short} title={view.label} onPress={() => openPopover(SessionDetail)} />;
}

/** The popover reads the session itself, so it follows the state while it stays open. It only offers navigation. */
function SessionDetail({ agentId, theme, close, openScreen }: PluginComposerPillPopoverProps) {
  const { t } = useTranslation(messages);
  const { view } = useAgentSessionView(agentId);
  const colors = theme.colors;
  return (
    <View style={{ gap: 8, padding: 12, maxWidth: 360 }}>
      <Text accessibilityRole="header" style={{ color: toneColor(view.tone, colors), fontSize: 14, fontWeight: "600" }}>{view.label}</Text>
      {view.detail.map(line => <Text key={line} style={{ color: colors.foreground, fontSize: 13 }}>{line}</Text>)}
      {view.code ? <Text selectable style={{ color: colors.foregroundMuted, fontSize: 11 }}>{view.code}</Text> : null}
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("session.readOnly")}</Text>
      <Pressable accessibilityRole="button" onPress={() => { close(); openScreen({ screenId: "status" }); }}
        style={{ alignSelf: "flex-start", minHeight: 32, justifyContent: "center", paddingHorizontal: 12, borderWidth: 1, borderColor: colors.border, borderRadius: 6 }}>
        <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>{t("session.open")}</Text>
      </Pressable>
    </View>
  );
}
