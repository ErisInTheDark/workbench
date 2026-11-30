/*
 * Exports:
 * - default WorkbenchAvailabilityGlyph: the chat-style presence mark: a filled green disc while available, a filled accent
 *   crescent while away; icon size in menus, filling its box as a corner badge.
 */
"use client";

import SvgIcon from "../SvgIcon";

export default function WorkbenchAvailabilityGlyph({ away, pip = false, className = "" }: {
  away: boolean;
  /** Drawn as a corner badge filling its box; the caller sizes it. */
  pip?: boolean;
  className?: string;
}) {
  // Both shapes span the same 18-unit disc, cropped to it, so they fill a badge box exactly as a round dot does.
  const shape = { mode: "fill", size: pip ? 12 : 16, viewBox: "3 3 18 18" } as const;
  return away
    ? <SvgIcon {...shape} className={`text-accent ${className}`}>
      <path d="M20.985 12.486a9 9 0 1 1-9.473-9.472c.405-.022.617.46.402.803a6 6 0 0 0 8.268 8.268c.344-.215.825-.004.803.401" />
    </SvgIcon>
    : <SvgIcon {...shape} className={`text-emerald-500 dark:text-emerald-400 ${className}`}>
      <circle cx="12" cy="12" r="9" />
    </SvgIcon>;
}
