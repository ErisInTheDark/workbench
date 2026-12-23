/*
 * Exports:
 * - ContextMenuOpening: where a menu was asked for (pointer, hold, or the tapped control).
 * - ContextMenuCapabilityMenuFactory: callback used to build a context menu on demand.
 * - default ContextMenuCapability: open and refresh a child's document context menu from a secondary click or a touch hold,
 *   or on coarse touch from a tap when `tapOpens`.
 */
"use client";

import { useContext, useEffect, type MouseEvent, type ReactNode } from "react";

import { useCoarseTouchEnvironment } from "../../workbench/dom/layout/coarse-touch-environment";
import useLongPress from "../ui/use-long-press";
import WorkbenchContextMenuContext, { type WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";

export interface ContextMenuOpening {
  x: number;
  y: number;
}

export type ContextMenuCapabilityMenuFactory = (opening: ContextMenuOpening) => WorkbenchContextMenuDefinition | null;

export default function ContextMenuCapability ({
  children,
  disabled = false,
  menu,
  tapOpens = false,
}: {
  children: ReactNode;
  disabled?: boolean;
  menu: WorkbenchContextMenuDefinition | ContextMenuCapabilityMenuFactory | null;
  /** On coarse touch a tap opens the menu instead of activating the child: its action holds to confirm or must not fire on a tap. */
  tapOpens?: boolean;
}) {
  // Rows also render outside the menu provider (search previews, mockups); there they simply offer no menu.
  const menus = useContext(WorkbenchContextMenuContext);
  const coarseTouch = useCoarseTouchEnvironment();
  const enabled = !disabled && Boolean(menu) && Boolean(menus);
  const tapping = enabled && tapOpens && coarseTouch;

  useEffect(() => {
    if (menu && typeof menu !== "function") menus?.refreshContextMenu(menu);
  }, [menu, menus]);

  const open = (opening: ContextMenuOpening) => {
    if (!enabled || !menu || !menus) return false;
    const definition = typeof menu === "function" ? menu(opening) : menu;
    if (!definition?.items.length) return false;
    menus.openContextMenu({ menu: definition, ...opening });
    return true;
  };
  const hold = useLongPress(open, !enabled);

  return (
    <span
      // iOS will not edit fields under an unselectable ancestor, so fields inside (a rename) opt back in.
      className={`
        contents
        ${enabled ? "coarse-touch:(select-none touch-callout-none [&_:is(input,textarea,[contenteditable=true])]:select-text)" : ""}
      `}
      onPointerDown={hold.onPointerDown}
      onPointerMove={hold.onPointerMove}
      onPointerUp={hold.onPointerUp}
      onPointerCancel={hold.onPointerCancel}
      // Taken before the child sees the press, so a hold-to-confirm child never starts filling under a tap that opens its menu.
      onPointerDownCapture={tapping ? (event) => { if (event.pointerType !== "mouse") event.preventDefault(); } : undefined}
      onClickCapture={(event: MouseEvent<HTMLSpanElement>) => {
        hold.onClickCapture(event);
        if (!tapping || event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        open({ x: event.clientX, y: event.clientY });
      }}
      onContextMenu={(event) => {
        hold.onContextMenu(event);
        if (event.defaultPrevented) return;
        if (open({ x: event.clientX, y: event.clientY })) {
          event.preventDefault();
          event.stopPropagation();
        }
      }}
    >
      {children}
    </span>
  );
}
