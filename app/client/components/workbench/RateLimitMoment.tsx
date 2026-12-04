/*
 * Exports:
 * - default RateLimitMoment: a limit window's moment as short text, its reset or next refill; tooltips ask for the
 *   detailed form, where a runout also says when it runs out.
 * - RateLimitMomentDetails: a moment's tooltip, its detailed text over its dates.
 */
"use client";

import { formatLimitMoment, formatLimitMomentDates, type LimitMoment } from "workbench-shared/workbench/provider/rate-limit-pace";
import { useTime } from "../../workbench/time/use-time";

/** The minute clock can lag a minute behind, so a wait goes live one minute before its final one. */
const LIVE_WITHIN_MS = 2 * 60_000;

function LiveWait({ at }: { at: number }) {
  return <>{formatLimitMoment(at, useTime(1000))}</>;
}

/** A wait on the caller's minute clock, counting seconds once it nears its final minute. */
function Wait({ at, now }: { at: number; now: number }) {
  return at - now < LIVE_WITHIN_MS ? <LiveWait at={at} /> : <>{formatLimitMoment(at, now)}</>;
}

export default function RateLimitMoment({ detailed = false, moment, now }: {
  /** A tooltip's fuller say; compact surfaces leave the runout to the window's tinted figure. */
  detailed?: boolean;
  moment: LimitMoment;
  now: number;
}) {
  switch (moment.kind) {
    case "out": return detailed
      ? <>out <Wait at={moment.at} now={now} /> · back <Wait at={moment.backAt} now={now} /></>
      : <>reset <Wait at={moment.backAt} now={now} /></>;
    case "reset": return <>reset <Wait at={moment.at} now={now} /></>;
    case "refill": return <>+{Math.round(moment.percent)}% <Wait at={moment.at} now={now} /></>;
    case "empty": return <>empty <Wait at={moment.at} now={now} /></>;
    case "full": return <>full</>;
  }
}

export function RateLimitMomentDetails({ moment, now }: { moment: LimitMoment; now: number }) {
  const dates = formatLimitMomentDates(moment);
  return (
    <span className="flex flex-col gap-0.5 text-[0.76rem]">
      <span className="text-text"><RateLimitMoment detailed moment={moment} now={now} /></span>
      {dates ? <span className="text-fg/muted">{dates}</span> : null}
    </span>
  );
}
