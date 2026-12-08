import type { PluginComposerPillItemProps, PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import type { PluginIconProps } from "@getpaseo/plugin";
import { useComposers, useTranslation } from "@getpaseo/plugin/client";
import { Action, ComposerPill, Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";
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
  return <ComposerPill icon={icon} label={`Zelqio · ${view.short}`} title={view.label} onPress={() => openPopover(SessionDetail)} />;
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
      <Text style={{ color: colors.foregroundMuted, fontSize: 12 }}>{t("session.readOnly")}</Text>
      <Action title={t("session.open")} icon="Workflow" onPress={() => { close(); openScreen({ screenId: "status" }); }} />
    </View>
  );
}
