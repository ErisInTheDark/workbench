/*
 * Exports:
 * - default useOpenInDock: open a destination (or a vis session, by its id and file) as the shown view's dock tab,
 *   focused, leaving the shell's tabs as they are; false when the shown view or the destination is no tab (home, a
 *   project's view), or both are the same.
 */
import { formatVisDockTab, type WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { WorkbenchTabStrip } from "workbench-shared/workbench/navigation/workbench-tabs";
import useStableAction from "../../components/workbench/use-stable-action";
import type { WorkbenchClientController } from "../../components/workbench/workbench-client-context";
import { useWorkbenchNavigate, useWorkbenchNavigationState } from "../navigation/use-workbench-project-navigation";

type VisSession = Parameters<typeof formatVisDockTab>[0];

/** `explicitClient` for callers above the client's context, like the shell that provides it. */
export default function useOpenInDock(explicitClient?: WorkbenchClientController) {
  const { current, navigation, strip } = useWorkbenchNavigationState(explicitClient);
  const navigate = useWorkbenchNavigate(explicitClient);
  return useStableAction((destination: WorkbenchRoute | VisSession) => {
    const tab = "sessionId" in destination ? formatVisDockTab(destination) : navigation.tabFor(destination, current);
    const shown = navigation.tabFor(current, current);
    if (!tab || !shown || tab === shown) return false;
    const dock = current.dock;
    // Like the shell's tabs, a destination opened from a link replaces the preview tab until it is kept.
    const dockStrip = WorkbenchTabStrip.open(dock?.strip ?? WorkbenchTabStrip.empty, tab, { focused: dock?.focus ?? null });
    navigate({ ...current, dock: { strip: dockStrip, focus: tab } }, { tab: { strip } });
    return true;
  });
}
