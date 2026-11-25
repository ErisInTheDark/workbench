/*
 * Exports:
 * - default useSidebarPointerHold: pointer handlers for the sidebar's root, so a mouse or pen moving over it holds thread
 *   placement against changes the user did not cause, until it leaves or rests for SIDEBAR_HOLD_IDLE_MS.
 */
"use client";

import { useCallback, useContext, useEffect, useRef, type PointerEvent } from "react";
import WorkbenchClientContext from "../workbench-client-context";
import { sidebarPointerHold } from "./sidebar-hold";

export default function useSidebarPointerHold() {
  const sidebar = useContext(WorkbenchClientContext)?.mounted?.threadSidebar ?? null;
  const pointer = useRef<{ inside: boolean; lastMoveAt: number | null }>({ inside: false, lastMoveAt: null });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const apply = useCallback(() => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    const hold = sidebarPointerHold({ ...pointer.current, now: performance.now() });
    sidebar?.setHold?.("pointer", hold.held);
    if (hold.releaseInMs !== null) timer.current = setTimeout(apply, hold.releaseInMs);
  }, [sidebar]);

  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = null;
    sidebar?.setHold?.("pointer", false);
  }, [sidebar]);

  const moved = useCallback((event: PointerEvent) => {
    if (event.pointerType === "touch") return;
    pointer.current = { inside: true, lastMoveAt: performance.now() };
    // A pending release re-reads the latest move when it fires, so moves only start a hold.
    if (!timer.current) apply();
  }, [apply]);
  const left = useCallback(() => {
    pointer.current = { inside: false, lastMoveAt: null };
    apply();
  }, [apply]);

  return { onPointerEnter: moved, onPointerMove: moved, onPointerLeave: left };
}
