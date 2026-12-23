/*
 * Exports:
 * - default ThreadPickerRow: a flush selectable (or, without a press handler, display-only) list row for composer pickers, with an optional leading glyph, trailing
 *   detail, row actions ending its first line, and a second line running the row's full width beneath them. Its right
 *   padding is slim: it sits beside its scroller's reserved scrollbar gutter, so its contents end where the scroller's
 *   neighbours do.
 */
"use client";

import { useId, type ReactNode } from "react";

export default function ThreadPickerRow({ actions, ariaLabel, description, detail, label, leading, onClick, selected }: {
  actions?: ReactNode;
  ariaLabel?: string;
  description?: ReactNode;
  /** Muted facts at the end of the first line. */
  detail?: ReactNode;
  label: ReactNode;
  leading?: ReactNode;
  /** Absent for a row shown, not picked, such as a picker trigger's hover describing its choice. */
  onClick?: () => void;
  selected?: boolean;
}) {
  const labelId = useId();
  return <div className={`
    group/row relative grid min-w-0 grid-cols-[auto_minmax(0,1fr)_auto] rounded-[0.6rem] py-1.5 pl-2 pr-1 transition-colors
    ${selected ? "bg-fg/8" : onClick ? "hover:bg-fg/4" : ""}
  `}>
    {/* Covers the row, so the actions sit beside the selecting button instead of inside it; the row's text lets presses through to it. */}
    {onClick ? <button
      type="button"
      aria-label={ariaLabel}
      aria-labelledby={ariaLabel ? undefined : labelId}
      aria-pressed={selected ?? false}
      onClick={onClick}
      className="enabled:cursor-pointer absolute inset-0 rounded-[0.6rem] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-accent-soft"
    /> : null}
    {leading ? <span className="pointer-events-none col-start-1 mr-2 flex h-[1.29em] w-[18px] translate-y-px items-center justify-center text-fg/muted">{leading}</span> : null}
    <span className="pointer-events-none col-start-2 flex min-w-0 items-baseline gap-2">
      <span id={labelId} className="max-w-full shrink-0 truncate text-[0.86em] font-medium leading-[1.5] text-text">{label}</span>
      {detail ? <span className="ml-auto min-w-0 shrink-[999] truncate text-[0.74em] text-fg/muted">{detail}</span> : null}
    </span>
    {actions ? <span className="relative z-10 col-start-3 ml-2 flex h-[1.29em] items-center">{actions}</span> : null}
    {description ? <span className="pointer-events-none col-span-2 col-start-2 block min-w-0 text-[0.78em] leading-[1.5] text-fg/muted">{description}</span> : null}
  </div>;
}
