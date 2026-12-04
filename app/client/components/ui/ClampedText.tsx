/*
 * Exports:
 * - default ClampedText: content clamped to a few lines; once something is cut off, the text itself toggles it open and shut;
 *   content that reads differently open always toggles.
 */
"use client";

import { useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";

const LINE_CLAMPS = { 1: "line-clamp-1", 2: "line-clamp-2", 3: "line-clamp-3", 4: "line-clamp-4" } as const;

/** A click that means "toggle": not the end of a text selection, and not on a link inside. */
function isToggleClick(event: MouseEvent<HTMLElement>) {
  return !window.getSelection()?.toString() && !(event.target instanceof Element && event.target.closest("a"));
}

/**
 * Content clamped to `lines`; once something is cut off, the text itself toggles it open and shut, as disclosure lines do.
 * `contentKey` remeasures when content changes.
 */
export default function ClampedText({ lines, className, contentKey, children }: {
  lines: keyof typeof LINE_CLAMPS;
  className: string;
  contentKey: string;
  /** A function draws the shut and open content differently, such as one line of JSON that opens indented. */
  children: ReactNode | ((open: boolean) => ReactNode);
}) {
  const content = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [clamped, setClamped] = useState(false);
  useLayoutEffect(() => {
    const element = content.current;
    if (!element || open) return;
    const measure = () => setClamped(element.scrollHeight > element.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [open, lines, contentKey]);
  // Content that reads differently open is worth opening even when nothing is cut off.
  const toggles = clamped || open || typeof children === "function";
  const toggle = () => setOpen(value => !value);
  return <div
    ref={content}
    className={`
      ${className}
      ${open ? "" : LINE_CLAMPS[lines]}
      ${toggles ? "cursor-pointer" : ""}
    `}
    {...toggles ? {
      role: "button",
      tabIndex: 0,
      "aria-expanded": open,
      onClick: (event: MouseEvent<HTMLElement>) => { if (isToggleClick(event)) toggle(); },
      onKeyDown: (event: KeyboardEvent<HTMLElement>) => {
        if (event.key !== "Enter" && event.key !== " ") return;
        event.preventDefault();
        toggle();
      },
    } : {}}
  >{typeof children === "function" ? children(open) : children}</div>;
}
