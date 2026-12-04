/*
 * Exports:
 * - default RateLimitPaceTrend: a limit window's headroom against a sustainable pace as a stats trend arrow, up and green
 *   when spending slower than the window sustains; hovering says what it compares, except on quiet surfaces.
 */
"use client";

import type { WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import { paceHeadroom, refillOutlook, windowPace } from "workbench-shared/workbench/provider/rate-limit-pace";
import { tooltip } from "../ui/tooltip-attributes";
import StatsTrend from "./stats/StatsTrend";

const percent = (value: number) => `${Math.round(Math.abs(value))}%`;

function explanation(window: WorkbenchRateLimitWindow, now: number, spentPerDay: number | null) {
  if (window.refill) {
    const outlook = refillOutlook(window, now, spentPerDay);
    return outlook && spentPerDay !== null ? `Using ${percent(spentPerDay)}/day; refills ${percent(outlook.refillPerDay)}/day` : null;
  }
  const pace = windowPace(window, now);
  return pace.evenLeftPercent === null ? null : `An even pace to the reset would leave ${percent(pace.evenLeftPercent)} now`;
}

export default function RateLimitPaceTrend({ now, quiet = false, spentPerDay = null, window }: {
  now: number;
  /** Surfaces that explain themselves in one tooltip, such as under the composer, keep the arrow a muted hint. */
  quiet?: boolean;
  spentPerDay?: number | null;
  window: WorkbenchRateLimitWindow;
}) {
  const headroom = paceHeadroom(window, now, spentPerDay);
  const about = explanation(window, now, spentPerDay);
  if (headroom === null || !about) return null;
  // The arrow already says which way, so the figure carries no sign.
  const arrow = <StatsTrend better="up" change={headroom} label={percent(headroom)} size={12} steady={1} />;
  if (quiet) return <span className="inline-flex self-center opacity-70 saturate-[.35]">{arrow}</span>;
  return (
    <span className="inline-flex cursor-default self-center" {...tooltip(<span className="text-[0.76rem]">{about}</span>, { placement: "right" })}>
      {arrow}
    </span>
  );
}
