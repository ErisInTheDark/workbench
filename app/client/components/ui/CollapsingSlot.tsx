/*
 * Exports:
 * - default CollapsingSlot: an inline slot in a `gap-2` flex row that slides its column shut and fades when hidden, taking the
 *   row gap on its `gap` side with it, so neighbours glide instead of jumping.
 */
"use client";

import type { ReactNode } from "react";

const slotClassName = `
  grid grid-cols-[0fr] opacity-0 invisible
  [transition:
    grid-template-columns var(--transition-duration-surface-exit) var(--ease-surface),
    margin var(--transition-duration-surface-exit) var(--ease-surface),
    opacity var(--transition-duration-surface-exit) var(--ease-surface),
    visibility 0s linear var(--transition-duration-surface-exit)
  ]
  data-[shown=false]:(data-[gap=after]:-me-2 data-[gap=before]:-ms-2)
  data-[shown=true]:(
    grid-cols-[1fr] opacity-100 visible
    [transition:
      grid-template-columns var(--transition-duration-surface) var(--ease-surface),
      margin var(--transition-duration-surface) var(--ease-surface),
      opacity var(--transition-duration-surface) var(--ease-surface)
    ]
  )
  motion-reduce:transition-none
`;

export default function CollapsingSlot({ children, gap, shown }: {
  children: ReactNode;
  /** Which side of the slot the row's gap sits on; hidden, the slot takes it back. */
  gap: "before" | "after";
  shown: boolean;
}) {
  return (
    <span aria-hidden={!shown} className={slotClassName} data-gap={gap} data-shown={shown ? "true" : "false"} inert={!shown}>
      <span className="flex min-w-0 overflow-clip [overflow-clip-margin: 0.25rem]">{children}</span>
    </span>
  );
}
