/*
 * Exports:
 * - default ThreadRateLimits: render composer controls, the provider (or the source another harness reaches, named as
 *   stats names it), its windows (a stacked bar per window with the readout and reset of the most relevant one the
 *   thread's model spends, or every window; pressing them swaps and the choice persists),
 *   extra credits, staleness and trailing status, with one tooltip that expands what is shown, runouts included. Bars
 *   take the stats gauges' colours made quieter, and a wider window's bar marks the share an allowance inside it may
 *   still take. Model allowances the browser hides are left out entirely.
 */
"use client";

import type { ReactNode } from "react";

import appStateReleases from "workbench-shared/state/workbench-app-state-releases";
import {
  WorkbenchRateLimitWindow, type WorkbenchRateLimitSnapshot as RateLimitSnapshot,
} from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchHarness } from "workbench-shared/types";
import { formatRateLimitCredits, formatRateLimitSource } from "../../../workbench/rate-limit-display";
import {
  compareLimitRelevance, formatLimitMomentDates, limitMoment, windowPace, windowVerdict, type PaceVerdict,
} from "workbench-shared/workbench/provider/rate-limit-pace";
import { LIMIT_BAR_SURFACES, LimitConcern, LimitTone } from "../../../workbench/limit-tones";
import useHiddenLimitAllowances from "../../../workbench/use-hidden-limit-allowances";
import useMinuteClock from "../../../workbench/use-minute-clock";
import { tooltip } from "../../ui/tooltip-attributes";
import RateLimitIdentityLabel from "../RateLimitIdentityLabel";
import RateLimitMoment from "../RateLimitMoment";
import RateLimitPaceTrend from "../RateLimitPaceTrend";
import { useWorkbenchGlobalPreference } from "../workbench-client-state-context";
import ThreadHarnessControl from "./ThreadHarnessControl";

function percent(value: number) {
  return `${Math.round(value)}%`;
}

const worrying = (verdict: PaceVerdict) => verdict === "capped" || verdict === "runsOut";

/** Colour stays a hint here: only a spent or running-out window tints its figure, softly. */
function textToneOf(verdict: PaceVerdict) {
  return worrying(verdict) ? "text-hue-25 [--hue-chroma:40%]" : "text-text";
}

/**
 * One window's bar among those `beside` it, in the stats gauges' colours made quieter. An allowance inside a wider
 * window takes its own colours, and that window's bar marks the share of what is left it may still take, parted from
 * the window's own colour by a line.
 */
function MiniBar({ beside, now, window }: { beside: readonly WorkbenchRateLimitWindow[]; now: number; window: WorkbenchRateLimitWindow }) {
  const left = Math.max(0, 100 - window.usedPercent);
  const pace = window.refill ? null : windowPace(window, now);
  const barOf = (shown: WorkbenchRateLimitWindow, inner: boolean) => LimitTone.of(LimitConcern.of(windowVerdict(shown, now)), inner).bar;
  const inner = beside.some(({ key }) => key === window.within?.key);
  return (
    <span className={`relative inline-block h-1 w-16 self-center overflow-hidden rounded-full bg-fg/10 ${LIMIT_BAR_SURFACES.quiet}`}>
      <span className={`absolute inset-y-0 left-0 rounded-full ${barOf(window, inner)}`} style={{ width: `${Math.max(2, left)}%` }} />
      {beside.filter(other => other.within?.key === window.key).map((child) => {
        const take = WorkbenchRateLimitWindow.openShare(child, window);
        return take > 0 ? [
          <span className={`absolute inset-y-0 rounded-r-full ${barOf(child, true)}`} key={child.key} style={{ left: `${left - take}%`, width: `${take}%` }} />,
          take < left ? <span className="absolute inset-y-0 w-px -translate-x-1/2 bg-bg" key={`${child.key}:line`} style={{ left: `${left - take}%` }} /> : null,
        ] : null;
      })}
      {pace?.evenLeftPercent != null ? (
        <span className="absolute inset-y-0 w-px bg-fg/70" style={{ left: `${pace.evenLeftPercent}%` }} />
      ) : null}
    </span>
  );
}

/** A full refilling window says nothing; a limit only speaks up when something is used. */
function shownMoment(window: WorkbenchRateLimitWindow, now: number) {
  const moment = limitMoment(window, now);
  return moment && moment.kind !== "full" ? moment : null;
}

/**
 * Label, what is left, headroom against an even pace and the moment that matters, kept on one line; `bar` draws its bar
 * among those windows.
 */
function WindowText({ bar, now, window }: { bar?: readonly WorkbenchRateLimitWindow[]; now: number; window: WorkbenchRateLimitWindow }) {
  const moment = shownMoment(window, now);
  return (
    <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
      <span className="font-semibold text-text">{window.label}</span>
      {bar ? <MiniBar beside={bar} now={now} window={window} /> : null}
      <span className={textToneOf(windowVerdict(window, now))}>{percent(100 - window.usedPercent)}</span>
      <RateLimitPaceTrend now={now} quiet window={window} />
      {moment ? <RateLimitMoment moment={moment} now={now} /> : null}
    </span>
  );
}

