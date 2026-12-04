/*
 * Exports:
 * - default useThreadJump: take the reader of the nearest thread viewport to a transcript item, loaded or not:
 *   `const jump = useThreadJump(); jump({ itemId })`. Members: `target` the item being travelled to; `loader` binds how the shown thread loads unloaded targets.
 */
"use client";

import { useCallback, useEffect, useSyncExternalStore } from "react";

import { useThreadScrollViewportContext } from "../thread-scroll-viewport-context";
import type { ThreadJumpLoader, ThreadJumpTarget } from "./ThreadJumpController";

const noSubscription = () => () => {};
const nothing = () => null;

export default function useThreadJump() {
  const jumps = useThreadScrollViewportContext().jumps;
  return useCallback((target: ThreadJumpTarget) => jumps?.request(target), [jumps]);
}

useThreadJump.target = function useThreadJumpTarget() {
  const jumps = useThreadScrollViewportContext().jumps;
  return useSyncExternalStore(jumps?.subscribe ?? noSubscription, jumps?.getTarget ?? nothing, nothing);
};

/** `loader` must keep its identity while the same thread is shown. */
useThreadJump.loader = function useThreadJumpLoader(loader: ThreadJumpLoader | null) {
  const jumps = useThreadScrollViewportContext().jumps;
  useEffect(() => loader ? jumps?.bind(loader) : undefined, [jumps, loader]);
};
