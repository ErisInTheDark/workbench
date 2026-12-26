/*
 * Exports:
 * - WorkbenchHrefOptions: selection intent, mobile sidebar persistence and tab strip placement for one destination.
 * - WorkbenchNavigateOptions: href options plus history replacement.
 * - useWorkbenchNavigationState: the url route, focused tab, tab strip and navigator behind hrefs and tab controls.
 * - useWorkbenchProjectNavigation: bind public href generation (path plus tab strip) to the mounted project navigator, re-rendering when its addresses change.
 * - useWorkbenchNavigate: push or replace a destination through the same hrefs links render; one stable action.
 * - useWorkbenchSwapTab: turn the focused tab into another destination in place, as a new history entry; one stable action.
 * - useWorkbenchSwapTabHref: the href that swap pushes, for links.
 */
import { useCallback, useContext, useMemo, useSyncExternalStore } from "react";
import useStableAction from "../../components/workbench/use-stable-action";
import WorkbenchClientContext, { type WorkbenchClientController } from "../../components/workbench/workbench-client-context";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "../../components/workbench/workbench-client-state-context";
import {
  createWorkbenchHref, formatWorkbenchTab, parseWorkbenchRouteFromPath, type WorkbenchRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import { WorkbenchTabStrip } from "workbench-shared/workbench/navigation/workbench-tabs";
import { isMobileSidebarRequested, keepsMobileMainPane, mobileSidebarHref } from "../state/mobile-pane-url-state";
import { usePathname, useSearchParams } from "./browser-navigation";
import WorkbenchProjectNavigation from "./workbench-project-navigation";

const NO_REVISION = () => 0;
const EMPTY_SUBSCRIBE = (_listener: () => void) => () => {};

export interface WorkbenchHrefOptions {
  /** `exact` replaces the sidebar selection with the destination's own; default keeps it. */
  selection?: "inherit" | "exact";
  /** A sidebar-only change (project or folder selection) keeps an open mobile sidebar open over the same main pane. */
  keepMobileSidebar?: boolean;
  /** How the destination joins the tab strip: replace the preview tab (default), open a kept tab, or use a given strip. */
  tab?: "preview" | "durable" | { strip: WorkbenchTabStrip };
}

export interface WorkbenchNavigateOptions extends WorkbenchHrefOptions {
  /** Replaces history; the destination also takes over the current tab, as a draft becoming a thread does. */
  replace?: boolean;
}

/** The url-derived route, tab strip and navigator every href and tab control reads. */
export function useWorkbenchNavigationState(explicitClient?: WorkbenchClientController) {
  const context = useContext(WorkbenchClientContext);
  const client = explicitClient ?? context;
  const state = useWorkbenchClientStateController();
  // Before mount there are no catalogues yet, so only aliases resolve.
  const aliases = useWorkbenchClientState(() => state.getProjectAliases());
  const pathname = usePathname();
  const search = useSearchParams().toString();
  const current = useMemo(() => parseWorkbenchRouteFromPath(pathname, search), [pathname, search]);
  const mounted = client?.mounted?.projectNavigator ?? null;
  const revision = useSyncExternalStore(mounted?.subscribe ?? EMPTY_SUBSCRIBE,
    mounted?.getRevision ?? NO_REVISION, NO_REVISION);
  const navigation = useMemo(() => mounted ?? new WorkbenchProjectNavigation([], aliases, [],
    threadId => {
      const owner = client?.mounted?.threadOwnerFor(threadId);
      return owner ? { daemonId: owner.daemonId, projectId: ProjectIdSchema.parse(owner.projectId) } : null;
    }), [aliases, client, mounted]);
  // The url's active tab exactly as written, so it always matches its entry in the url's strip.
  const currentTab = useMemo(() => formatWorkbenchTab(current), [current]);
  // A url without a strip is its one durable active tab.
  const strip = useMemo(() => currentTab === undefined ? current.tabStrip ?? WorkbenchTabStrip.empty
    : WorkbenchTabStrip.open(current.tabStrip ?? { tabs: [currentTab], preview: null }, currentTab), [current, currentTab]);
  return { current, currentTab, navigation, revision, search, strip };
}

export function useWorkbenchProjectNavigation(explicitClient?: WorkbenchClientController) {
  const { current, currentTab, navigation, revision, search, strip } = useWorkbenchNavigationState(explicitClient);
  return useCallback((route: WorkbenchRoute, options: WorkbenchNavigateOptions = {}) => {
    // Every sidebar row and file link renders one, so the tab and the href share one resolution.
    const inherited = navigation.destination(route, current, "inherit");
    const tab = typeof options.tab === "object" ? undefined : navigation.tabOf(route, inherited);
    const tabStrip = typeof options.tab === "object" ? options.tab.strip
      : tab === undefined ? strip
        : options.replace && currentTab !== undefined ? WorkbenchTabStrip.replace(strip, currentTab, tab)
          : WorkbenchTabStrip.open(strip, tab, { durable: options.tab === "durable", focused: currentTab ?? null });
    const destination = options.selection === "exact" ? navigation.destination(route, current, "exact") : inherited;
    if (destination === undefined) return undefined;
    const href = createWorkbenchHref({ ...destination, tabStrip });
    // Canonical replacements keep the mobile sidebar open too, so a reload there returns to the sidebar.
    const keepSidebar = (options.replace || (options.keepMobileSidebar && keepsMobileMainPane(current, route)))
      && isMobileSidebarRequested(search);
    return keepSidebar ? mobileSidebarHref(new URL(href, "http://workbench.local")) : href;
  }, [navigation, current, currentTab, search, strip, revision]);
}

/** The focused tab becomes the destination in the strip, in place. */
function useSwapTabOptions(explicitClient?: WorkbenchClientController) {
  const { current, currentTab, navigation, strip } = useWorkbenchNavigationState(explicitClient);
  return useCallback((route: WorkbenchRoute): WorkbenchNavigateOptions => {
    const next = navigation.tabFor(route, current);
    return next && currentTab ? { tab: { strip: WorkbenchTabStrip.replace(strip, currentTab, next) } } : {};
  }, [current, currentTab, navigation, strip]);
}

/**
 * Turn the focused tab into another destination in place (a file into its folder index, a document into its sibling),
 * as a new history entry so back returns to it.
 */
export function useWorkbenchSwapTab(explicitClient?: WorkbenchClientController) {
  const options = useSwapTabOptions(explicitClient);
  const navigate = useWorkbenchNavigate(explicitClient);
  return useStableAction((route: WorkbenchRoute) => navigate(route, options(route)));
}

/** The href `useWorkbenchSwapTab` pushes, for links that swap the tab when clicked and open elsewhere when middle-clicked. */
export function useWorkbenchSwapTabHref(explicitClient?: WorkbenchClientController) {
  const options = useSwapTabOptions(explicitClient);
  const href = useWorkbenchProjectNavigation(explicitClient);
  return useCallback((route: WorkbenchRoute) => href(route, options(route)), [href, options]);
}

/** Stable across url changes, so effects and memos can depend on it; it always navigates from the latest url. */
export function useWorkbenchNavigate(explicitClient?: WorkbenchClientController) {
  const href = useWorkbenchProjectNavigation(explicitClient);
  return useStableAction((route: WorkbenchRoute, options: WorkbenchNavigateOptions = {}) => {
    const nextHref = href(route, options);
    if (nextHref === undefined || nextHref === `${window.location.pathname}${window.location.search}`) return;
    if (options.replace) window.history.replaceState({ workbench: true }, "", nextHref);
    else window.history.pushState({ workbench: true }, "", nextHref);
  });
}
