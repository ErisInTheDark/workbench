/*
 * Exports:
 * - default HoldConfirmationRing: a ring along a round control's inner edge that draws clockwise from the top while a
 *   hold-to-confirm press is held, then floods the control from its centre (marked `data-hold-filled`) until the hold ends.
 */
import { useState, type CSSProperties, type TransitionEvent } from "react";

const RADIUS = 14.75;
const STROKE = 2;

/**
 * Fills the nearest positioned ancestor, in `--hold-ring-color` (the host's text colour by default), so hosts can recolour
 * their content with the `hold-filled` variant without recolouring the ring.
 */
export default function HoldConfirmationRing({ holding, progress }: {
  holding: boolean;
  /** Stroke style (see `holdRingStyle`) plus any listener that confirms when the ring closes. */
  progress: { style: CSSProperties; onTransitionEnd?: (event: TransitionEvent<Element>) => void };
}) {
  const [filled, setFilled] = useState(false);
  if (filled && !holding) setFilled(false);
  const color = "var(--hold-ring-color,currentColor)";
  return <svg
    aria-hidden="true"
    className={`
      pointer-events-none absolute inset-0 -z-10 size-full -rotate-90 overflow-visible transition-opacity duration-100
      ${holding ? "opacity-100" : "opacity-0"}
    `}
    data-hold-filled={filled || undefined}
    viewBox="0 0 32 32"
  >
    <circle cx="16" cy="16" fill="none" r={RADIUS} strokeWidth={STROKE} style={{ stroke: `color-mix(in srgb, ${color} 18%, transparent)` }} />
    <circle
      className="origin-center transition-transform duration-200 ease-hold"
      cx="16" cy="16" r={RADIUS + STROKE / 2}
      style={{ fill: color, transform: filled ? "scale(1)" : "scale(0)" }}
    />
    <circle
      cx="16" cy="16" fill="none" pathLength={1} r={RADIUS} strokeDasharray="1" strokeLinecap="round" strokeWidth={STROKE}
      onTransitionEnd={event => {
        if (event.propertyName === "stroke-dashoffset" && holding) setFilled(true);
        progress.onTransitionEnd?.(event);
      }}
      style={{ ...progress.style, stroke: color, transitionProperty: "stroke-dashoffset" }}
    />
  </svg>;
}
