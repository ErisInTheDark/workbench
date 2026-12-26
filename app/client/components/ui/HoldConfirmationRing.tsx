/*
 * Exports:
 * - default HoldConfirmationRing: a ring along a round control's inner edge that draws clockwise from the top while a
 *   hold-to-confirm press is held, then floods the control from its centre once its `fill` says so, until the hold ends.
 */
import type { CSSProperties, TransitionEvent } from "react";
import type { HoldFill } from "./use-hold-to-confirm";

const RADIUS = 14.75;
const STROKE = 2;

/**
 * Fills the nearest positioned ancestor, in `--hold-ring-color` (the host's text colour by default). Hosts own `fill`
 * (`useHoldFill`) and mark themselves `data-hold-filled` with it, so they recolour their content with the `hold-filled`
 * variant without recolouring the ring.
 */
export default function HoldConfirmationRing({ fill, holding, progress }: {
  fill: HoldFill;
  holding: boolean;
  /** Stroke style (see `holdRingStyle`) plus any listener that confirms when the ring closes. */
  progress: { style: CSSProperties; onTransitionEnd?: (event: TransitionEvent<Element>) => void };
}) {
  const color = "var(--hold-ring-color,currentColor)";
  return <svg
    aria-hidden="true"
    className={`
      pointer-events-none absolute inset-0 -z-10 size-full -rotate-90 overflow-visible transition-opacity duration-100
      ${holding ? "opacity-100" : "opacity-0"}
    `}
    viewBox="0 0 32 32"
  >
    <circle cx="16" cy="16" fill="none" r={RADIUS} strokeWidth={STROKE} style={{ stroke: `color-mix(in srgb, ${color} 18%, transparent)` }} />
    <circle
      className="origin-center transition-transform duration-200 ease-hold"
      cx="16" cy="16" r={RADIUS + STROKE / 2}
      style={{ fill: color, transform: fill.filled ? "scale(1)" : "scale(0)" }}
    />
    <circle
      cx="16" cy="16" fill="none" pathLength={1} r={RADIUS} strokeDasharray="1" strokeLinecap="round" strokeWidth={STROKE}
      onTransitionEnd={event => {
        if (event.propertyName === "stroke-dashoffset" && holding) fill.onFilled();
        progress.onTransitionEnd?.(event);
      }}
      style={{ ...progress.style, stroke: color, transitionProperty: "stroke-dashoffset" }}
    />
  </svg>;
}
