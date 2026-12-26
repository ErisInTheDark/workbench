/*
 * Exports:
 * - ThreadDockLayout: how a thread's dock shows beyond the tabs its url writes: open, edge, show-as mode and sizes.
 * - THREAD_DOCK_LAYOUT: a dock's layout before its thread saved one.
 * - default useThreadDockState: one thread's saved dock (its url tabs and its layout) and a save action, kept in app
 *   client state so every browser of this app finds a thread's dock as it was left.
 */
"use client";

import { useCallback, useMemo, useRef } from "react";
import type { WorkbenchThreadDockValue } from "workbench-shared/state/workbench-client-state";
import {
  formatWorkbenchRouteDock, parseWorkbenchRouteDock, type WorkbenchRouteDock,
} from "workbench-shared/workbench/navigation/workbench-route";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "../../components/workbench/workbench-client-state-context";

export type ThreadDockLayout = Omit<WorkbenchThreadDockValue, "tabs">;

export const THREAD_DOCK_LAYOUT: ThreadDockLayout = { open: true, edge: "right", mode: "dock", width: 440, height: 260 };

export default function useThreadDockState(threadId: string | null) {
  const value = useWorkbenchClientState(state => {
    if (!threadId) return null;
    for (const record of state.records) if (record.kind === "threadDock" && record.threadId === threadId) return record.value;
    return null;
  });
  const controller = useWorkbenchClientStateController();
  const tabs = value?.tabs ?? "";
  const dock = useMemo(() => tabs ? parseWorkbenchRouteDock(tabs) : null, [tabs]);
  const layout = useMemo<ThreadDockLayout>(() => value
    ? { open: value.open, edge: value.edge, mode: value.mode, width: value.width, height: value.height }
    : THREAD_DOCK_LAYOUT, [value]);
  const latest = useRef({ tabs, layout });
  latest.current = { tabs, layout };
  /** `dock` null saves a dock with no tabs; a save that changes nothing writes nothing. */
  const save = useCallback((next: { dock?: WorkbenchRouteDock | null; layout?: Partial<ThreadDockLayout> }) => {
    if (!threadId) return;
    const current = latest.current;
    const nextTabs = next.dock === undefined ? current.tabs : next.dock ? formatWorkbenchRouteDock(next.dock) : "";
    const nextLayout = { ...current.layout, ...next.layout, width: Math.round(next.layout?.width ?? current.layout.width),
      height: Math.round(next.layout?.height ?? current.layout.height) };
    const same = nextTabs === current.tabs && (Object.keys(nextLayout) as (keyof ThreadDockLayout)[])
      .every(key => nextLayout[key] === current.layout[key]);
    if (same && value) return;
    void controller.put({ kind: "threadDock", threadId, value: { tabs: nextTabs, ...nextLayout } })
      .catch((error: unknown) => console.error("Saving the thread's dock failed.", error));
  }, [controller, threadId, value]);
  return { dock, layout, save };
}
