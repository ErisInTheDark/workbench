/*
 * Exports:
 * - default SidebarEdgeStacks: a sidebar scroller (its first child) with stacks drawn over its top and bottom padding
 *   edges, outside the scroller and so outside its fade. `reach` makes the scroller's fade start past a stack
 *   (its own `--scroll-fade-top`, `--scroll-fade-bottom`), easing in as at its own edges, `scope` names the scroll timelines
 *   what draws in the stacks follows, and `padding` reads the scroller's padding as last measured on resize.
 * - useSidebarEdgeStacks: the stacks to draw into, or null outside one.
 * - SidebarEdgeStackElements: the stacks, the scroller they sit over, and their controls.
 */
"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export interface SidebarEdgeStackElements {
  bottom: HTMLElement;
  /** The scroller's padding, measured whenever its size changes. */
  padding: () => { bottom: number; top: number };
  /** Fades the scroller's content out this far in from its padding at `edge`, or back to its own fade for null. */
  reach: (edge: "bottom" | "top", px: number | null) => void;
  /** Lets stacked content follow these scroll timelines, which elements inside the scroller name. */
  scope: (names: readonly string[]) => void;
  /** The scroller the stacks sit over. */
  scroller: HTMLElement;
  top: HTMLElement;
}

const SidebarEdgeStacksContext = createContext<SidebarEdgeStackElements | null>(null);

export function useSidebarEdgeStacks () {
  return useContext(SidebarEdgeStacksContext);
}

export default function SidebarEdgeStacks ({ children, className = "" }: { children: ReactNode; className?: string }) {
  const root = useRef<HTMLDivElement>(null);
  const top = useRef<HTMLDivElement>(null);
  const bottom = useRef<HTMLDivElement>(null);
  const [elements, setElements] = useState<SidebarEdgeStackElements | null>(null);
  useEffect(() => {
    const wrapper = root.current;
    const scroller = wrapper?.firstElementChild;
    const topStack = top.current;
    const bottomStack = bottom.current;
    if (!wrapper || !(scroller instanceof HTMLElement) || !topStack || !bottomStack) return;
    // Read on resize only: reading it per scroll would force a style recalc each frame.
    let measured = { bottom: 0, top: 0 };
    const measure = () => {
      const style = getComputedStyle(scroller);
      measured = { bottom: Number.parseFloat(style.paddingBottom) || 0, top: Number.parseFloat(style.paddingTop) || 0 };
    };
    const padding = () => measured;
    // On the scroller, where scroll-fade-y registers them non-inheriting: on the wrapper they'd restyle every row.
    const reach = (edge: "bottom" | "top", px: number | null) => {
      const property = `--scroll-fade-${edge}`;
      const fade = px === null ? "" : `${measured[edge] + px}px`;
      if (scroller.style.getPropertyValue(property) === fade) return;
      if (fade) scroller.style.setProperty(property, fade);
      else scroller.style.removeProperty(property);
    };
    const scope = (names: readonly string[]) => {
      wrapper.style.setProperty("timeline-scope", names.length ? names.join(", ") : "none");
    };
    // Stacks rest on the scroller's padding edges; only sizes move them, never scrolling.
    const place = () => {
      measure();
      topStack.style.top = `${measured.top}px`;
      bottomStack.style.bottom = `${measured.bottom}px`;
    };
    place();
    setElements({ bottom: bottomStack, padding, reach, scope, scroller, top: topStack });
    const observer = new ResizeObserver(place);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, []);
  return (
    <div ref={root} className={`relative grid min-h-0 min-w-0 grid-cols-[minmax(0,1fr)] grid-rows-[minmax(0,1fr)] ${className}`}>
      <SidebarEdgeStacksContext value={elements}>{children}</SidebarEdgeStacksContext>
      <div ref={top} className="pointer-events-none absolute inset-x-0 z-10 h-0" />
      <div ref={bottom} className="pointer-events-none absolute inset-x-0 z-10 h-0" />
    </div>
  );
}
