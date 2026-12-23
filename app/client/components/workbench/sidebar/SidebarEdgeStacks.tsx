/*
 * Exports:
 * - default SidebarEdgeStacks: a sidebar scroller (its first child) with stacks drawn over its top and bottom padding
 *   edges, outside the scroller and so outside its fade. `reach` makes the scroller's fade cover a stack
 *   (`--edge-fade-top`, `--edge-fade-bottom` and a short `--scroll-fade-*-ramp`), and `scope` names the scroll timelines
 *   what draws in the stacks follows.
 * - useSidebarEdgeStacks: the stacks to draw into, or null outside one.
 * - SidebarEdgeStackElements: the stacks, the scroller they sit over, and their controls.
 */
"use client";

import { createContext, useContext, useEffect, useRef, useState, type ReactNode } from "react";

export interface SidebarEdgeStackElements {
  bottom: HTMLElement;
  /** Fades the scroller's content out this far in from its padding at `edge`, or back to its own fade for null. */
  reach: (edge: "bottom" | "top", px: number | null) => void;
  /** Lets stacked content follow these scroll timelines, which elements inside the scroller name. */
  scope: (names: readonly string[]) => void;
  /** The scroller the stacks sit over. */
  scroller: HTMLElement;
  top: HTMLElement;
}

/** How far content fades into a stack: within its outermost header's empty margin. */
const STACK_FADE_RAMP = "0.5rem";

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
    const padding = () => {
      const style = getComputedStyle(scroller);
      return { bottom: Number.parseFloat(style.paddingBottom) || 0, top: Number.parseFloat(style.paddingTop) || 0 };
    };
    const reach = (edge: "bottom" | "top", px: number | null) => {
      const fade = px === null ? "" : `calc(${padding()[edge] + px}px - ${STACK_FADE_RAMP})`;
      if (wrapper.style.getPropertyValue(`--edge-fade-${edge}`) === fade) return;
      if (fade) {
        wrapper.style.setProperty(`--edge-fade-${edge}`, fade);
        wrapper.style.setProperty(`--scroll-fade-${edge}-ramp`, STACK_FADE_RAMP);
      } else {
        wrapper.style.removeProperty(`--edge-fade-${edge}`);
        wrapper.style.removeProperty(`--scroll-fade-${edge}-ramp`);
      }
    };
    const scope = (names: readonly string[]) => {
      wrapper.style.setProperty("timeline-scope", names.length ? names.join(", ") : "none");
    };
    setElements({ bottom: bottomStack, reach, scope, scroller, top: topStack });
    // Stacks rest on the scroller's padding edges; only sizes move them, never scrolling.
    const place = () => {
      const pad = padding();
      topStack.style.top = `${pad.top}px`;
      bottomStack.style.bottom = `${pad.bottom}px`;
    };
    place();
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
