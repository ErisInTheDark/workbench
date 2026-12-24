/*
 * Exports:
 * - SPRING_LOAD_MS: how long a drag rests over a spring-loaded target before it opens.
 * - SpringLoadState/SpringLoadEvent: which target a drag is resting on, which one it last opened, and what moves them.
 * - IDLE_SPRING_LOAD: no target rested on or opened.
 * - transitionSpringLoad: decide when the rested-on target opens and when its dwell timer starts or stops.
 */
export const SPRING_LOAD_MS = 700;

export interface SpringLoadState<T> {
  armed: T | null;
  /** Opened and still under the drag; it waits for the drag to leave before it can open again. */
  opened: T | null;
}

export type SpringLoadEvent<T> = { kind: "over"; target: T | null } | { kind: "elapsed" } | { kind: "end" };

export interface SpringLoadTransition<T> {
  open: T | null;
  state: SpringLoadState<T>;
  timer: "start" | "stop" | null;
}

export const IDLE_SPRING_LOAD: SpringLoadState<never> = { armed: null, opened: null };

export function transitionSpringLoad<T>(state: SpringLoadState<T>, event: SpringLoadEvent<T>): SpringLoadTransition<T> {
  const stop = state.armed === null ? null : "stop";
  switch (event.kind) {
    case "over": {
      const { target } = event;
      if (target !== null && target === state.armed) return { open: null, state, timer: null };
      const opened = target === state.opened ? state.opened : null;
      if (target === null || target === opened) return { open: null, state: { armed: null, opened }, timer: stop };
      return { open: null, state: { armed: target, opened }, timer: "start" };
    }
    case "elapsed":
      if (state.armed === null) return { open: null, state, timer: null };
      return { open: state.armed, state: { armed: null, opened: state.armed }, timer: null };
    case "end":
      return { open: null, state: IDLE_SPRING_LOAD, timer: stop };
  }
}
