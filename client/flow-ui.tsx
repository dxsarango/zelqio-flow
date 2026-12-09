import type { PluginScreenProps } from "@getpaseo/plugin/client";
import { useTranslation } from "@getpaseo/plugin/client";
import type { ReactNode } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import type { RunSummary } from "../shared/run-views";
import { statusTone, type Tone } from "./agent-topology";
import { dateFormatter } from "./format";
import { messages } from "./translations";

/** Presentation shared by Overview and Runs: the compact panels, tags and tabs of Agents and Resources, without domain logic. */
export type Colors = PluginScreenProps["theme"]["colors"];

export const toneColor = (colors: Colors, tone: Tone) => {
  switch (tone) {
    case "active": return colors.accent;
    case "waiting": return colors.statusWarning;
    case "success": return colors.statusSuccess;
    case "danger": return colors.statusDanger;
    default: return colors.foregroundMuted;
  }
};

export function Dot({ color }: { color: string }) {
  return <View importantForAccessibility="no-hide-descendants" style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: color }} />;
}

export function Tag({ text, color, colors }: { text: string; color?: string; colors: Colors }) {
  return <View style={{ borderWidth: 1, borderColor: color ?? colors.border, borderRadius: 10, paddingHorizontal: 6, paddingVertical: 1 }}>
    <Text style={{ color: colors.foreground, fontSize: 11 }}>{text}</Text>
  </View>;
}

export function Button({ label, onPress, colors, disabled, accessibilityLabel }: { label: string; onPress(): void; colors: Colors; disabled?: boolean; accessibilityLabel?: string }) {
  return <Pressable accessibilityRole="button" accessibilityLabel={accessibilityLabel} accessibilityState={{ disabled: !!disabled }} disabled={disabled} onPress={onPress}
    style={{ minHeight: 32, justifyContent: "center", paddingHorizontal: 12, borderWidth: 1, borderColor: colors.border, borderRadius: 6, opacity: disabled ? 0.5 : 1, alignSelf: "flex-start" }}>
    <Text style={{ color: colors.foreground, fontSize: 12, fontWeight: "500" }}>{label}</Text>
  </Pressable>;
}

export function Panel({ title, children, colors, aside }: { title?: string; children: ReactNode; colors: Colors; aside?: ReactNode }) {
  return <View style={{ borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1, marginBottom: 12, overflow: "hidden" }}>
    {title ? <View style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingHorizontal: 12, paddingVertical: 8, borderBottomWidth: 1, borderColor: colors.border }}>
      <Text accessibilityRole="header" numberOfLines={1} style={{ color: colors.foreground, fontSize: 13, fontWeight: "600", flex: 1 }}>{title}</Text>
      {aside}
    </View> : null}
    {children}
  </View>;
}

export function Line({ children, colors, muted }: { children: ReactNode; colors: Colors; muted?: boolean }) {
  return <Text style={{ color: muted ? colors.foregroundMuted : colors.foreground, fontSize: 12, paddingHorizontal: 12, paddingVertical: 6 }}>{children}</Text>;
}

export function Tabs<T extends string>({ items, value, label, onChange, colors }: { items: readonly T[]; value: T; label(item: T): string; onChange(item: T): void; colors: Colors }) {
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

export function Stat({ label, value, hint, colors, onPress }: { label: string; value: number; hint?: string; colors: Colors; onPress?(): void }) {
  const body = <>
    <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{label}</Text>
    <Text style={{ color: colors.foreground, fontSize: 20, fontWeight: "600" }}>{value}</Text>
    {hint ? <Text style={{ color: colors.foregroundMuted, fontSize: 11 }}>{hint}</Text> : null}
  </>;
  const style = { minWidth: 120, flexGrow: 1, flexBasis: 120, padding: 10, borderWidth: 1, borderColor: colors.border, borderRadius: 8, backgroundColor: colors.surface1 } as const;
  return onPress
    ? <Pressable accessibilityRole="button" accessibilityLabel={[label, String(value), hint].filter(Boolean).join(", ")} onPress={onPress} style={style}>{body}</Pressable>
    : <View accessible accessibilityLabel={[label, String(value), hint].filter(Boolean).join(", ")} style={style}>{body}</View>;
}

/** One run as a compact row: title (or id), state, resource and date. Nothing is inferred beyond what the summary records. */
export function RunRow({ run, colors, onPress, note, selected, indent, projectName, first }: {
  run: RunSummary; colors: Colors; onPress(): void; note?: string; selected?: boolean; indent?: number; projectName?: string | null; first?: boolean;
}) {
  const { t, locale } = useTranslation(messages);
  const dates = dateFormatter(locale, "short");
  const status = t(`runs.status.${run.status}`);
  const resource = run.current ? [run.current.provider, run.current.model].join(" · ") : null;
  const meta = [projectName, resource, run.attempts > 1 ? t("runList.attempts", { count: run.attempts }) : null, dates.format(new Date(run.updatedAt))].filter(Boolean).join(" · ");
  const name = run.title || `${run.role} · ${run.id.slice(0, 8)}`;
  return <Pressable accessibilityRole="button" accessibilityState={{ selected: !!selected }} accessibilityLabel={[name, status, note].filter(Boolean).join(", ")}
    accessibilityHint={t("flow.openRun")} onPress={onPress}
    style={{ flexDirection: "row", alignItems: "center", gap: 8, paddingVertical: 8, paddingRight: 12, paddingLeft: 12 + (indent ?? 0) * 16, borderTopWidth: first ? 0 : 1, borderColor: colors.border, backgroundColor: selected ? colors.surface2 : undefined }}>
    <Dot color={toneColor(colors, statusTone(run.status))} />
    <View style={{ flex: 1, minWidth: 0 }}>
      <Text numberOfLines={1} style={{ color: colors.foreground, fontSize: 13 }}>{name}</Text>
      {note ? <Text numberOfLines={2} style={{ color: colors.statusWarning, fontSize: 11 }}>{note}</Text> : null}
      <Text numberOfLines={1} style={{ color: colors.foregroundMuted, fontSize: 11 }}>{meta}</Text>
    </View>
    <Text style={{ color: colors.foreground, fontSize: 11 }}>{status}</Text>
  </Pressable>;
}
