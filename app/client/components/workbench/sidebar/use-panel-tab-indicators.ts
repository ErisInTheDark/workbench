/*
 * Exports:
 * - panelTabIndicatorClassName: the look of a footer pill indicator: an underline at the screen's bottom edge under a
 *   glow rising over the pill.
 * - default usePanelTabIndicators: place the picked pill's indicator and a fainter one under the hovered pill, each
 *   one element sliding between pills. Put `footer` on the positioned footer reaching the screen's bottom edge,
 *   `picked`/`hovered` on its two indicators, and the pointer handlers on the footer.
 */
"use client";

import { useCallback, useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { SIDEBAR_PANEL_TAB_ATTRIBUTE, SIDEBAR_PANELS, type WorkbenchSidebarPanel } from "./sidebar-panel";

export const panelTabIndicatorClassName = `
  pointer-events-none absolute left-0 top-0 z-10 border-b-[3px] border-accent
  bg-linear-to-t from-accent/15 to-transparent
  transition-[translate,width,height,opacity] duration-surface ease-surface
  data-[shown=false]:opacity-0 motion-reduce:transition-none
`;

/**
 * Cover `panel`'s pill from its top down to the footer's bottom edge, or fade out without one. A marker that was hidden
 * lands where it shows and fades in; a shown one slides.
 */
function place(footer: HTMLElement | null, marker: HTMLElement | null, panel: WorkbenchSidebarPanel | null) {
  if (!footer || !marker) return;
  const tab = panel ? footer.querySelector<HTMLElement>(`[${SIDEBAR_PANEL_TAB_ATTRIBUTE}="${panel}"]`) : null;
  if (!tab) {
    marker.dataset.shown = "false";
    return;
  }
  const landing = marker.dataset.shown !== "true";
  if (landing) marker.style.transitionProperty = "opacity";
  const origin = footer.getBoundingClientRect();
  const box = tab.getBoundingClientRect();
  Object.assign(marker.style, {
    translate: `${box.left - origin.left}px ${box.top - origin.top}px`,
    width: `${box.width}px`,
    height: `${origin.bottom - box.top}px`,
  });
  if (landing) {
    marker.getBoundingClientRect();
    marker.style.transitionProperty = "";
  }
  marker.dataset.shown = "true";
}

function tabUnder(target: EventTarget) {
  const value = target instanceof Element
    ? target.closest(`[${SIDEBAR_PANEL_TAB_ATTRIBUTE}]`)?.getAttribute(SIDEBAR_PANEL_TAB_ATTRIBUTE) : null;
  return SIDEBAR_PANELS.find(panel => panel === value) ?? null;
}

export default function usePanelTabIndicators(panel: WorkbenchSidebarPanel) {
  const footer = useRef<HTMLElement | null>(null);
  const picked = useRef<HTMLSpanElement | null>(null);
  const hovered = useRef<HTMLSpanElement | null>(null);
  const [hover, setHover] = useState<WorkbenchSidebarPanel | null>(null);
  const placeAll = useCallback(() => {
    place(footer.current, picked.current, panel);
    place(footer.current, hovered.current, hover === panel ? null : hover);
  }, [hover, panel]);
  useLayoutEffect(placeAll);
  // Pills resize without the footer rendering (the reload pill grows a segment), so sizes re-place too.
  useEffect(() => {
    const element = footer.current;
    if (!element || typeof ResizeObserver !== "function") return;
    const observer = new ResizeObserver(placeAll);
    observer.observe(element);
    for (const tab of element.querySelectorAll(`[${SIDEBAR_PANEL_TAB_ATTRIBUTE}]`)) observer.observe(tab);
    return () => observer.disconnect();
  });
  return {
    footer, picked, hovered,
    onPointerMove: (event: PointerEvent) => {
      if (event.pointerType !== "touch") setHover(tabUnder(event.target));
    },
    onPointerLeave: () => setHover(null),
  };
}
