/*
 * Exports:
 * - default WorkbenchContextMenuProvider: own, refresh, and render the active document context menu; an open thread-list
 *   menu holds sidebar placement so its row stays under it.
 */
"use client";

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import WorkbenchClientContext from "./workbench-client-context";
import WorkbenchContextMenuContext, {
  type WorkbenchContextMenuController,
  type WorkbenchContextMenuRequest,
} from "./WorkbenchContextMenuContext";
import WorkbenchContextMenuSurface from "./WorkbenchContextMenuSurface";

interface ActiveWorkbenchContextMenu extends WorkbenchContextMenuRequest {
  generation: number;
}

export default function WorkbenchContextMenuProvider ({ children }: { children: ReactNode }) {
  const generationRef = useRef(0);
  const [activeContextMenu, setActiveContextMenu] = useState<ActiveWorkbenchContextMenu | null>(null);
  const sidebar = useContext(WorkbenchClientContext)?.mounted?.threadSidebar ?? null;
  const holdsThreadList = activeContextMenu?.menu.placementScope === "thread-list";

  useEffect(() => {
    if (!holdsThreadList || !sidebar?.setHold) return;
    sidebar.setHold("menu", true);
    return () => sidebar.setHold?.("menu", false);
  }, [holdsThreadList, sidebar]);

  const closeContextMenu = useCallback(() => {
    setActiveContextMenu(null);
  }, []);

  const openContextMenu = useCallback((request: WorkbenchContextMenuRequest) => {
    generationRef.current += 1;
    setActiveContextMenu({
      ...request,
      generation: generationRef.current,
    });
  }, []);

  const refreshContextMenu = useCallback((menu: WorkbenchContextMenuRequest["menu"]) => {
    setActiveContextMenu((current) => {
      if (!current || current.menu.id !== menu.id || current.menu === menu) return current;
      return { ...current, menu };
    });
  }, []);

  const controller = useMemo<WorkbenchContextMenuController>(() => ({
    closeContextMenu,
    openContextMenu,
    refreshContextMenu,
  }), [closeContextMenu, openContextMenu, refreshContextMenu]);

  return (
    <WorkbenchContextMenuContext.Provider value={controller}>
      {children}
      {activeContextMenu ? (
        <WorkbenchContextMenuSurface
          generation={activeContextMenu.generation}
          menu={activeContextMenu.menu}
          onClose={closeContextMenu}
          x={activeContextMenu.x}
          y={activeContextMenu.y}
        />
      ) : null}
    </WorkbenchContextMenuContext.Provider>
  );
}
