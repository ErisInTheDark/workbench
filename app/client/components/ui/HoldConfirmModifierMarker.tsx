/*
 * Exports:
 * - default HoldConfirmModifierMarker: the diamond on a control that confirms on a modifier click, on a page-colour
 *   backing, filled while the modifier is held and wiggling off a plain attempt; hidden on coarse touch, where the timed
 *   hold stays.
 * - useHoldConfirmNudge: a ref whose element wiggles off each refused plain attempt.
 */
"use client";

import { useEffect, useRef } from "react";

import { DiamondIcon } from "../workbench/workbench-icons";
import { useHoldConfirmModifierHeld } from "./hold-confirm-mode";

const WIGGLE: Keyframe[] = [{ rotate: "0deg" }, { rotate: "-18deg" }, { rotate: "14deg" }, { rotate: "-8deg" }, { rotate: "0deg" }];
const WIGGLE_MS = 360;

export function useHoldConfirmNudge(nudges: number) {
  const element = useRef<HTMLSpanElement>(null);
  const seen = useRef(nudges);
  useEffect(() => {
    if (nudges === seen.current) return;
    seen.current = nudges;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    element.current?.animate(WIGGLE, { duration: WIGGLE_MS, easing: "ease-out" });
  }, [nudges]);
  return element;
}

/**
 * `nudges` counts refused plain attempts; each new one wiggles the marker. A `pointed` control is only pressed where
 * the pointer or focus already is, so its marker shows only then (the host carries `group/hold`). It grows in and
 * shrinks away rather than fading, so its backing never turns see-through. `backed` false drops the backing for a marker
 * sitting on a tint instead of a control's edge.
 */
export default function HoldConfirmModifierMarker({ backed = true, className = "", nudges, pointed = false }: {
  backed?: boolean;
  className?: string;
  nudges: number;
  pointed?: boolean;
}) {
  const held = useHoldConfirmModifierHeld(true);
  const element = useHoldConfirmNudge(nudges);
  return <span
    aria-hidden="true"
    ref={element}
    className={`
      relative isolate inline-flex shrink-0 items-center justify-center coarse-touch:hidden
      transition-transform duration-surface ease-surface motion-reduce:transition-none
      ${pointed ? `
        scale-0 group-hover/hold:(scale-100 duration-surface-exit) group-focus-visible/hold:(scale-100 duration-surface-exit)
        ${held ? "group-hover/hold:scale-115 group-focus-visible/hold:scale-115" : ""}
      ` : held ? "scale-115" : ""}
      [&>svg:last-child]:(transition-opacity duration-surface ease-surface motion-reduce:transition-none)
      ${held ? "" : "[&>svg:last-child]:opacity-75"}
      ${className}
    `}
  >
    {backed ? <DiamondIcon size={12} mode="fill"
      className="absolute left-1/2 top-1/2 -z-10 !size-[0.90625rem] -translate-1/2 text-(--app-bg-solid)" /> : null}
    <DiamondIcon size={12} mode={held ? "fill" : "stroke"} />
  </span>;
}
