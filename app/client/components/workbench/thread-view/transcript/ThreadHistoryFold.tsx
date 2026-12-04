/*
 * Exports:
 * - default ThreadHistoryFold: the blank stretch of scroll space where a transcript's unloaded rows belong, each with
 *   its share of room. A reader resting inside it loads the history at that place, so it fills in wherever they go.
 */
"use client";

import { useEffect, useRef } from "react";

import useThreadJump from "../jump/use-thread-jump";
import { useThreadScrollViewportContext } from "../thread-scroll-viewport-context";
import { readThreadHistoryFoldPlace, THREAD_HISTORY_FOLD_ATTRIBUTE } from "./thread-history-fold-place";

/** Room kept for one unloaded transcript row. */
const ROW_ROOM_PX = 72;
/** A reader passing through loads nothing; one who stays this long does. */
const REST_MS = 140;

export default function ThreadHistoryFold({ newerEdgePaged = false, onLoad, rows }: {
  /** Older-history paging continues the loaded stretch below while the bottom edge is on screen, so it loads nothing then. */
  newerEdgePaged?: boolean;
  /** Load history at a place in the stretch, from 0 at its top (continuing what is loaded above) to 1 at its bottom. */
  onLoad: (place: number) => Promise<void> | void;
  /** Unloaded transcript rows this stretch holds room for. */
  rows: number;
}) {
  const viewportContext = useThreadScrollViewportContext();
  const jumping = useThreadJump.target() !== null;
  const element = useRef<HTMLDivElement>(null);
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;

  useEffect(() => {
    const viewport = viewportContext.getViewport();
    const fold = element.current;
    // A jump flying past must not fill the history it skips; it loads its own destination.
    if (!viewport || !fold || jumping) return;
    let busy = false;
    let rest = 0;
    const load = () => {
      const bounds = viewport.getBoundingClientRect();
      const rect = fold.getBoundingClientRect();
      if (busy || rect.height <= 0 || rect.bottom <= bounds.top || rect.top >= bounds.bottom) return;
      const place = readThreadHistoryFoldPlace(rect, bounds);
      // With its edge on screen, the older-history trigger just below it is too, and loads.
      if (place === 1 && newerEdgePaged && rect.bottom <= bounds.bottom) return;
      busy = true;
      void Promise.resolve(onLoadRef.current(place)).finally(() => { busy = false; });
    };
    const moved = () => {
      window.clearTimeout(rest);
      rest = window.setTimeout(load, REST_MS);
    };
    moved();
    const stop = viewportContext.onReaderMoved(moved);
    return () => {
      window.clearTimeout(rest);
      stop();
    };
  }, [jumping, newerEdgePaged, viewportContext]);

  return (
    <div
      ref={element}
      role="separator"
      aria-label={`${rows} ${rows === 1 ? "row" : "rows"} of history not loaded`}
      {...{ [THREAD_HISTORY_FOLD_ATTRIBUTE]: "true" }}
      style={{ height: rows * ROW_ROOM_PX }}
    />
  );
}
