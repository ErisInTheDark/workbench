/*
 * Exports:
 * - default SidebarLoadingSkeleton: animated placeholder rows for loading sidebar sections; `threadRows` sizes them like
 *   compact thread rows, so the rows that replace them land without moving anything.
 */
"use client";

export default function SidebarLoadingSkeleton({ ariaLabel, rows, threadRows = false }: {
  ariaLabel: string;
  rows: number;
  threadRows?: boolean;
}) {
  return (
    <div aria-label={ariaLabel} aria-live="polite" role="status" className={threadRows ? "flex flex-col gap-1" : "space-y-1 py-1 pr-2 md:pr-4.5"}>
      {Array.from({ length: rows }, (_, index) => (
        <div key={index} className={`flex min-w-0 items-center gap-2 px-2 ${threadRows ? "h-11" : "h-7"}`}>
          <span className="size-4 shrink-0 rounded-full workbench-skeleton" aria-hidden="true" />
          <span
            className="h-3.5 rounded-full workbench-skeleton"
            style={{ width: `${Math.max(42, 86 - index * 7)}%` }}
            aria-hidden="true"
          />
        </div>
      ))}
    </div>
  );
}
