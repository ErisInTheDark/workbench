/*
 * Exports:
 * - canCanonicalizeWorkbenchRoute: keep launch URLs intact until browser app state has loaded.
 * - projectSelectionToRemember: the launch selection a route should save, never before app state has loaded.
 * - readWorkbenchRoute: the route a url (by default the current browser location) names under the saved launch selection.
 * - useWorkbenchRoute: derive routes from browser history, persist local launch selection, and expose guarded canonical
 *   navigation; a url that cannot open is replaced by its nearest salvageable one.
 * - useWorkbenchRouteIntent: apply one URL-derived route intent and its canonical replacement, which keeps the url's dock.
 */

import { useEffect, useMemo, useRef, useSyncExternalStore } from "react";

import { usePathname, useSearchParams } from "./browser-navigation";
import {
  LEGACY_TAB_SEARCH_PARAMS, parseWorkbenchRouteFromLocation, salvageWorkbenchPath, type WorkbenchRoute,
} from "workbench-shared/workbench/navigation/workbench-route";
import type { WorkbenchClientController } from "../../components/workbench/workbench-client-context";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "../../components/workbench/workbench-client-state-context";
import WorkbenchProjectNavigation from "./workbench-project-navigation";
import type WorkbenchClientStateController from "../state/WorkbenchClientStateController";
import { useWorkbenchNavigate, useWorkbenchProjectNavigation, type WorkbenchNavigateOptions } from "./use-workbench-project-navigation";
import { readWorkbenchLaunchSelection, type WorkbenchClientStateRecord } from "workbench-shared/state/workbench-client-state";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { LogicalProjectIdSchema, type LogicalProjectId } from "workbench-shared/workbench/identity";

const emptySubscribe = (_listener: () => void) => () => {};

export function canCanonicalizeWorkbenchRoute(pathname: string, stateLoaded: boolean) {
  return pathname !== "/launch" || stateLoaded;
}

/** The selection to remember for the next launch; undefined writes nothing. Null `stored` means app state has not loaded. */
export function projectSelectionToRemember(
  selected: readonly string[] | null,
  stored: readonly WorkbenchClientStateRecord[] | null,
): LogicalProjectId[] | null | undefined {
  // A launch drawn before its saved selection arrives shows a placeholder, not the user's choice.
  if (!stored) return undefined;
  // Another tab's saved launch preference is not a navigation intent in this tab.
  const storedSelection = stored.find(record => record.kind === "lastProjectSelection");
  if (storedSelection && areDeeplyEqual(storedSelection.selectedProjectIds, selected)) return undefined;
  if (selected === null) return null;
  const ids: LogicalProjectId[] = [];
  for (const projectId of selected) {
    const parsed = LogicalProjectIdSchema.safeParse(projectId);
    if (!parsed.success) return undefined;
    ids.push(parsed.data);
  }
  return ids;
}

/** The route the url names; outside render it reads the browser location now, as the route hook would on its next render. */
export function readWorkbenchRoute(
  client: WorkbenchClientController,
  state: WorkbenchClientStateController,
  location = `${window.location.pathname}${window.location.search}`,
  launchSelection = readWorkbenchLaunchSelection(state.getSnapshot().records),
): WorkbenchRoute {
  return (client.mounted?.projectNavigator ?? new WorkbenchProjectNavigation([], state.getProjectAliases()))
    .readRoute(location, launchSelection);
}