/** One tooltip row: the window and its waits, unbreakable parts wrapping between them, over their dates right-aligned. */
function WindowDetail({ beside, now, window }: { beside: readonly WorkbenchRateLimitWindow[]; now: number; window: WorkbenchRateLimitWindow }) {
  const moment = shownMoment(window, now);
  const dates = moment ? formatLimitMomentDates(moment) : null;
  return (
    <span className="block">
      <span className="inline-flex items-baseline gap-1.5 whitespace-nowrap">
        <span className="font-semibold text-text">{window.label}</span>
        <MiniBar beside={beside} now={now} window={window} />
        <span className={textToneOf(windowVerdict(window, now))}>{percent(100 - window.usedPercent)}</span>
        <RateLimitPaceTrend now={now} quiet window={window} />
      </span>
      {moment ? <>{" "}<span className="whitespace-nowrap"><RateLimitMoment detailed moment={moment} now={now} /></span></> : null}
      {dates ? <span className="block whitespace-nowrap text-right opacity-60">{dates}</span> : null}
    </span>
  );
}

/** The strip's one tooltip: the detailed view, one window per row, with exact dates. */
function Expanded({ credits, now, windows }: { credits: string | null; now: number; windows: readonly WorkbenchRateLimitWindow[] }) {
  return (
    <span className="flex flex-col gap-1 text-[0.78rem] text-fg/muted">
      {windows.map(window => <WindowDetail beside={windows} key={window.key} now={now} window={window} />)}
      {credits ? <span>{credits}</span> : null}
    </span>
  );
}

export default function ThreadRateLimits ({
  harness,
  leadingContent = null,
  model = null,
  rateLimits,
  showsHarnessControl = true,
  trailingContent = null,
}: {
  harness: WorkbenchHarness;
  leadingContent?: ReactNode;
  /** The thread's model: only windows it spends can lead, though every window keeps its bar. */
  model?: string | null;
  rateLimits: RateLimitSnapshot | null;
  showsHarnessControl?: boolean;
  trailingContent?: ReactNode;
}) {
  const now = useMinuteClock();
  const [detailed, setDetailed] = useWorkbenchGlobalPreference("composerLimitsDetailed", false, appStateReleases.composerLimitsDetailed.version);
  const allowances = useHiddenLimitAllowances();
  // A hidden allowance is gone from the strip: no bar, no readout and no mark on the wider window's bar.
  const windows = (rateLimits?.windows ?? []).filter(window => !allowances.hides(harness, window));
  if (!leadingContent && !trailingContent && !windows.length && !rateLimits?.limitName) {
    return null;
  }

  // A named source names itself as stats does; a harness's own single quota needs only the harness.
  const reached = rateLimits && formatRateLimitSource(harness, rateLimits.limitId, rateLimits.limitName)
    ? <span className="font-semibold text-text"><RateLimitIdentityLabel harness={harness} limitId={rateLimits.limitId} limitName={rateLimits.limitName} /></span>
    : null;
  const harnessControl = reached ?? (showsHarnessControl ? <ThreadHarnessControl harness={harness} /> : null);
  const leadingControl = showsHarnessControl ? leadingContent : null;
  const credits = formatRateLimitCredits(rateLimits?.extraCredits ?? null);
  const lead = windows.filter(window => WorkbenchRateLimitWindow.spentBy(window, model))
    .sort((left, right) => compareLimitRelevance({ window: left }, { window: right }, now))[0];

  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-1 text-[0.78em] leading-[1.6] text-fg/muted">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {leadingControl}
        <div className="flex justify-center">{harnessControl}</div>
        {(lead || credits) ? (
          <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${rateLimits?.stale ? "opacity-60" : ""}`}>
            {lead ? (
              <button
                aria-label={detailed ? "Show the most relevant limit only" : "Show every limit"}
                aria-pressed={detailed}
                className="-mx-1 flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 rounded-md px-1 text-left hover:bg-fg/5"
                onClick={() => setDetailed(!detailed)}
                type="button"
                {...tooltip(<Expanded credits={credits} now={now} windows={windows} />, { placement: "right" })}
              >
                {detailed ? windows.map(window => <WindowText bar={windows} key={window.key} now={now} window={window} />) : <>
                  <span className="inline-flex flex-col gap-px self-center">
                    {windows.map(window => <MiniBar beside={windows} key={window.key} now={now} window={window} />)}
                  </span>
                  <WindowText now={now} window={lead} />
                </>}
                {detailed && credits ? <span className="whitespace-nowrap">{credits}</span> : null}
              </button>
            ) : credits ? <span className="whitespace-nowrap">{credits}</span> : null}
            {rateLimits?.stale ? <span className="whitespace-nowrap">Stale</span> : null}
          </div>
        ) : null}
      </div>
      {trailingContent}
    </div>
  );
}
