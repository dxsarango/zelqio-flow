import type { PluginButtonRegistration, PluginClientContext } from "@getpaseo/plugin/client";
import { messages } from "./translations";

const action = "coordinate-here";

/** The screen to open for a workspace. `at` makes every press a new request, even for the same workspace. */
export const coordinateHere = (workspaceId: string, at = Date.now()) =>
  ({ screenId: "status", params: { coordinate: workspaceId, at: String(at) } });

/**
 * "Coordinate here": a header button in each workspace and a Command Center entry. Both only open New coordination for
 * that workspace; nothing starts, and no existing conversation changes.
 */
export function contributeCoordinateHere(client: PluginClientContext): () => void {
  const title = messages.message("coordination.here");
  const removeAction = client.addAction({
    id: action, title, icon: "Workflow", context: "workspace",
    run: ({ workspace, openScreen }) => openScreen(coordinateHere(workspace.id)),
  });
  const removeItem = client.addCommandCenterItem({ id: action, action });
  const buttons = new Map<string, PluginButtonRegistration>();
  /** Removed while the first listing was still on its way: that listing must not bring them back. */
  const gone = new Set<string>();
  let disposed = false;
  const add = (workspaceId: string) => {
    if (disposed || buttons.has(workspaceId)) return;
    buttons.set(workspaceId, client.addHeaderButton({
      id: action, workspaceId,
      button: { title, icon: "Workflow", behavior: { kind: "action", onPress: () => client.openScreen(coordinateHere(workspaceId)) } },
    }));
  };
  const drop = (workspaceId: string) => {
    buttons.get(workspaceId)?.remove();
    buttons.delete(workspaceId);
  };
  const stop = client.paseo.workspaces.subscribe(update => {
    if (update.kind === "upsert") {
      gone.delete(update.workspace.id);
      add(update.workspace.id);
    } else {
      gone.add(update.id);
      drop(update.id);
    }
  });
  const listing = client.paseo.workspaces.list({ subscribe: {} }).then(result => {
    for (const entry of result.entries) if (!gone.has(entry.id)) add(entry.id);
    return result.subscription;
  }, () => undefined);
  return () => {
    disposed = true;
    stop();
    void listing.then(subscription => subscription?.release()).catch(() => {});
    for (const workspaceId of [...buttons.keys()]) drop(workspaceId);
    removeItem();
    removeAction();
  };
}
