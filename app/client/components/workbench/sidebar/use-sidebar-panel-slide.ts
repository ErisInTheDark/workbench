/*
 * Exports:
 * - default useSidebarPanelSlide: slide the sidebar's panel content sideways when the panel switches, towards the
 *   picked footer pill: what the switch removes leaves as a ghost, what it adds comes in from the other side. Put
 *   `container` on the positioned element holding the panel, `overlay` on an empty absolutely-inset child of it, and
 *   `part` on each element a switch may add or remove.
 */
"use client";

import { useEffect, useLayoutEffect, useState } from "react";
import { prefersReducedMotion, surfaceMotionTiming } from "../../../tailwind/motion-timing";
import { SIDEBAR_PANELS, type WorkbenchSidebarPanel } from "./sidebar-panel";
import { ghostSidebarElement } from "./SidebarMotionController";

const PART_ATTRIBUTE = "data-sidebar-panel-part";
const SLIDE = "2.5rem";

type Part = { element: HTMLElement; box: { top: number; left: number; width: number; height: number } };

class SidebarPanelSlide {
  private container: HTMLElement | null = null;
  private overlay: HTMLElement | null = null;
  private shown: WorkbenchSidebarPanel | null = null;
  private before: Part[] = [];

  attachContainer = (element: HTMLElement | null) => { this.container = element; };
  attachOverlay = (element: HTMLElement | null) => { this.overlay = element; };

  /** Runs while the pane renders, before a switch's commit removes the old panel. */
  capture(panel: WorkbenchSidebarPanel) {
    this.before = this.shown !== null && panel !== this.shown ? this.parts() : [];
  }

  play(panel: WorkbenchSidebarPanel) {
    const from = this.shown;
    this.shown = panel;
    if (from === null || from === panel || !this.container || prefersReducedMotion()) return;
    const direction = Math.sign(SIDEBAR_PANELS.indexOf(panel) - SIDEBAR_PANELS.indexOf(from));
    const timing = surfaceMotionTiming();
    const offset = (sign: number) => `translateX(calc(${sign} * ${SLIDE}))`;
    const kept = new Set<HTMLElement>();
    for (const { element } of this.parts()) {
      if (this.before.some(part => part.element === element)) { kept.add(element); continue; }
      element.animate([{ opacity: 0, transform: offset(direction) }, { opacity: 1, transform: "none" }], timing);
    }
    for (const { element, box } of this.before) {
      if (kept.has(element) || !this.overlay) continue;
      ghostSidebarElement({
        element, box, container: this.container, overlay: this.overlay, timing,
        keyframes: [{ opacity: 1, transform: "none" }, { opacity: 0, transform: offset(-direction) }],
      });
    }
    this.before = [];
  }

  dispose() { this.overlay?.replaceChildren(); }

  private parts(): Part[] {
    const container = this.container;
    if (!container) return [];
    const origin = container.getBoundingClientRect();
    return [...container.querySelectorAll<HTMLElement>(`[${PART_ATTRIBUTE}]`)].map(element => {
      const rect = element.getBoundingClientRect();
      return { element, box: { top: rect.top - origin.top, left: rect.left - origin.left, width: rect.width, height: rect.height } };
    });
  }
}

export default function useSidebarPanelSlide(panel: WorkbenchSidebarPanel) {
  const [slide] = useState(() => new SidebarPanelSlide());
  slide.capture(panel);
  useLayoutEffect(() => { slide.play(panel); }, [panel, slide]);
  useEffect(() => () => slide.dispose(), [slide]);
  return { container: slide.attachContainer, overlay: slide.attachOverlay, part: { [PART_ATTRIBUTE]: "" } };
}
