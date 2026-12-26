/*
 * Exports:
 * - VisBridge: the `window.wb` object Workbench injects into every vis frame.
 * - isAgentCheck: whether this render is an agent's headless check rather than the user's card.
 * - visFocus: the story an agent's sheet frame draws alone, or null.
 * - visReferenceDragProps: pointer props making a story or question title draggable into the thread's text fields.
 * - VisPreviewContext: names the preview content below it, where vis files may not keep synced state.
 * - useVisState: state the user sets in a vis, synced by id: it survives the agent's edits and `wb vis read` returns it;
 *   called inside preview content, it reports that to the agent's checks.
 */
import { createContext, useContext, useEffect, type PointerEvent as ReactPointerEvent } from "react";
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
  /** Tells the agent's checks about a problem in the page, such as state kept where it may not live. */
  report(message: string): void;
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

/**
 * Names the preview content below it (a story's preview, an option's preview), where vis files may not keep synced
 * state; null outside any.
 */
export const VisPreviewContext = createContext<string | null>(null);

/**
 * Like `useState`, keyed by a control id; outside a vis it is ordinary local state. Rename the id only to reset it.
 * Never inside preview content: previews mount and unmount with the user's picks, and a read drops state the full page
 * never reads, so the page reports it to the agent's checks instead. The kit's own controls use `useControlState`.
 */
export function useVisState<Value>(id: string, initial: Value) {
  const preview = useContext(VisPreviewContext);
  useEffect(() => {
    if (preview !== null) window.wb?.report(`useVisState(${JSON.stringify(id)}) runs inside ${preview}. Synced state must live outside previews: call it where the Story is rendered and pass it in.`);
  }, [id, preview]);
  const [value, set] = useControlState(id, initial);
  return [value, set] as const;
}
