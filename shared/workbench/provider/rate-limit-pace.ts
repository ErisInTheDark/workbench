/*
 * Exports:
 * - PaceVerdict: how a window's use stands against what it can sustain.
 * - WindowPace/windowPace: how a fixed window's use compares with an even pace to its reset, and when its average burn
 *   would run it out before then.
 * - RefillOutlook/refillOutlook: when a refilling window next tops up, by how much, when it is full again, and how a
 *   recent daily spend compares with its daily refill.
 * - windowVerdict: one verdict across fixed and refilling windows.
 * - paceHeadroom: headroom against a sustainable pace, positive when spending slower than the window can sustain.
 * - isLimitConcerning: whether a window deserves attention now.
 * - compareLimitRelevance: order windows most relevant first, by pace, so a surface can lead with the one that matters.
 * - LimitMoment/limitMoment: the moment worth showing beside a window, a runout carrying when it comes back.
 * - formatLimitMomentDates: a LimitMoment's dates in full.
 * - formatLimitSpan: a span of time in its two largest units.
 * - formatLimitMoment/formatLimitMomentExact: a moment as a wait, or in full.
 */
import type { WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** Before this share of a window has passed, one burst outweighs any projection. */
const MIN_PROJECTION_ELAPSED = 0.1;
/** Use within this many points of an even pace reads as on pace. */
const EVEN_TOLERANCE = 5;
/** Spending this close to a refill's rate keeps pace with it. */
const EVEN_REFILL_SHARE = 0.8;
/** Below this much left a window is worth a look, whatever its pace. */
const LOW_LEFT_PERCENT = 25;

export type PaceVerdict = "capped" | "runsOut" | "over" | "even" | "under" | "unknown";

export interface WindowPace {
  verdict: PaceVerdict;
  /** Points of use beyond (+) or short of (-) an even pace; null when the window cannot say. */
  aheadBy: number | null;
  /** What an even pace would have left now. */
  evenLeftPercent: number | null;
  /** When the average burn since the window opened empties it, only when that lands before the reset. */
  runsOutAt: number | null;
  /** The same projection before the window is old enough to judge by it; for detail surfaces only. */
  projectedOutAt: number | null;
}

const UNKNOWN: WindowPace = { verdict: "unknown", aheadBy: null, evenLeftPercent: null, runsOutAt: null, projectedOutAt: null };

export function windowPace(window: WorkbenchRateLimitWindow, now: number): WindowPace {
  if (window.usedPercent >= 100) return { ...UNKNOWN, verdict: "capped" };
  if (window.refill || !window.durationMins || window.resetsAt === null || window.resetsAt <= now) return UNKNOWN;
  const durationMs = window.durationMins * MINUTE;
  const elapsedMs = Math.min(durationMs, Math.max(0, now - (window.resetsAt - durationMs)));
  const elapsed = elapsedMs / durationMs;
  const aheadBy = window.usedPercent - elapsed * 100;
  const emptiesAt = window.usedPercent > 0 && elapsedMs > 0 ? now + (100 - window.usedPercent) * elapsedMs / window.usedPercent : null;
  const projectedOutAt = emptiesAt !== null && emptiesAt < window.resetsAt ? emptiesAt : null;
  const pace = { aheadBy, evenLeftPercent: 100 - elapsed * 100, projectedOutAt };
  if (projectedOutAt !== null && elapsed >= MIN_PROJECTION_ELAPSED) return { ...pace, verdict: "runsOut", runsOutAt: projectedOutAt };
  const verdict = aheadBy > EVEN_TOLERANCE ? "over" : aheadBy < -EVEN_TOLERANCE ? "under" : "even";
  return { ...pace, verdict, runsOutAt: null };
}

export interface RefillOutlook {
  nextAt: number;
  nextPercent: number;
  /** When steady refills top the window back up, with nothing more spent; null when it is already full. */
  fullAt: number | null;
  refillPerDay: number;
  /** Recent spend against the refill: spending faster runs the window down, and `runsOutAt` says when. */
  verdict: PaceVerdict;
  runsOutAt: number | null;
}

/** `spentPerDay` is recent daily use, when history can say; without it the verdict is unknown. */
export function refillOutlook(window: WorkbenchRateLimitWindow, now: number, spentPerDay: number | null = null): RefillOutlook | null {
  if (!window.refill || window.resetsAt === null) return null;
  const stepMs = window.refill.everyMins * MINUTE;
  const used = Math.max(0, window.usedPercent);
  const steps = Math.ceil(used / window.refill.percent);
  const refillPerDay = window.refill.percent * DAY / stepMs;
  const outlook = {
    nextAt: window.resetsAt,
    nextPercent: Math.min(window.refill.percent, used),
    fullAt: steps > 0 ? window.resetsAt + (steps - 1) * stepMs : null,
    refillPerDay,
  };
  if (used >= 100) return { ...outlook, verdict: "capped", runsOutAt: null };
  if (spentPerDay === null) return { ...outlook, verdict: "unknown", runsOutAt: null };
  const drain = spentPerDay - refillPerDay;
  if (drain <= 0) return { ...outlook, verdict: spentPerDay > refillPerDay * EVEN_REFILL_SHARE ? "even" : "under", runsOutAt: null };
  return { ...outlook, verdict: "runsOut", runsOutAt: now + (100 - used) / drain * DAY };
}

export function windowVerdict(window: WorkbenchRateLimitWindow, now: number, spentPerDay: number | null = null): PaceVerdict {
  return window.refill ? refillOutlook(window, now, spentPerDay)?.verdict ?? "unknown" : windowPace(window, now).verdict;
}

/**
 * Points of headroom against a sustainable pace: what is left beyond what an even pace would leave, or a refilling
 * window's daily refill beyond its daily spend. Positive is good news; null when the window cannot say.
 */
export function paceHeadroom(window: WorkbenchRateLimitWindow, now: number, spentPerDay: number | null = null) {
  if (window.refill) {
    const outlook = refillOutlook(window, now, spentPerDay);
    return outlook && spentPerDay !== null ? outlook.refillPerDay - spentPerDay : null;
  }
  const { aheadBy } = windowPace(window, now);
  return aheadBy === null ? null : -aheadBy;
}

/** Whether a window deserves attention now: spent, outpacing what it can sustain, or low. */
export function isLimitConcerning(window: WorkbenchRateLimitWindow, now: number, spentPerDay: number | null = null) {
  const verdict = windowVerdict(window, now, spentPerDay);
  return verdict === "capped" || verdict === "runsOut" || verdict === "over" || 100 - window.usedPercent < LOW_LEFT_PERCENT;
}

/** Healthy verdicts rank alike. */
const PRESSURE: Record<PaceVerdict, number> = { capped: 3, runsOut: 2, over: 1, even: 0, under: 0, unknown: 0 };

type Ranked = { window: WorkbenchRateLimitWindow; spentPerDay?: number | null };

/**
 * Most relevant first. Pace decides: a spent, running-out or over-pace window leads, the worse and fuller first. While
 * every window keeps pace, the longest leads, since a short window that keeps pace recovers before it matters.
 */
export function compareLimitRelevance(left: Ranked, right: Ranked, now: number) {
  const tier = ({ window, spentPerDay = null }: Ranked) => PRESSURE[windowVerdict(window, now, spentPerDay)];
  return tier(right) - tier(left)
    || (tier(left) ? right.window.usedPercent - left.window.usedPercent : (right.window.durationMins ?? 0) - (left.window.durationMins ?? 0));
}

export type LimitMoment =
  /** Projected to run out before its reset, which brings it back. */
  | { kind: "out"; at: number; backAt: number }
  | { kind: "reset"; at: number }
  | { kind: "refill"; at: number; percent: number }
  /** A refilling window draining faster than it refills. No comeback: once empty it trickles back one step at a time. */
  | { kind: "empty"; at: number }
  | { kind: "full" };

/** The moment worth showing beside a window: running out and coming back, the next refill, or the reset once used. */
export function limitMoment(window: WorkbenchRateLimitWindow, now: number, spentPerDay: number | null = null): LimitMoment | null {
  if (window.resetsAt === null) return null;
  if (window.refill) {
    const outlook = refillOutlook(window, now, spentPerDay);
    if (!outlook) return null;
    if (outlook.verdict === "runsOut" && outlook.runsOutAt !== null) return { kind: "empty", at: outlook.runsOutAt };
    return outlook.nextPercent > 0 ? { kind: "refill", at: outlook.nextAt, percent: outlook.nextPercent } : { kind: "full" };
  }
  const pace = windowPace(window, now);
  if (pace.projectedOutAt !== null) return { kind: "out", at: pace.projectedOutAt, backAt: window.resetsAt };
  return window.usedPercent > 0 ? { kind: "reset", at: window.resetsAt } : null;
}

/** A span reads in its two largest units; seconds only in the final minute. */
export function formatLimitSpan(ms: number) {
  if (ms < MINUTE) return `${Math.max(0, Math.ceil(ms / 1000))}s`;
  const minutes = Math.round(ms / MINUTE);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ${minutes % 60}m`;
  return `${Math.floor(hours / 24)}d ${hours % 24}h`;
}

export function formatLimitMoment(at: number, now: number) {
  return `in ${formatLimitSpan(at - now)}`;
}

export function formatLimitMomentExact(at: number) {
  return new Date(at).toLocaleString([], {
    weekday: "short", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false,
  });
}

/** A moment's dates in full; a runout spans to its comeback. */
export function formatLimitMomentDates(moment: LimitMoment) {
  if (moment.kind === "full") return null;
  return moment.kind === "out" ? `${formatLimitMomentExact(moment.at)} → ${formatLimitMomentExact(moment.backAt)}` : formatLimitMomentExact(moment.at);
}
