/*
 * Exports:
 * - default ThreadRateLimits: render composer controls, the provider (or the source another harness reaches, named as
 *   stats names it), its windows (a stacked bar per
 *   window with the most relevant one's readout, or every window; pressing them swaps and the choice persists), extra
 *   credits, staleness and trailing status, with one tooltip that expands what is shown.
 */
"use client";

import { useState, type ReactNode } from "react";

import appStateReleases from "workbench-shared/state/workbench-app-state-releases";
import type { WorkbenchClientStateRecord } from "workbench-shared/state/workbench-client-state";
import type {
  WorkbenchRateLimitSnapshot as RateLimitSnapshot, WorkbenchRateLimitWindow,
} from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchHarness } from "workbench-shared/types";
import { formatRateLimitCredits, formatRateLimitSource } from "../../../workbench/rate-limit-display";
import {
  compareLimitRelevance, formatLimitMoment, formatLimitMomentExact, refillOutlook, windowPace, windowVerdict, type PaceVerdict,
} from "../../../workbench/rate-limit-pace";
import useMinuteClock from "../../../workbench/use-minute-clock";
import Tooltip from "../../ui/Tooltip";
import RateLimitIdentityLabel from "../RateLimitIdentityLabel";
import RateLimitPaceTrend from "../RateLimitPaceTrend";
import { useWorkbenchClientState, useWorkbenchClientStateController } from "../workbench-client-state-context";
import ThreadHarnessControl from "./ThreadHarnessControl";

function percent(value: number) {
  return `${Math.round(value)}%`;
}

const worrying = (verdict: PaceVerdict) => verdict === "capped" || verdict === "runsOut";

/** Colour stays a hint here: only a spent or running-out window tints its figure, softly. */
function textToneOf(verdict: PaceVerdict) {
  return worrying(verdict) ? "text-hue-25 [--hue-chroma:40%]" : "text-text";
}

function barToneOf(verdict: PaceVerdict) {
  if (worrying(verdict)) return "bg-hue-25 [--hue-chroma:40%]";
  if (verdict === "over") return "bg-hue-75 [--hue-chroma:35%]";
  return "bg-fg/35";
}

/** The moment worth showing beside a window: running out before its reset, its next refill, or its reset once used. */
function momentOf(window: WorkbenchRateLimitWindow, now: number) {
  if (window.resetsAt === null) return null;
  if (window.refill) {
    const outlook = refillOutlook(window, now);
    return outlook && outlook.nextPercent > 0
      ? { text: `+${percent(outlook.nextPercent)} ${formatLimitMoment(outlook.nextAt, now)}`, at: outlook.nextAt } : null;
  }
  const pace = windowPace(window, now);
  if (pace.verdict === "runsOut" && pace.runsOutAt !== null) return { text: `out ${formatLimitMoment(pace.runsOutAt, now)}`, at: pace.runsOutAt };
  return window.usedPercent > 0 ? { text: formatLimitMoment(window.resetsAt, now), at: window.resetsAt } : null;
}

function MiniBar({ now, window }: { now: number; window: WorkbenchRateLimitWindow }) {
  const left = Math.max(0, 100 - window.usedPercent);
  const pace = window.refill ? null : windowPace(window, now);
  return (
    <span className="relative inline-block h-1 w-16 self-center overflow-hidden rounded-full bg-fg/10">
      <span className={`absolute inset-y-0 left-0 rounded-full ${barToneOf(windowVerdict(window, now))}`} style={{ width: `${Math.max(2, left)}%` }} />
      {pace?.evenLeftPercent != null ? (
        <span className="absolute inset-y-0 w-px bg-fg/70" style={{ left: `${pace.evenLeftPercent}%` }} />
      ) : null}
    </span>
  );
}

/**
 * Label, what is left, headroom against an even pace and the moment that matters. `exact` adds that moment's date and
 * keeps every cell, empty or not, so tooltip rows line up as grid columns.
 */
