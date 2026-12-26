/*
 * Exports:
 * - WorkbenchSidebarPreferencesContext/useWorkbenchSidebarPreferences: provide and consume global and active-project sidebar preferences;
 *   `.global` reads and persists global preferences (such as sidebar collapse) straight from client state, without the provider.
 * - WorkbenchSidebarDisplayState: memory-only panel choice, settled disclosure and pagination.
 * - WorkbenchSidebarDisclosurePreferenceKey/WorkbenchSidebarPreferencesValue: describe disclosure keys and persistent or transient intents.
 */
import { createContext, useCallback, useContext, useMemo } from "react";

import {
  readWorkbenchGlobalSidebarPreferences,
  writeWorkbenchGlobalSidebarPreference,
  type WorkbenchGlobalSidebarPreferences,
  type WorkbenchSidebarPreferences,
} from "../../workbench/state/workbench-settings";
import type { WorkbenchSidebarPanel } from "./sidebar/sidebar-panel";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "./workbench-client-state-context";

export type WorkbenchSidebarDisclosurePreferenceKey =
  | "explorerOpen"
  | "pinnedThreadsOpen"
  | "projectsOpen"
  | "settledThreadsOpen"
  | "threadsOpen";

export interface WorkbenchSidebarDisplayState {
  /** The panel between the fixed header and status footer. */
  panel: WorkbenchSidebarPanel;
  settledThreadItemLimit: number;
  settledThreadsOpen: boolean;
}

export interface WorkbenchSidebarPreferencesValue {
  readonly preferences: WorkbenchSidebarPreferences & WorkbenchSidebarDisplayState;
  /** Home folder keys of open folders, whichever project is viewed. */
  readonly openFolderKeys: ReadonlySet<string>;
  readonly setDisclosureOpen: (key: WorkbenchSidebarDisclosurePreferenceKey, open: boolean) => void;
  /** `projectId` is the folder's own logical project. */
  readonly setFolderOpen: (projectId: string, folderId: string, open: boolean) => void;
  readonly setPanel: (panel: WorkbenchSidebarPanel) => void;
  readonly setProjectTimeGroupCount: (count: number) => void;
  readonly setSettledThreadItemLimit: (limit: number) => void;
  readonly setStatusCountsExpanded: (scope: "pinned" | "project", expanded: boolean) => void;
}

export const WorkbenchSidebarPreferencesContext = createContext<WorkbenchSidebarPreferencesValue | null>(null);

export function useWorkbenchSidebarPreferences() {
  const value = useContext(WorkbenchSidebarPreferencesContext);
  if (!value) throw new Error("Workbench sidebar preferences require WorkbenchSidebarPreferencesProvider.");
  return value;
}

useWorkbenchSidebarPreferences.global = function useWorkbenchGlobalSidebarPreferences() {
  const controller = useWorkbenchClientStateController();
  const preferences = useWorkbenchClientState(state =>
    readWorkbenchGlobalSidebarPreferences(state.daemonRegistrationId, state.records));
  const set = useCallback(<Key extends keyof WorkbenchGlobalSidebarPreferences>(
    key: Key,
    value: WorkbenchGlobalSidebarPreferences[Key],
  ) => {
    if (preferences[key] === value) return;
    void writeWorkbenchGlobalSidebarPreference(controller, key, value).catch((error) => {
      console.error("Workbench global sidebar preference persistence failed.", error);
    });
  }, [controller, preferences]);
  return useMemo(() => ({ preferences, set }), [preferences, set]);
};
