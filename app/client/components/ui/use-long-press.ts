/*
 * Exports:
 * - LongPressHandlers: the element events a touch hold listens to, spreadable or callable from an owner's own handlers.
 * - default useLongPress: fire once when a touch press holds still for LONG_PRESS_MS, swallowing the click its release makes
 *   and the browser's own touch context menu. Mouse and pen presses are left alone; their secondary click is the menu's way in.
 */
"use client";

import { useEffect, useRef, type MouseEvent, type PointerEvent } from "react";

import { LONG_PRESS_MS, transitionLongPress, type LongPressEvent, type LongPressState } from "./long-press-state";

export interface LongPressHandlers {
  onClickCapture: (event: MouseEvent<Element>) => void;
  onContextMenu: (event: MouseEvent<Element>) => void;
  onPointerCancel: (event: PointerEvent<Element>) => void;
  onPointerDown: (event: PointerEvent<Element>) => void;
  onPointerMove: (event: PointerEvent<Element>) => void;
  onPointerUp: (event: PointerEvent<Element>) => void;
}

/** The innermost hold surface takes a press; ones around it leave it alone. */
const claimedPresses = new WeakSet<Event>();

function isTouch(event: { nativeEvent: Event }) {
  return (event.nativeEvent as Partial<globalThis.PointerEvent>).pointerType === "touch";
}

export default function useLongPress(onLongPress: (point: { x: number; y: number }) => void, disabled = false): LongPressHandlers {
  const state = useRef<LongPressState>({ kind: "idle" });
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const swallowClick = useRef(false);
  const fire = useRef(onLongPress);
  useEffect(() => { fire.current = onLongPress; });

  const clearTimer = () => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  };

  function dispatch(event: LongPressEvent) {
    const result = transitionLongPress(state.current, event);
    const wasPending = state.current.kind === "pending";
    state.current = result.state;
    if (result.swallowClick) swallowClick.current = true;
    if (wasPending && result.state.kind !== "pending") clearTimer();
    if (!wasPending && result.state.kind === "pending") {
      clearTimer();
      timer.current = setTimeout(() => dispatch({ kind: "elapsed" }), LONG_PRESS_MS);
    }
    if (result.fired) {
      if ("vibrate" in navigator) navigator.vibrate(8);
      fire.current(result.fired);
    }
  }

  useEffect(() => clearTimer, []);
  useEffect(() => { if (disabled) dispatch({ kind: "cancel" }); }, [disabled]);

  return {
    onPointerDown: (event) => {
      swallowClick.current = false;
      if (disabled || event.pointerType !== "touch" || claimedPresses.has(event.nativeEvent)) return;
      claimedPresses.add(event.nativeEvent);
      dispatch({ kind: "down", pointerId: event.pointerId, x: event.clientX, y: event.clientY, primary: event.isPrimary });
    },
    onPointerMove: (event) => {
      if (event.pointerType === "touch") dispatch({ kind: "move", pointerId: event.pointerId, x: event.clientX, y: event.clientY });
    },
    onPointerUp: (event) => {
      if (event.pointerType === "touch") dispatch({ kind: "up", pointerId: event.pointerId });
    },
    onPointerCancel: () => dispatch({ kind: "cancel" }),
    onClickCapture: (event) => {
      if (!swallowClick.current) return;
      swallowClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
    // Android raises its own context menu (or text selection) for a touch hold; whichever timer ends first fires, once.
    onContextMenu: (event) => {
      if (disabled || (!isTouch(event) && state.current.kind === "idle")) return;
      event.preventDefault();
      event.stopPropagation();
      if (state.current.kind === "pending") dispatch({ kind: "elapsed" });
    },
  };
}
