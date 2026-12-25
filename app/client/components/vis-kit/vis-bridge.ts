/*
 * Exports:
 * - VisBridge: the `window.wb` object Workbench injects into every vis frame.
 * - isAgentCheck: whether this render is an agent's headless check rather than the user's card.
 * - visFocus: the story an agent's sheet frame draws alone, or null.
 * - visReferenceDragProps: pointer props making a story or question title draggable into the thread's text fields.
 * - useVisState: state the user sets in a vis, synced by id: it survives the agent's edits and `wb vis read` returns it.
 */
import type { PointerEvent as ReactPointerEvent } from "react";
import type { VisReference } from "workbench-shared/workbench/vis/vis-contract";
import type { VisAudience } from "workbench-shared/workbench/vis/vis-frame";
import { useControlState, type ControlStateStore } from "../ui/control-state";

export interface VisBridge {
  /** The file's synced control state; `set` only reaches Workbench while the user has the vis focused or points at it. */
  state: ControlStateStore;
  /** `agent` in the agent's headless checks, which may show more than the user's card does. */
  audience: VisAudience;
  /** The one story an agent's sheet frame draws, by id; null everywhere else. */
  focus: string | null;
  /** Sets what answers a check page's grade request; without one the page reports none. */
  grader(grade: (() => Promise<unknown>) | null): void;
  /** Called on pointerdown: once the pointer moves, the user drags this story or question into the thread's text fields. */
  dragReference(event: PointerEvent, reference: VisReference & { label: string }): void;
  /** Runs once the frame has grown to the page's height; at once outside a height-following frame. */
  whenSized(run: () => void): void;
}

/** Pointerdown props making a story or question title draggable into the thread's text fields; inert outside a vis. */
export function visReferenceDragProps(reference: VisReference & { label: string }) {
  return {
    onPointerDown: (event: ReactPointerEvent) => { window.wb?.dragReference(event.nativeEvent, reference); },
  };
}

declare global {
  interface Window {
    wb?: VisBridge;
  }
}

export function isAgentCheck() {
  return typeof window !== "undefined" && window.wb?.audience === "agent";
}

export function visFocus() {
  return typeof window === "undefined" ? null : window.wb?.focus ?? null;
}

/** Like `useState`, keyed by a control id; outside a vis it is ordinary local state. Rename the id only to reset it. */
export function useVisState<Value>(id: string, initial: Value) {
  const [value, set] = useControlState(id, initial);
  return [value, set] as const;
}
