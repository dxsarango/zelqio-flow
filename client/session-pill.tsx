import type { PluginComposerPillItemProps, PluginComposerPillPopoverProps } from "@getpaseo/plugin/client";
import type { PluginIconProps } from "@getpaseo/plugin";
import { useComposers, useTranslation } from "@getpaseo/plugin/client";
import { Action, ComposerPill, Icon } from "@getpaseo/plugin/client/ui";
import { useMemo } from "react";
import { Text, View } from "react-native";
import { zelqioMark } from "./brand";
import { toneColor, useSessionView, type SessionView } from "./orchestration";
import { messages } from "./translations";

const empty: Readonly<Record<string, unknown>> = {};

/**
 * A read-only pill above a running agent's composer: what Zelqio observes of that session. It appears only when Zelqio
 * manages the session or was asked to; it writes nothing and offers no switch.
 */
export function SessionPillItem({ agentId, theme, openPopover }: PluginComposerPillItemProps) {
  const [composer] = useComposers({ agentId });
  const view = useSessionView(composer?.agent.metadata ?? empty);
  const color = toneColor(view.tone, theme.colors);
  const icon = useMemo(() => function ToneIcon({ size }: PluginIconProps) { return <Icon icon={zelqioMark} size={size} color={color} />; }, [color]);
  const Popover = useMemo(() => function SessionPopover(props: PluginComposerPillPopoverProps) { return <SessionDetail {...props} view={view} />; }, [view]);
  if (!composer || !view.shown) return null;
  return <ComposerPill icon={icon} label={`Zelqio · ${view.short}`} title={view.label} onPress={() => openPopover(Popover)} />;
}

function SessionDetail({ theme, close, openScreen, view }: PluginComposerPillPopoverProps & { view: SessionView }) {
  const { t } = useTranslation(messages);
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