export function useWorkbenchRoute(client: WorkbenchClientController) {
  const state = useWorkbenchClientStateController();
  const stateLoaded = useWorkbenchClientState(snapshot => snapshot.loaded);
  const launchSelection = useWorkbenchClientState(snapshot => readWorkbenchLaunchSelection(snapshot.records));
  const href = useWorkbenchProjectNavigation(client);
  const navigateToRoute = useWorkbenchNavigate(client);
  const navigation = client.mounted?.navigation;
  const navigationState = useSyncExternalStore(
    navigation?.subscribe ?? emptySubscribe,
    navigation?.getSnapshot ?? (() => null),
    () => null,
  );
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const search = searchParams.toString();
  const locationSnapshot = useMemo(
    () => `${pathname || "/"}${search ? `?${search}` : ""}`,
    [pathname, search],
  );
  const launchSelectionKey = typeof launchSelection === "string"
    ? `legacy\0${launchSelection}`
    : launchSelection === null
      ? "unfiltered"
      : launchSelection === undefined
        ? "absent"
        : `explicit\0${launchSelection.join("\0")}`;
  const resolved = readWorkbenchRoute(client, state, locationSnapshot, launchSelection);
  const route = useMemo(() => resolved, [
    locationSnapshot, resolved.projectId, resolved.threadOwnerProjectId,
    resolved.selectedProjectIds?.join("\0") ?? null,
    resolved.logical?.projectId, resolved.logical?.threadOwnerProjectId,
    resolved.view, resolved.error, pathname === "/launch" ? launchSelectionKey : undefined,
  ]);

  useEffect(() => {
    // Prefer the catalogue once available, including when an old junction URL
    // was opened directly. Never replace newer user navigation.
    if (!client.controls || `${window.location.pathname}${window.location.search}` !== locationSnapshot) return;
    if (!canCanonicalizeWorkbenchRoute(pathname, stateLoaded)) return;
    if (pathname === "/launch") {
      navigateToRoute(route, { replace: true });
      return;
    }
    // A url that cannot open is replaced by the nearest one that can, keeping its valid tabs, selection and folder.
    if (route.view === "invalid") {
      const reader = client.mounted?.projectNavigator ?? new WorkbenchProjectNavigation([], state.getProjectAliases());
      const salvaged = salvageWorkbenchPath(pathname, path => reader.readRoute(path).view !== "invalid");
      if (salvaged !== pathname) window.history.replaceState({ workbench: true }, "", `${salvaged}${window.location.hash}`);
      return;
    }
    // A replacement swaps the url's active tab for its canonical spelling in place.
    const canonical = href(route, { replace: true });
    if (!canonical) return;
    const canonicalPath = new URL(canonical, window.location.origin).pathname;
    // The tab list in the path owns the tabs an old query carried.
    const params = new URLSearchParams(window.location.search);
    const legacyTabParams = Object.values(LEGACY_TAB_SEARCH_PARAMS);
    const hadLegacyTabs = legacyTabParams.some(name => params.has(name));
    for (const name of legacyTabParams) params.delete(name);
    if (pathname !== "/" && pathname !== "/@/" && (canonicalPath !== pathname || hadLegacyTabs)) {
      window.history.replaceState({ workbench: true }, "", `${canonicalPath}${params.size ? `?${params}` : ""}${window.location.hash}`);
    }
  }, [pathname, locationSnapshot, client.controls, client.mounted, href, navigateToRoute, route, state, stateLoaded]);

  const selectedProjectIdsKey = route.selectedProjectIds === null
    ? "unfiltered"
    : ["explicit", ...route.selectedProjectIds].join("\0");
  const canSaveSelection = route.view !== "invalid" && (!route.selectedProjectIds?.length || Boolean(route.logical));
  useEffect(() => {
    if (!canSaveSelection) return;
    const selected = selectedProjectIdsKey === "unfiltered" ? null : selectedProjectIdsKey.split("\0").slice(1);
    const selectedProjectIds = projectSelectionToRemember(selected, stateLoaded ? state.getSnapshot().records : null);
    if (selectedProjectIds === undefined) return;
    void state.put({ kind: "lastProjectSelection", selectedProjectIds }).catch((error) => {
      const message = error instanceof Error ? error.message : "Unknown app-state mutation failure.";
      console.warn("Workbench last project selection could not be saved.", message.slice(0, 500));
    });
  }, [canSaveSelection, selectedProjectIdsKey, state, stateLoaded]);

  return {
    navigateToRoute,
    navigationState,
    route,
  };
}

export function useWorkbenchRouteIntent(
  client: WorkbenchClientController,
  intent: WorkbenchRoute,
  navigateToRoute: (route: WorkbenchRoute, options?: WorkbenchNavigateOptions) => void,
) {
  const navigate = useRef(navigateToRoute);
  navigate.current = navigateToRoute;
  useEffect(() => {
    const routes = client.mounted?.routeIntents;
    if (!routes) return;
    // A canonical route respells the same destination, so the url's dock stays with it.
    const unsubscribe = routes.subscribeCanonical(route => {
      const dock = route.dock ?? parseWorkbenchRouteFromLocation(`${window.location.pathname}${window.location.search}`).dock;
      navigate.current(dock ? { ...route, dock } : route, { replace: true });
    });
    routes.request(intent);
    return unsubscribe;
  }, [client.mounted, intent]);
}
