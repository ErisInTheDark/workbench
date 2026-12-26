/*
 * Exports:
 * - ViewDockLayout: how a view's dock shows beyond the tabs its url writes: open, edge, show-as mode and sizes.
 * - VIEW_DOCK_LAYOUT: a dock's layout before its view saved one.
 * - viewDockOwner: the key a view's dock is saved under: `thread:<id>` for a thread, else the view's shell tab.
 * - default useViewDockState: one view's saved dock (its url tabs and its layout), whether app state has loaded it yet,
 *   and a save action, kept in app client state so every browser of this app finds a view's dock as it was left.
 */
"use client";

import { useCallback, useMemo, useRef } from "react";
import type { WorkbenchViewDockValue } from "workbench-shared/state/workbench-client-state";
import {
  formatWorkbenchRouteDock, parseWorkbenchRouteDock, type WorkbenchRouteDock,
} from "workbench-shared/workbench/navigation/workbench-route";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "../../components/workbench/workbench-client-state-context";

export type ViewDockLayout = Omit<WorkbenchViewDockValue, "tabs">;

export const VIEW_DOCK_LAYOUT: ViewDockLayout = { open: true, edge: "right", mode: "dock", width: 440, height: 260 };

/** A thread keeps one dock under any of its tabs' spellings; other views are their shell tab. */
export function viewDockOwner(view: { threadId: string } | { tab: string }) {
  return "threadId" in view ? `thread:${view.threadId}` : view.tab;
}

export default function useViewDockState(owner: string | null) {
  const value = useWorkbenchClientState(state => {
    if (!owner) return null;
    for (const record of state.records) if (record.kind === "viewDock" && record.view === owner) return record.value;
    return null;
  });
  const loaded = useWorkbenchClientState(state => state.loaded);
  const controller = useWorkbenchClientStateController();
  const tabs = value?.tabs ?? "";
  const dock = useMemo(() => tabs ? parseWorkbenchRouteDock(tabs) : null, [tabs]);
  const layout = useMemo<ViewDockLayout>(() => value
    ? { open: value.open, edge: value.edge, mode: value.mode, width: value.width, height: value.height }
    : VIEW_DOCK_LAYOUT, [value]);
  const latest = useRef({ tabs, layout });
  latest.current = { tabs, layout };
  /**
   * `dock` null saves a dock with no tabs; a save that changes nothing writes nothing. Before the app's state arrives
   * nothing saves: the defaults standing in for the saved dock would overwrite it.
   */
  const save = useCallback((next: { dock?: WorkbenchRouteDock | null; layout?: Partial<ViewDockLayout> }) => {
    if (!owner || !loaded) return;
    const current = latest.current;
    const nextTabs = next.dock === undefined ? current.tabs : next.dock ? formatWorkbenchRouteDock(next.dock) : "";
    const nextLayout = { ...current.layout, ...next.layout, width: Math.round(next.layout?.width ?? current.layout.width),
      height: Math.round(next.layout?.height ?? current.layout.height) };
    const same = nextTabs === current.tabs && (Object.keys(nextLayout) as (keyof ViewDockLayout)[])
      .every(key => nextLayout[key] === current.layout[key]);
    if (same && value) return;
    void controller.put({ kind: "viewDock", view: owner, value: { tabs: nextTabs, ...nextLayout } })
      .catch((error: unknown) => console.error("Saving the view's dock failed.", error));
  }, [controller, loaded, owner, value]);
  return { dock, layout, loaded, save };
}
