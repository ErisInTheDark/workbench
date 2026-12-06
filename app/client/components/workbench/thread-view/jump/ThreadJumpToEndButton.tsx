/*
 * Exports:
 * - default ThreadJumpToEndButton: take the reader of the nearest thread viewport back to its end, following it again; hidden while it already follows.
 */
"use client";

import IconButton from "../../../ui/IconButton";
import { ArrowDownToLineIcon } from "../../workbench-icons";
import { useThreadScrollViewportContext } from "../thread-scroll-viewport-context";

export default function ThreadJumpToEndButton() {
  const { revealEnd } = useThreadScrollViewportContext();
  // The viewport flags following on itself, so this fades without tracking scroll position.
  return (
    <span
      className={`
        pointer-events-auto flex transition-opacity duration-surface ease-surface motion-reduce:transition-none
        in-data-[thread-scroll-following]:(
          invisible opacity-0
          [transition:
            opacity var(--transition-duration-surface-exit) var(--ease-surface),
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
