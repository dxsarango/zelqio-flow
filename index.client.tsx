import type { PluginClientContext, PluginSidebarItemProps } from "@getpaseo/plugin/client";
import { SidebarRow } from "@getpaseo/plugin/client/ui";
import { OnboardingScreen } from "./client/onboarding";
import { DraftOrchestrationControl } from "./client/orchestration";
import { SessionPillItem } from "./client/session-pill";
import { SettingsScreen } from "./client/settings";
import { FlowScreen } from "./client/flow";
import { messages } from "./client/translations";

function StatusItem({ currentScreen, openScreen }: PluginSidebarItemProps) {
  return (
    <SidebarRow
      icon="Workflow"
      active={currentScreen?.screenId === "status"}
      onPress={() => openScreen({ screenId: "status" })}
    />
  );
}

export default function contribute(client: PluginClientContext) {
  const removeOrchestration = client.addComposerItem({ id: "draft-orchestration", Component: DraftOrchestrationControl });
  const removeSessionPill = client.addComposerPillItem({ id: "session-state", title: messages.message("title"), Component: SessionPillItem });
  client.addScreen({ id: "status", title: messages.message("title"), Component: FlowScreen });
  client.addScreen({ id: "onboarding", title: messages.message("setup.title"), Component: OnboardingScreen });
  client.addSettingsScreen({ id: "settings", title: messages.message("prefs.title"), icon: "Workflow", Component: SettingsScreen });
  client.addSidebarHeaderItem({ id: "status", title: messages.message("title"), Component: StatusItem });
  return () => { removeOrchestration(); removeSessionPill(); };
}
