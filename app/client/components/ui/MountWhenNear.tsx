/*
 * Exports:
 * - default MountWhenNear: a placeholder until it first comes within `margin` of its scroll container's view, then its
 *   children, which stay mounted from then on.
 */
"use client";

import { useEffect, useRef, useState, type ReactNode } from "react";

function scrollParent(element: Element) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const overflow = getComputedStyle(node).overflowY;
    if (overflow === "auto" || overflow === "scroll") return node;
  }
  return null;
}

export default function MountWhenNear({ children, eager = false, margin = "600px", placeholder }: {
  children: ReactNode;
  /** Mount at once, for content the first paint must show. */
  eager?: boolean;
  /** How far outside the scroll container's view the children start mounting. */
  margin?: string;
  placeholder: ReactNode;
}) {
  const [near, setNear] = useState(eager);
  const anchor = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = anchor.current;
    if (near || !element) return;
    if (typeof IntersectionObserver === "undefined") {
      setNear(true);
      return;
    }
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setNear(true);
    }, { root: scrollParent(element), rootMargin: `${margin} 0px` });
    observer.observe(element);
    return () => observer.disconnect();
  }, [margin, near]);
  return near ? children : <div ref={anchor}>{placeholder}</div>;
}
