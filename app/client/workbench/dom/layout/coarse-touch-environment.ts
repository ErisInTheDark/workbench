/*
 * Exports:
 * - COARSE_TOUCH_MEDIA_QUERY: the primary input is a finger, not a hovering pointer; the `coarse-touch:` variant's query.
 * - isCoarseTouchEnvironment: whether it matches now, for event handlers.
 * - useCoarseTouchEnvironment: the same, re-rendering when it changes.
 */
"use client";

import { useSyncExternalStore } from "react";

export const COARSE_TOUCH_MEDIA_QUERY = "(hover: none) and (pointer: coarse)";

let mediaQueryList: MediaQueryList | null | undefined;

/** One list shared by every reader: hundreds of rows ask while rendering. */
function coarseTouchList() {
  if (mediaQueryList === undefined) {
    mediaQueryList = typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia(COARSE_TOUCH_MEDIA_QUERY) : null;
  }
  return mediaQueryList;
}

function subscribe(listener: () => void) {
  const list = coarseTouchList();
  if (!list) return () => {};
  list.addEventListener("change", listener);
  return () => { list.removeEventListener("change", listener); };
}

export function isCoarseTouchEnvironment() {
  return coarseTouchList()?.matches ?? false;
}

export function useCoarseTouchEnvironment() {
  return useSyncExternalStore(subscribe, isCoarseTouchEnvironment, () => false);
}
