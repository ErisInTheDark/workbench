/*
 * Exports:
 * - default useStickyTopBelowChrome: the sticky top offset that keeps a view's toolbar just below the sticky chrome above
 *   it in its scroll container (the shell header, or the dock's tab row), tucked under the chrome's bottom fade.
 */
"use client";

import { useLayoutEffect, useRef, useState } from "react";
import { WORKBENCH_STICKY_CHROME_ATTRIBUTE } from "../../../workbench/workbench-dom";

/** The toolbar tucks under the chrome's bottom padding, which is only its fade. */
const CHROME_FADE_OVERLAP_PX = 12;

/** Sticky chrome that sits above an element in its scroll container, such as the main pane's tab strip. */
function findStickyChromeAbove(element: HTMLElement) {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    for (let sibling = node.previousElementSibling; sibling; sibling = sibling.previousElementSibling) {
      if (sibling instanceof HTMLElement && sibling.hasAttribute(WORKBENCH_STICKY_CHROME_ATTRIBUTE)) return sibling;
    }
  }
  return null;
}

export default function useStickyTopBelowChrome(enabled: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const [top, setTop] = useState(0);

  useLayoutEffect(() => {
    const element = ref.current;
    const chrome = enabled && element ? findStickyChromeAbove(element) : null;
    if (!chrome) return;
    // Chrome may itself stick below other chrome, so the toolbar sits below wherever that chrome sticks.
    const update = () => setTop(Math.max(0, (parseFloat(getComputedStyle(chrome).top) || 0) + chrome.offsetHeight - CHROME_FADE_OVERLAP_PX));
    update();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(chrome);
    return () => observer?.disconnect();
  }, [enabled]);

  return { ref, top };
}
