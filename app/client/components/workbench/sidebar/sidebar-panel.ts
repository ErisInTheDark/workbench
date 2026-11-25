/*
 * Exports:
 * - SIDEBAR_PANELS/WorkbenchSidebarPanel: the content the sidebar shows between its fixed header and status footer, in
 *   footer order.
 * - SIDEBAR_PANEL_TAB_ATTRIBUTE/sidebarPanelTab: the attribute marking the footer control that picks a panel, and its props.
 * - sidebarPanelForRoute: the panel a desktop tab brings forward; null for tabs that leave the panel alone.
 */
import type { WorkbenchRoute } from "workbench-shared/workbench/navigation/workbench-route";

export const SIDEBAR_PANELS = ["threads", "git", "explorer", "reload"] as const;
export type WorkbenchSidebarPanel = typeof SIDEBAR_PANELS[number];

export const SIDEBAR_PANEL_TAB_ATTRIBUTE = "data-sidebar-panel-tab";

/** Props marking the footer control that picks `panel`, which the footer's picked-panel indicator follows. */
export function sidebarPanelTab(panel: WorkbenchSidebarPanel) {
  return { [SIDEBAR_PANEL_TAB_ATTRIBUTE]: panel };
}

const EXPLORER_FILE = /\.(?:md|markdown|svg)$/iu;

export function sidebarPanelForRoute(route: Pick<WorkbenchRoute, "view" | "filePath">): WorkbenchSidebarPanel | null {
  if (route.view === "thread") return "threads";
  if (route.view === "git") return "git";
  if (route.view === "file" && route.filePath && EXPLORER_FILE.test(route.filePath)) return "explorer";
  return null;
}
