import { useGT } from "gt-react-native";

import { useAdaptiveWorkspaceLayout } from "../adaptive-workspace-context";
import { useWorkspaceTabControls, useWorkspaceTabsSelector } from "./WorkspaceTabsContext";

/** What the compose button starts on the selected tab; null where the tab has nothing to start. */
export function useWorkspaceCompose() {
  const gt = useGT();
  const workspace = useWorkspaceTabControls();
  const composeTabSelected = useWorkspaceTabsSelector(
    (state) => state.selectedTab === "threads" || state.selectedTab === "agents",
  );
  const { startNewTask } = useAdaptiveWorkspaceLayout();
  if (!workspace || workspace.settingsOpen || composeTabSelected !== true) return null;
  return { label: gt("New chat"), onPress: startNewTask } as const;
}
