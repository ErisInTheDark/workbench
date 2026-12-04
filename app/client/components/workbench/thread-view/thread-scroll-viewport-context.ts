/*
 * Exports:
 * - ThreadScrollViewportContextValue/ThreadScrollViewportContext: nearest viewport, content visibility, progressive-window, reader-movement and end controls (including revealing the end), the jump owner with revealing and flying to content, the stationary overlay host, entry motion, and activity-run open state.
 * - ThreadFlightFrame: one frame of a flight's speed and veil.
 * - useThreadScrollViewportContext: read the nearest viewport boundary without host prop drilling.
 * - ThreadEntryMotion: apply one admitted entry's motion state to caller-owned markup.
 */

import { createContext, useContext, useLayoutEffect, useRef, type ReactNode } from "react";
import type ThreadEntryMotionController from "./ThreadEntryMotionController";
import type ThreadActivityRunController from "./ThreadActivityRunController";
import type ThreadJumpController from "./jump/ThreadJumpController";
import type {
  ThreadContentVisibility,
  ThreadContentVisibilityRange,
} from "./ThreadViewportVisibilityController";

export interface ThreadFlightFrame {
  /** Scroll speed in pixels per second; negative heads up the thread. */
  readonly velocity: number;
  /** From 0, the transcript in plain sight, to 1, fully hidden. */
  readonly veil: number;
}

export interface ThreadScrollViewportContextValue {
  readonly entryMotion: ThreadEntryMotionController | null;
  readonly activityRuns: ThreadActivityRunController | null;
  /** Where the viewport's reader is being taken; null outside a scroll viewport. */
  readonly jumps: ThreadJumpController | null;
  /** The stationary layer over the visible viewport, for chrome portalled into it; null until mounted. */
  readonly overlayHost: HTMLElement | null;
  readonly progressiveWindowing: boolean;
  /** First revealed chunk key per progressive window identity, so a windowed remount restores its measured height. */
  readonly progressiveWindowStarts: Map<string, string> | null;
  readonly getViewport: () => HTMLDivElement | null;
  /** Put the reader back after a commit changed layout, now; call before reading geometry in a layout effect. */
  readonly reconcileLayout: () => void;
  readonly observeContent: (
    element: HTMLElement,
    listener: (state: ThreadContentVisibility) => void,
    range?: ThreadContentVisibilityRange,
  ) => () => void;
  readonly setEndTarget: (target: HTMLElement | null) => void;
  /** Glide the reader to the end and follow it, docking end chrome such as the compact control. */
  readonly revealEnd: () => void;
  /**
   * Bring content near the top of the viewport and stop following the end: gliding, resolved once it lands or the
   * reader takes over, or at once. `locate` is asked each frame, since the transcript redraws content as it nears.
   */
  readonly revealContent: (locate: () => HTMLElement | null, motion: "glide" | "instant") => Promise<void>;
  /**
   * Travel to content that is still arriving, or to the thread's `"end"`, as one scroll: speed away from here, skip ahead unseen once it has
   * arrived, then slow down into it. Each frame reports the scroll speed and how hidden the transcript should be;
   * the last one reports rest. Resolved on landing, when nothing arrives, or when the reader takes over.
   */
  readonly flyToContent: (
    arrive: () => Promise<(() => HTMLElement | "end" | null) | null>,
    direction: "up" | "down",
    onFrame: (frame: ThreadFlightFrame) => void,
  ) => Promise<void>;
  readonly onBottomReattached: (listener: () => void) => () => void;
  /** Notified after every scroll and every corrected layout change, so reach checks never wait on a threshold crossing. */
  readonly onReaderMoved: (listener: () => void) => () => void;
}

const DEFAULT_THREAD_SCROLL_VIEWPORT_CONTEXT: ThreadScrollViewportContextValue = {
  entryMotion: null,
  activityRuns: null,
  jumps: null,
  overlayHost: null,
  progressiveWindowing: false,
  progressiveWindowStarts: null,
  getViewport: () => null,
  reconcileLayout: () => {},
  observeContent: () => () => {},
  setEndTarget: () => {},
  revealEnd: () => {},
  revealContent: () => Promise.resolve(),
  flyToContent: () => Promise.resolve(),
  onBottomReattached: () => () => {},
  onReaderMoved: () => () => {},
};

export const ThreadScrollViewportContext = createContext<ThreadScrollViewportContextValue>(
  DEFAULT_THREAD_SCROLL_VIEWPORT_CONTEXT,
);

export function useThreadScrollViewportContext() {
  return useContext(ThreadScrollViewportContext);
}

export function ThreadEntryMotion({
  children,
  enabled,
  identity,
}: {
  children: (animate: boolean) => ReactNode;
  enabled: boolean;
  identity: string;
}) {
  const controller = useThreadScrollViewportContext().entryMotion;
  const animateRef = useRef(false);
  if (!animateRef.current && enabled && controller?.shouldAnimate(identity)) {
    animateRef.current = true;
  }
  useLayoutEffect(() => {
    if (animateRef.current) controller?.commit(identity);
  }, [controller, identity]);
  return children(animateRef.current);
}
