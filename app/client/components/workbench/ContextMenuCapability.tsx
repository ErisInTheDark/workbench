/*
 * Exports:
 * - ContextMenuOpening: where a menu was asked for (pointer, hold, or the tapped control).
 * - ContextMenuCapabilityMenuFactory: callback used to build a context menu on demand.
 * - default ContextMenuCapability: open and refresh a child's document context menu from a secondary click or a touch hold
 *   (which lifts the held child into the sheet), or on coarse touch from a tap when `tapOpens`.
 */
"use client";

import { useContext, useEffect, type MouseEvent, type ReactNode, type RefObject } from "react";

import { useCoarseTouchEnvironment } from "../../workbench/dom/layout/coarse-touch-environment";
import { contributeTouchPress, liftedElementIn, type TouchPressLift } from "../ui/touch-press";
import WorkbenchContextMenuContext, { type WorkbenchContextMenuDefinition } from "./WorkbenchContextMenuContext";

export interface ContextMenuOpening {
  x: number;
  y: number;
}

export type ContextMenuCapabilityMenuFactory = (opening: ContextMenuOpening) => WorkbenchContextMenuDefinition | null;

export default function ContextMenuCapability ({
  children,
  disabled = false,
  lift,
  menu,
  tapOpens = false,
}: {
  children: ReactNode;
  disabled?: boolean;
  /** What a hold raises when the child is only an overlay over it (a row's link); defaults to the held child. */
  lift?: RefObject<Element | null>;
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

  const open = (opening: ContextMenuOpening, lift: TouchPressLift | null = null) => {
    if (!enabled || !menu || !menus) return false;
    const definition = typeof menu === "function" ? menu(opening) : menu;
    if (!definition?.items.length) return false;
    menus.openContextMenu({ lift, menu: definition, ...opening });
    return true;
  };

  return (
    <span
      // iOS will not edit fields under an unselectable ancestor, so fields inside (a rename) opt back in.
      className={`
        contents
        ${enabled ? "coarse-touch:(select-none touch-callout-none [&_:is(input,textarea,[contenteditable=true])]:select-text)" : ""}
      `}
      onPointerDown={(event) => {
        if (!enabled) return;
        contributeTouchPress(event.nativeEvent, {
          closeMenu: menus?.closeContextMenu,
          lift: lift?.current ?? liftedElementIn(event.currentTarget, event.target),
          menu: ({ lift, x, y }) => open({ x, y }, lift),
        });
      }}
      // Taken before the child sees the press, so a hold-to-confirm child never starts filling under a tap that opens its menu.
      onPointerDownCapture={tapping ? (event) => { if (event.pointerType !== "mouse") event.preventDefault(); } : undefined}
      onClickCapture={tapping ? (event: MouseEvent<HTMLSpanElement>) => {
        if (event.defaultPrevented) return;
        event.preventDefault();
        event.stopPropagation();
        open({ x: event.clientX, y: event.clientY });
      } : undefined}
      onContextMenu={(event) => {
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
