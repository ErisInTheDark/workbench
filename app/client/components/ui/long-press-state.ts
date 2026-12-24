/*
 * Exports:
 * - LONG_PRESS_MS: how long a still finger holds before the hold fires, matching the platforms' own long press.
 * - TOUCH_SLOP_PX: how far a finger may drift and still count as still.
 * - LongPressState/LongPressEvent: one touch hold's lifecycle and the pointer facts that move it.
 * - LongPressDrag: what a fired, draggable press asks of its drag: start, follow, drop or cancel.
 * - transitionLongPress: decide whether a hold fires, turns into a drag, cancels, or leaves its release click to swallow.
 */
export const LONG_PRESS_MS = 500;
export const TOUCH_SLOP_PX = 8;

interface PressPoint {
  pointerId: number;
  x: number;
  y: number;
}

export type LongPressState =
  | { kind: "idle" }
  | ({ kind: "pending" } & PressPoint)
  | ({ kind: "fired"; draggable: boolean } & PressPoint)
  | { kind: "dragging"; pointerId: number };

export type LongPressEvent =
  | ({ kind: "down"; primary: boolean } & PressPoint)
  | ({ kind: "move" } & PressPoint)
  /** Whether the press can drag is known once everything around the pressed element has had its say. */
  | { kind: "elapsed"; draggable: boolean }
  | ({ kind: "up" } & PressPoint)
  | { kind: "cancel" };

export type LongPressDrag = { kind: "start" | "move" | "drop"; x: number; y: number } | { kind: "cancel" };

export interface LongPressTransition {
  state: LongPressState;
  /** Where the hold fired, at most once per press. */
  fired: { x: number; y: number } | null;
  /** The press fired and lifted, so the click its release makes must not also activate the element. */
  swallowClick: boolean;
  drag: LongPressDrag | null;
}

const IDLE: LongPressState = { kind: "idle" };

function moved(state: PressPoint, event: PressPoint) {
  return Math.hypot(event.x - state.x, event.y - state.y) > TOUCH_SLOP_PX;
}

export function transitionLongPress(state: LongPressState, event: LongPressEvent): LongPressTransition {
  const result = (
    next: LongPressState,
    { drag = null, fired = null, swallowClick = false }: Partial<Omit<LongPressTransition, "state">> = {},
  ): LongPressTransition => ({ state: next, fired, swallowClick, drag });
  switch (event.kind) {
    case "down":
      if (state.kind === "fired") return result(state);
      // A second finger means a pinch or a two-finger scroll, never a hold, and it ends a drag.
      if (state.kind === "dragging") return result(IDLE, { drag: { kind: "cancel" } });
      if (state.kind !== "idle" || !event.primary) return result(IDLE);
      return result({ kind: "pending", pointerId: event.pointerId, x: event.x, y: event.y });
    case "move":
      if (state.kind === "idle" || state.pointerId !== event.pointerId) return result(state);
      if (state.kind === "dragging") return result(state, { drag: { kind: "move", x: event.x, y: event.y } });
      if (!moved(state, event)) return result(state);
      if (state.kind === "pending") return result(IDLE);
      // A fired press that cannot drag keeps its menu open however the finger wanders.
      return state.draggable
        ? result({ kind: "dragging", pointerId: state.pointerId }, { drag: { kind: "start", x: event.x, y: event.y } })
        : result(state);
    case "elapsed":
      if (state.kind !== "pending") return result(state);
      return result({ ...state, kind: "fired", draggable: event.draggable }, { fired: { x: state.x, y: state.y } });
    case "up":
      if (state.kind === "idle" || state.pointerId !== event.pointerId) return result(state);
      if (state.kind === "dragging") return result(IDLE, { drag: { kind: "drop", x: event.x, y: event.y }, swallowClick: true });
      return result(IDLE, { swallowClick: state.kind === "fired" });
    case "cancel":
      return result(IDLE, state.kind === "dragging" ? { drag: { kind: "cancel" } } : {});
  }
}
