/*
 * Exports:
 * - LONG_PRESS_MS: how long a still finger holds before the hold fires, matching the platforms' own long press.
 * - TOUCH_SLOP_PX: how far a finger may drift and still count as still.
 * - LongPressState/LongPressEvent: one touch hold's lifecycle and the pointer facts that move it.
 * - transitionLongPress: decide whether a hold fires, cancels, or leaves its release click to swallow.
 */
export const LONG_PRESS_MS = 500;
export const TOUCH_SLOP_PX = 8;

export type LongPressState =
  | { kind: "idle" }
  | { kind: "pending"; pointerId: number; x: number; y: number }
  | { kind: "fired"; pointerId: number; x: number; y: number };

export type LongPressEvent =
  | { kind: "down"; pointerId: number; x: number; y: number; primary: boolean }
  | { kind: "move"; pointerId: number; x: number; y: number }
  | { kind: "elapsed" }
  | { kind: "up"; pointerId: number }
  | { kind: "cancel" };

export interface LongPressTransition {
  state: LongPressState;
  /** Where the hold fired, at most once per press. */
  fired: { x: number; y: number } | null;
  /** The press fired and lifted, so the click its release makes must not also activate the element. */
  swallowClick: boolean;
}

const IDLE: LongPressState = { kind: "idle" };

export function transitionLongPress(state: LongPressState, event: LongPressEvent): LongPressTransition {
  const result = (next: LongPressState, fired: LongPressTransition["fired"] = null, swallowClick = false) => ({ state: next, fired, swallowClick });
  switch (event.kind) {
    case "down":
      // A second finger means a pinch or a two-finger scroll, never a hold.
      if (state.kind !== "idle" || !event.primary) return result(IDLE);
      return result({ kind: "pending", pointerId: event.pointerId, x: event.x, y: event.y });
    case "move":
      if (state.kind !== "pending" || state.pointerId !== event.pointerId) return result(state);
      return Math.hypot(event.x - state.x, event.y - state.y) > TOUCH_SLOP_PX ? result(IDLE) : result(state);
    case "elapsed":
      if (state.kind !== "pending") return result(state);
      return result({ ...state, kind: "fired" }, { x: state.x, y: state.y });
    case "up":
      if (state.kind === "idle" || state.pointerId !== event.pointerId) return result(state);
      return result(IDLE, null, state.kind === "fired");
    case "cancel":
      return result(IDLE);
  }
}
