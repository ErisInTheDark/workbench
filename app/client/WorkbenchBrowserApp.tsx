/*
 * Default export:
 * - WorkbenchBrowserApp: own the app-wide stats store and delegated tooltips, and select the ordinary Workbench SPA (inside its drag, search and composer profile owners), a chrome-free
 *   thread rendering surface or a thread replay from browser location.
 */
import { useEffect, useLayoutEffect, useState } from "react";

import DelegatedTooltips from "./components/ui/DelegatedTooltips.tsx";
import AgentThreadViewer from "./components/workbench/thread-view/AgentThreadViewer.tsx";
import ThreadRenderLab from "./components/workbench/thread-view/ThreadRenderLab.tsx";
import ThreadReplayPage from "./components/workbench/thread-replay/ThreadReplayPage.tsx";
import Workbench from "./components/workbench.tsx";
import WorkbenchClientStateProvider from "./components/workbench/WorkbenchClientStateProvider.tsx";
import WorkbenchDragProvider from "./components/workbench/drag/WorkbenchDragProvider.tsx";
import WorkbenchSearchProvider from "./components/workbench/search/WorkbenchSearchProvider.tsx";
import WorkbenchComposerProfileRegistryProvider from "./components/workbench/WorkbenchComposerProfileRegistryProvider.tsx";
import WorkbenchClientStateController from "./workbench/state/WorkbenchClientStateController.ts";
import WorkbenchAppRuntimeClient from "./workbench/app/WorkbenchAppRuntimeClient.ts";
import WorkbenchAppRpcContext from "./workbench/app/WorkbenchAppRpcContext";
import type WorkbenchAppRpcClient from "./workbench/app/WorkbenchAppRpcClient";
import type WorkbenchWorkspaceClient from "./workbench/app/WorkbenchWorkspaceClient";
import WorkbenchWorkspaceContext from "./components/workbench/WorkbenchWorkspaceContext";
import { WorkbenchStatsProvider } from "./components/workbench/stats/use-stats";
import WorkbenchStatsStore from "./components/workbench/stats/WorkbenchStatsStore";
import { usePathname } from "./workbench/navigation/browser-navigation.ts";

const SAFE_AREA_BOTTOM_PROPERTY = "--workbench-safe-area-bottom";
const TEXT_INPUT_TYPES = new Set(["email", "number", "password", "search", "tel", "text", "url"]);

function acceptsTextInput(element: Element | null) {
  const textEntry = element?.closest("input, textarea, [contenteditable], [role='textbox']");
  if (!textEntry) return false;
  if (textEntry instanceof HTMLInputElement) return TEXT_INPUT_TYPES.has(textEntry.type);
  if (textEntry instanceof HTMLTextAreaElement || textEntry.getAttribute("role") === "textbox") return true;
  return textEntry.getAttribute("contenteditable") !== "false";
}

function useWorkbenchSafeAreaBottom() {
  useLayoutEffect(() => {
    const root = document.documentElement;
    const previousValue = root.style.getPropertyValue(SAFE_AREA_BOTTOM_PROPERTY);
    const previousPriority = root.style.getPropertyPriority(SAFE_AREA_BOTTOM_PROPERTY);
    const viewport = window.visualViewport;
    const closedViewportHeights = new Map<number, number>();
    const update = () => {
      const viewportHeight = viewport?.height ?? window.innerHeight;
      const viewportWidth = Math.round(viewport?.width ?? window.innerWidth);
      const textInputFocused = acceptsTextInput(document.activeElement);
      if (!textInputFocused) {
        closedViewportHeights.set(
          viewportWidth,
          Math.max(closedViewportHeights.get(viewportWidth) ?? 0, viewportHeight),
        );
      }
      const closedViewportHeight = closedViewportHeights.get(viewportWidth);
      const keyboardVisible = Boolean(
        viewport
        && Math.abs(viewport.scale - 1) < 0.01
        && textInputFocused
        && closedViewportHeight
        && viewportHeight < closedViewportHeight * 0.75,
      );
      root.style.setProperty(
        SAFE_AREA_BOTTOM_PROPERTY,
        keyboardVisible ? "0px" : "env(safe-area-inset-bottom, 0px)",
      );
    };

    update();
    window.addEventListener("focusin", update);
    window.addEventListener("focusout", update);
    window.addEventListener("resize", update);
    viewport?.addEventListener("resize", update);
    return () => {
      window.removeEventListener("focusin", update);
      window.removeEventListener("focusout", update);
      window.removeEventListener("resize", update);
      viewport?.removeEventListener("resize", update);
      if (previousValue) root.style.setProperty(SAFE_AREA_BOTTOM_PROPERTY, previousValue, previousPriority);
      else root.style.removeProperty(SAFE_AREA_BOTTOM_PROPERTY);
    };
  }, []);
}

function threadIdFromPath(pathname: string, prefix: "thread" | "thread-replay" = "thread") {
  const match = new RegExp(`^/agent/${prefix}/([^/]+)/?$`, "u").exec(pathname);
  if (!match) return undefined;
  try {
    return decodeURIComponent(match[1]);
  } catch {
    return undefined;
  }
}

export default function WorkbenchBrowserApp({
  controller,
  runtime,
  rpc,
  workspace,
}: {
  controller: WorkbenchClientStateController;
  runtime: WorkbenchAppRuntimeClient;
  rpc?: WorkbenchAppRpcClient | null;
  workspace: WorkbenchWorkspaceClient;
}) {
  useWorkbenchSafeAreaBottom();
  const pathname = usePathname();
  // One stats owner for every surface: the stats view and thread feedback rows read through it.
  const [stats] = useState(() => new WorkbenchStatsStore(workspace));
  useEffect(() => () => stats.dispose(), [stats]);
  let content;
  const replayThreadId = threadIdFromPath(pathname, "thread-replay");
  if (pathname === "/agent/thread-lab") {
    content = <ThreadRenderLab />;
  } else if (replayThreadId) {
    content = <ThreadReplayPage threadId={replayThreadId} />;
  } else if (pathname === "/agent/thread" || pathname.startsWith("/agent/thread/")) {
    content = <AgentThreadViewer initialThreadId={threadIdFromPath(pathname)} />;
  } else {
    content = (
      <WorkbenchDragProvider>
      <WorkbenchSearchProvider>
      <WorkbenchComposerProfileRegistryProvider>
        <Workbench appRuntime={runtime} />
      </WorkbenchComposerProfileRegistryProvider>
      </WorkbenchSearchProvider>
      </WorkbenchDragProvider>
    );
  }
  return (
    <WorkbenchWorkspaceContext.Provider value={workspace}>
    <WorkbenchAppRpcContext.Provider value={rpc ?? null}>
      <WorkbenchClientStateProvider controller={controller}>
      <WorkbenchStatsProvider value={stats}>
        {content}
        <DelegatedTooltips />
      </WorkbenchStatsProvider>
      </WorkbenchClientStateProvider>
    </WorkbenchAppRpcContext.Provider>
    </WorkbenchWorkspaceContext.Provider>
  );
}
