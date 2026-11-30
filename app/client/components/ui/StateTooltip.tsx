/*
 * Exports:
 * - TooltipState: one state an icon-only glyph stands for: the glyph, its name and an optional short meaning.
 * - default StateTooltip: hover content naming the states an icon-only anchor shows, under an optional title, with
 *   optional extra content (such as a list) and a hint for a hidden gesture.
 */
"use client";

import type { ReactNode } from "react";

export interface TooltipState {
  /** The anchor's own glyph, coloured as the anchor colours it; omitted rows read as plain text. */
  icon?: ReactNode;
  label: ReactNode;
  detail?: ReactNode;
}

export default function StateTooltip({ children, hint, states, title }: {
  /** Detail under the states, such as the items a count stands for. */
  children?: ReactNode;
  /** A hidden gesture the anchor answers, such as a modifier key. */
  hint?: ReactNode;
  states: readonly TooltipState[];
  /** Names the anchor when it holds several states, such as a panel tab. */
  title?: ReactNode;
}) {
  return (
    <div className="flex max-w-[min(20rem,80vw)] min-w-0 flex-col gap-1.5">
      {title ? <div className="text-[0.78rem] font-medium text-fg/muted">{title}</div> : null}
      {states.map(({ detail, icon, label }, index) => (
        <div className="flex min-w-0 items-start gap-2" key={index}>
          {icon ? <span aria-hidden="true" className="mt-0.5 inline-flex size-4 shrink-0 items-center justify-center">{icon}</span> : null}
          <div className="min-w-0">
            <div className="font-medium text-text">{label}</div>
            {detail ? <div className="text-[0.78rem] leading-snug text-fg/muted">{detail}</div> : null}
          </div>
        </div>
      ))}
      {children}
      {hint ? <div className="flex items-center gap-1.5 text-[0.78rem] text-fg/muted">{hint}</div> : null}
    </div>
  );
}
