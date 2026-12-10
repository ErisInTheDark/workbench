/*
 * Exports:
 * - default ThreadJumpToEndButton: take the reader of the nearest thread viewport back to its end, following it again; fades and drops away while it already follows.
 */
"use client";

import IconButton from "../../../ui/IconButton";
import { ArrowDownToLineIcon } from "../../workbench-icons";
import { useThreadScrollViewportContext } from "../thread-scroll-viewport-context";

export default function ThreadJumpToEndButton({ className = "" }: {
  /** Placement and surface for the button's frame, which hides with it. */
  className?: string;
}) {
  const { revealEnd } = useThreadScrollViewportContext();
  // The viewport flags following on itself, so this hides without tracking scroll position, on the composer's surface timing.
  return (
    <span
      className={`${className} pointer-events-auto flex transition-[opacity,translate] duration-surface ease-surface motion-reduce:transition-none
        in-data-[thread-scroll-following]:(
          invisible translate-y-1 opacity-0
          [transition:
            opacity var(--transition-duration-surface-exit) var(--ease-surface),
            translate var(--transition-duration-surface-exit) var(--ease-surface),
            visibility 0s linear var(--transition-duration-surface-exit)
          ]
        )
      `}
    >
      <IconButton display="hover-border" label="Jump to the end" onClick={revealEnd} size="small">
        <ArrowDownToLineIcon size={16} />
      </IconButton>
    </span>
  );
}
