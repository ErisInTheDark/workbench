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

type Placement = Pick<CSSStyleDeclaration, "height" | "translate" | "width"> | null;

/** Where a marker covers `panel`'s pill, from its top down to the footer's bottom edge; null without one. */
function measure(footer: HTMLElement, panel: WorkbenchSidebarPanel | null): Placement {
  const tab = panel ? footer.querySelector<HTMLElement>(`[${SIDEBAR_PANEL_TAB_ATTRIBUTE}="${panel}"]`) : null;
  if (!tab) return null;
  const origin = footer.getBoundingClientRect();
  const box = tab.getBoundingClientRect();
  return {
    translate: `${box.left - origin.left}px ${box.top - origin.top}px`,
    width: `${box.width}px`,
    height: `${origin.bottom - box.top}px`,
  };
}

/** Show a marker at `placement`, or fade it out without one. A hidden marker lands there and fades in; a shown one slides. */
function place(marker: HTMLElement | null, placement: Placement) {
  if (!marker) return;
  if (!placement) {
    marker.dataset.shown = "false";
    return;
  }
  const landing = marker.dataset.shown !== "true";
  if (landing) marker.style.transitionProperty = "opacity";
  Object.assign(marker.style, placement);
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
  // Both boxes are read before either marker moves, so placing one never forces layout for the other.
  const placeAll = useCallback(() => {
    const element = footer.current;
    if (!element) return;
    const pickedAt = measure(element, panel);
    const hoveredAt = measure(element, hover === panel ? null : hover);
    place(picked.current, pickedAt);
    place(hovered.current, hoveredAt);
  }, [hover, panel]);
  useLayoutEffect(placeAll, [placeAll]);
  // Pills move or resize without the pick changing (the reload pill grows a segment, a count widens one), so sizes
  // re-place too. One observer lives as long as the footer; pills join it as they mount.
  const latestPlaceAll = useRef(placeAll);
  latestPlaceAll.current = placeAll;
  const observed = useRef<{ observer: ResizeObserver; targets: WeakSet<Element> } | null>(null);
  useEffect(() => () => {
    observed.current?.observer.disconnect();
    observed.current = null;
  }, []);
  useEffect(() => {
    const element = footer.current;
    if (!element || typeof ResizeObserver !== "function") return;
    const current = observed.current ??= {
      observer: new ResizeObserver(() => latestPlaceAll.current()), targets: new WeakSet(),
    };
    for (const target of [element, ...element.querySelectorAll(`[${SIDEBAR_PANEL_TAB_ATTRIBUTE}]`)]) {
      if (current.targets.has(target)) continue;
      current.targets.add(target);
      current.observer.observe(target);
    }
  });
  return {
    footer, picked, hovered,
    onPointerMove: (event: PointerEvent) => {
      if (event.pointerType !== "touch") setHover(tabUnder(event.target));
    },
    onPointerLeave: () => setHover(null),
  };
}
