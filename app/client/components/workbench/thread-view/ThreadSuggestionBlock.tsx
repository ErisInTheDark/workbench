/*
 * Exports:
 * - default ThreadSuggestionBlock: a transcript suggestion, the blocks it removes above the blocks it adds; either side may be absent.
 */

import type { ReactNode } from "react";

type Side = "removed" | "added";

const SIDE_LABELS = { added: "Added", removed: "Removed" } satisfies Record<Side, string>;

const SIDE_CLASSES = {
  added: "border-[color-mix(in srgb, var(--success) 60%, transparent)]",
  removed: "border-[color-mix(in srgb, var(--danger) 60%, transparent)]",
} satisfies Record<Side, string>;

function SuggestionSide({ children, side }: { children: ReactNode; side: Side }) {
  return (
    <div className={`min-w-0 border-l-[3px] py-2 pl-3 ${SIDE_CLASSES[side]}`} data-thread-suggestion-side={side}>
      <span className="sr-only">{SIDE_LABELS[side]}</span>
      <div className={side === "removed" ? "opacity-55" : undefined}>{children}</div>
    </div>
  );
}

export default function ThreadSuggestionBlock({ added, className, removed }: {
  added: ReactNode | null;
  className?: string;
  removed: ReactNode | null;
}) {
  if (removed === null && added === null) return null;
  return (
    <div className={`grid gap-1.5 ${className ?? ""}`} data-thread-suggestion="true">
      {removed === null ? null : <SuggestionSide side="removed">{removed}</SuggestionSide>}
      {added === null ? null : <SuggestionSide side="added">{added}</SuggestionSide>}
    </div>
  );
}
