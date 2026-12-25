/*
 * Exports:
 * - default WorkbenchContextMenuProvider: own, refresh, and render the active document context menu; an open thread-list
 *   menu holds sidebar placement so its row stays under it. On touch it locks scrolling under fired holds and lets a hold
 *   on a control show its rich hover card.
 */
"use client";

import { useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ROUTE_HREF_ATTRIBUTE } from "../../workbench/navigation/browser-navigation";
import { useOwnerDocument } from "../ui/owner-document";
import { readDelegatedTooltip, tooltipAnchorChain } from "../ui/tooltip-attributes";
import { contributeTouchPress, installTouchPressScrollLock, isTouchPressTaken } from "../ui/touch-press";
import WorkbenchClientContext from "./workbench-client-context";
import WorkbenchContextMenuContext, {
  type WorkbenchContextMenuController,
  type WorkbenchContextMenuDefinition,
  type WorkbenchContextMenuRequest,
} from "./WorkbenchContextMenuContext";
import WorkbenchContextMenuSurface from "./WorkbenchContextMenuSurface";

interface ActiveWorkbenchContextMenu extends WorkbenchContextMenuRequest {
  generation: number;
}

const HOVER_CARD_MENU: WorkbenchContextMenuDefinition = { id: "hover-card", items: [], label: "Details" };
const CONTROL_SELECTOR = `a,button,[role='button'],[role='link'],[${ROUTE_HREF_ATTRIBUTE}]`;

/**
 * The outermost rich hover card around a pressed control, which touch cannot hover. Plain text labels and anything in
 * running text or fields stay with the platform: holding there selects text or belongs to the control's own hold.
 */
function richTooltipAnchorOnControl(target: EventTarget | null) {
  if (!(target instanceof Element) || !target.closest(CONTROL_SELECTOR) || target.closest("input,textarea,[contenteditable='true']")) return null;
  return tooltipAnchorChain(target).find(anchor => typeof readDelegatedTooltip(anchor)?.content === "object") ?? null;
}

export default function WorkbenchContextMenuProvider ({ children }: { children: ReactNode }) {
  const owner = useOwnerDocument();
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

  useEffect(() => installTouchPressScrollLock(), []);
  useEffect(() => {
    const offerHoverCard = (event: PointerEvent) => {
      if (event.pointerType !== "touch" || isTouchPressTaken(event)) return;
      const anchor = richTooltipAnchorOnControl(event.target);
      if (!anchor) return;
      contributeTouchPress(event, {
        lift: anchor,
        menu: ({ lift, x, y }) => {
          openContextMenu({ lift, menu: HOVER_CARD_MENU, x, y });
          return true;
        },
      });
    };
    const view = owner.window();
    view.addEventListener("pointerdown", offerHoverCard);
    return () => view.removeEventListener("pointerdown", offerHoverCard);
  }, [openContextMenu, owner]);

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
          lift={activeContextMenu.lift}
          menu={activeContextMenu.menu}
          onClose={closeContextMenu}
          x={activeContextMenu.x}
          y={activeContextMenu.y}
        />
      ) : null}
    </WorkbenchContextMenuContext.Provider>
  );
}
