/*
 * Exports:
 * - default HoldConfirmationRail: bottom rail behind a rounded control's content whose bar fills while a hold-to-confirm
 *   press is held, then rises to cover the control once its `fill` says so, until the hold ends.
 */
import type { CSSProperties, TransitionEvent } from "react";
import type { HoldFill } from "./use-hold-to-confirm";

/**
 * Paints at `-z-10`, so the host must be a stacking context (`isolate` or z-indexed). Hosts may set `--hold-rail-fill`
 * and `--hold-rail-track` to tint it; they own `fill` (`useHoldFill`) and mark themselves `data-hold-filled` with it, so
 * the `hold-filled` variant restyles their content.
 */
export default function HoldConfirmationRail ({ fill, holding, progress }: {
  fill: HoldFill;
  holding: boolean;
  /** Fill style (see `holdProgressStyle`) plus any listener that confirms when the fill finishes. */
  progress: { style: CSSProperties; onTransitionEnd?: (event: TransitionEvent<HTMLElement>) => void };
}) {
  return (
    <span
      aria-hidden="true"
      className={`
        pointer-events-none absolute inset-0 -z-10 overflow-hidden rounded-[inherit] [--corner-shape:round] transition-opacity duration-100
        ${holding ? "opacity-100" : "opacity-0"}
      `}
    >
      <span
        className={`
          absolute inset-x-0 bottom-0
          bg-[color:var(--hold-rail-track,color-mix(in_srgb,var(--text)_18%,transparent))]
          ${fill.filled ? "h-full transition-[height] duration-200 ease-hold" : "h-1.5"}
        `}
      >
        <span
          className="block h-full origin-left bg-[color:var(--hold-rail-fill,var(--text))] transition-transform"
          style={progress.style}
          onTransitionEnd={(event) => {
            if (event.propertyName === "transform" && holding) fill.onFilled();
            progress.onTransitionEnd?.(event);
          }}
        />
      </span>
    </span>
  );
}