function WindowText({ bar = false, exact = false, now, window }: {
  bar?: boolean; exact?: boolean; now: number; window: WorkbenchRateLimitWindow;
}) {
  const moment = momentOf(window, now);
  const cell = (content: ReactNode) => exact ? <span>{content}</span> : content;
  return (
    <span className={exact ? "contents" : "inline-flex items-baseline gap-1.5 whitespace-nowrap"}>
      <span className="font-semibold text-text">{window.label}</span>
      {bar ? cell(<MiniBar now={now} window={window} />) : null}
      <span className={textToneOf(windowVerdict(window, now))}>{percent(100 - window.usedPercent)}</span>
      {cell(<RateLimitPaceTrend now={now} quiet window={window} />)}
      {cell(moment?.text ?? null)}
      {exact ? <span className="opacity-60">{moment ? formatLimitMomentExact(moment.at) : null}</span> : null}
    </span>
  );
}

/** The strip's one tooltip: the detailed view, one window per row, with exact dates. */
function Expanded({ credits, now, windows }: { credits: string | null; now: number; windows: readonly WorkbenchRateLimitWindow[] }) {
  return (
    <span className="flex flex-col gap-1 text-[0.78rem] text-fg/muted">
      <span className="grid grid-cols-[repeat(6,auto)] items-baseline gap-x-1.5 gap-y-1 whitespace-nowrap">
        {windows.map(window => <WindowText bar exact key={window.key} now={now} window={window} />)}
      </span>
      {credits ? <span>{credits}</span> : null}
    </span>
  );
}

function readDetailed(records: readonly WorkbenchClientStateRecord[]) {
  for (const record of records) {
    if (record.kind === "globalPreference" && record.preference.key === "composerLimitsDetailed") return record.preference.value;
  }
  return false;
}

/** Whether every window shows, persisted across tabs once app state can hold it. */
function useDetailedLimits() {
  const controller = useWorkbenchClientStateController();
  const canPersist = useWorkbenchClientState(state => state.schemaVersion >= appStateReleases.composerLimitsDetailed.version);
  const stored = useWorkbenchClientState(state => readDetailed(state.records));
  const [unpersisted, setUnpersisted] = useState(false);
  const detailed = canPersist ? stored : unpersisted;
  const setDetailed = (next: boolean) => {
    if (!canPersist) {
      setUnpersisted(next);
      return;
    }
    void controller.put({ kind: "globalPreference", preference: { key: "composerLimitsDetailed", value: next } }).catch((error) => {
      console.error("Workbench composer limits detail persistence failed.", error);
    });
  };
  return [detailed, setDetailed] as const;
}

export default function ThreadRateLimits ({
  harness,
  leadingContent = null,
  rateLimits,
  showsHarnessControl = true,
  trailingContent = null,
}: {
  harness: WorkbenchHarness;
  leadingContent?: ReactNode;
  rateLimits: RateLimitSnapshot | null;
  showsHarnessControl?: boolean;
  trailingContent?: ReactNode;
}) {
  const now = useMinuteClock();
  const [detailed, setDetailed] = useDetailedLimits();
  const windows = rateLimits?.windows ?? [];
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
  const lead = [...windows].sort((left, right) => compareLimitRelevance({ window: left }, { window: right }, now))[0];

  return (
    <div className="mt-2 flex flex-wrap items-center justify-between gap-x-4 gap-y-2 px-1 text-[0.78em] leading-[1.6] text-fg/muted">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        {leadingControl}
        <div className="flex justify-center">{harnessControl}</div>
        {(lead || credits) ? (
          <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 ${rateLimits?.stale ? "opacity-60" : ""}`}>
            {lead ? (
              <Tooltip content={<Expanded credits={credits} now={now} windows={windows} />}>
                <button
                  aria-label={detailed ? "Show the most relevant limit only" : "Show every limit"}
                  aria-pressed={detailed}
                  className="-mx-1 flex cursor-pointer flex-wrap items-center gap-x-4 gap-y-1 rounded-md px-1 text-left hover:bg-fg/5"
                  onClick={() => setDetailed(!detailed)}
                  type="button"
                >
                  {detailed ? windows.map(window => <WindowText bar key={window.key} now={now} window={window} />) : <>
                    <span className="inline-flex flex-col gap-px self-center">
                      {windows.map(window => <MiniBar key={window.key} now={now} window={window} />)}
                    </span>
                    <WindowText now={now} window={lead} />
                  </>}
                  {detailed && credits ? <span className="whitespace-nowrap">{credits}</span> : null}
                </button>
              </Tooltip>
            ) : credits ? <span className="whitespace-nowrap">{credits}</span> : null}
            {rateLimits?.stale ? <span className="whitespace-nowrap">Stale</span> : null}
          </div>
        ) : null}
      </div>
      {trailingContent}
    </div>
  );
}
