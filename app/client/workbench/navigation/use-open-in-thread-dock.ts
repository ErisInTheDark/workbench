/*
 * Exports:
 * - default useOpenInThreadDock: open a destination as the shown thread's dock tab, focused, leaving the shell's tabs as
 *   they are; false when no thread shows or the destination has no tab.
 */
import type { WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { WorkbenchTabStrip } from "workbench-shared/workbench/navigation/workbench-tabs";
import useStableAction from "../../components/workbench/use-stable-action";
import { useWorkbenchNavigate, useWorkbenchNavigationState } from "./use-workbench-project-navigation";

export default function useOpenInThreadDock() {
  const { current, navigation, strip } = useWorkbenchNavigationState();
  const navigate = useWorkbenchNavigate();
  return useStableAction((route: WorkbenchRoute) => {
    if (current.view !== "thread") return false;
    const tab = navigation.tabFor(route, current);
    if (!tab) return false;
    const dock = current.dock;
    // Like the shell's tabs, a destination opened from a link replaces the preview tab until it is kept.
    const dockStrip = WorkbenchTabStrip.open(dock?.strip ?? WorkbenchTabStrip.empty, tab, { focused: dock?.focus ?? null });
    navigate({ ...current, dock: { strip: dockStrip, focus: tab } }, { tab: { strip } });
    return true;
  });
}
