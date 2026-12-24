/*
 * Exports:
 * - default LiftedElement: an inert copy of a page element as it looks right now, scaled down to fit, for a held item
 *   raised into its menu sheet or carried under the finger as a drag.
 */
"use client";

import { useLayoutEffect, useRef, useState } from "react";

/** Text styles the copy would otherwise lose by leaving its ancestors; custom properties are copied too. */
const INHERITED = ["color", "font-family", "font-size", "font-weight", "line-height", "letter-spacing"] as const;

function inheritFrom(host: HTMLElement, element: Element) {
  const parent = element.parentElement;
  if (!parent) return;
  const style = getComputedStyle(parent);
  for (const name of INHERITED) host.style.setProperty(name, style.getPropertyValue(name));
  for (const name of Array.from(style)) {
    if (name.startsWith("--")) host.style.setProperty(name, style.getPropertyValue(name));
  }
}

function copyOf(element: Element) {
  const copy = element.cloneNode(true) as Element;
  copy.removeAttribute("id");
  for (const node of Array.from(copy.querySelectorAll("[id]"))) node.removeAttribute("id");
  return copy;
}

interface Box {
  height: number;
  scale: number;
  width: number;
}

export default function LiftedElement({ className = "", element, maxHeightPx, maxWidthPx }: {
  className?: string;
  element: Element;
  maxHeightPx: number;
  /** Defaults to the width this sits in. */
  maxWidthPx?: number;
}) {
  const outer = useRef<HTMLDivElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<Box | null>(null);

  useLayoutEffect(() => {
    const frame = outer.current;
    const node = host.current;
    if (!frame || !node) return;
    frame.inert = true;
    const rect = element.getBoundingClientRect();
    if (!rect.width || !rect.height) return;
    inheritFrom(node, element);
    node.replaceChildren(copyOf(element));
    const availableWidth = maxWidthPx ?? frame.parentElement?.clientWidth ?? rect.width;
    setBox({
      height: rect.height,
      scale: Math.min(1, availableWidth / rect.width, maxHeightPx / rect.height),
      width: rect.width,
    });
    return () => node.replaceChildren();
  }, [element, maxHeightPx, maxWidthPx]);

  return (
    <div
      ref={outer}
      aria-hidden="true"
      className={`pointer-events-none overflow-hidden ${className}`}
      style={box ? { height: box.height * box.scale, width: box.width * box.scale } : undefined}
    >
      <div
        ref={host}
        className="origin-top-left"
        style={box ? { height: box.height, transform: `scale(${box.scale})`, width: box.width } : undefined}
      />
    </div>
  );
}
