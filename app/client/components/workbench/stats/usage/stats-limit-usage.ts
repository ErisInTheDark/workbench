/*
 * Exports:
 * - StatsLimitBuckets: evenly sized buckets to sum limit use into.
 * - limitResolution: the finest hour-aligned buckets that cover a span within a fixed bucket budget.
 * - largestLimitWindow: the longest window in a limit's newest sample.
 * - StatsLimitWindow: one stored window reading.
 * - currentLimitWindow: where one window stands now, ignoring stale readings, rolling past resets and refills, and
 *   taking back what an allowance inside it returned by resetting early.
 * - LimitWindowState/currentLimitWindows: every window the newest sample reports, where it stands, its readings and spend.
 * - limitBurndownPoints: a window's readings as a burndown draws them, holding each until the reading that saw use fall.
 * - limitUsageByBucket: how much of one window was used within each bucket, inferred from its climbs and spread over time.
 * - limitSpentPerDay: one window's use per day over the last day of readings.
 * - LimitAccountName/limitAccountNames: masked and full names for accounts, only where a provider shows several.
 * - providerWeeklyUsage: each account's use of its longest window per bucket, scaled to a week of that allowance.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import type { WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchStatsSectionData } from "workbench-shared/workbench/stats/workbench-stats-contract";
import { AccountName } from "../../../../workbench/account-name";

type Limit = WorkbenchStatsSectionData<"limits">["rateLimits"][number];
type Sample = Limit["samples"][number];
export type StatsLimitWindow = Sample["windows"][number];

const WEEK_MINUTES = 7 * 24 * 60;
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
/** Every step divides a day, so fine buckets nest inside the day and week buckets other panels use. */
const FINE_STEPS_MS = [1, 2, 3, 4, 6, 12, 24].map((hours) => hours * HOUR_MS);
const MAX_FINE_BUCKETS = 720;
/** How far back one reported climb in use can spread. */
const SPREAD_CAP_MS = 3 * HOUR_MS;
/** Lagging readings dip a few points at most; a spent plan reset drops far more without moving the reset time. */
const EARLY_RESET_DROP = 20;
/** Readings round, so a wider window may fall a point further than its allowance's reset returned. */
const RETURN_SLACK = 1;

export interface StatsLimitBuckets {
  startedAt: number;
  bucketMs: number;
  count: number;
}

/** The finest hour-aligned buckets that cover the span within the bucket budget. */
export function limitResolution(startedAt: number, endedAt: number): StatsLimitBuckets {
  const span = Math.max(0, endedAt - startedAt);
  const bucketMs = FINE_STEPS_MS.find((step) => span / step <= MAX_FINE_BUCKETS) ?? FINE_STEPS_MS.at(-1)!;
  return { startedAt, bucketMs, count: Math.max(1, Math.ceil(span / bucketMs)) };
}

/** Only the newest sample decides which windows exist; a window without a duration counts as the shortest. */
export function largestLimitWindow(limit: Limit) {
  let largest: { key: string; durationMinutes: number | null } | null = null;
  for (const window of limit.samples.at(-1)?.windows ?? []) {
    if (!largest || (window.durationMinutes ?? 0) > (largest.durationMinutes ?? 0)) {
      largest = { key: window.key, durationMinutes: window.durationMinutes };
    }
  }
  return largest;
}

interface FollowedWindow extends StatsLimitWindow {
  /** When the use last climbed. */
  changedAt: number;
  /** The newest reading that agreed with the use so far. */
  seenAt: number;
}

interface Climb {
  amount: number;
  from: number;
  to: number;
}

type Climbed = (amount: number, from: number, to: number) => void;

/** Reset times jitter between readings of one window; beyond this they name different windows. */
function resetTolerance(reading: StatsLimitWindow) {
  return Math.min(HOUR_MS, (reading.durationMinutes ?? 0) * 60_000 / 10);
}

/** Whether both readings name one window, as far as their reset times can say. */
function sameReset(state: StatsLimitWindow, reading: StatsLimitWindow) {
  return reading.resetsAt === null || state.resetsAt === null || Math.abs(reading.resetsAt - state.resetsAt) <= resetTolerance(reading);
}

/** A large drop while the reset time stays put: a reset spent before the window's end. */
function resetEarly(state: StatsLimitWindow, reading: StatsLimitWindow) {
  return sameReset(state, reading) && reading.usedPercent < state.usedPercent / 2 && state.usedPercent - reading.usedPercent >= EARLY_RESET_DROP;
}

/**
 * A fixed window's use only climbs until it resets: older windows and slightly lower readings are stale, a later reset
 * or a large drop starts a new window, and that window's use since it opened counts.
 */
function advanceFixed(state: FollowedWindow, reading: StatsLimitWindow, at: number, climb: Climbed): FollowedWindow {
  const durationMs = (reading.durationMinutes ?? 0) * 60_000;
  const tolerance = resetTolerance(reading);
  const known = reading.resetsAt !== null && state.resetsAt !== null;
  if (known && reading.resetsAt! < state.resetsAt! - tolerance) return state;
  const dropped = resetEarly(state, reading);
  const renewed = (known && reading.resetsAt! > state.resetsAt! + tolerance) || dropped;
  if (renewed) {
    const startedAt = reading.resetsAt !== null && durationMs ? reading.resetsAt - durationMs : state.seenAt;
    climb(reading.usedPercent, Math.max(startedAt, state.seenAt, at - SPREAD_CAP_MS), at);
    return { ...reading, changedAt: at, seenAt: at };
  }
  if (reading.usedPercent < state.usedPercent) return state;
  const climbed = reading.usedPercent > state.usedPercent;
  // A gap longer than the cap says nothing about when the use happened, so it spreads over the whole gap.
  if (climbed) climb(reading.usedPercent - state.usedPercent, Math.min(state.seenAt, Math.max(state.changedAt, at - SPREAD_CAP_MS)), at);
  // Reset times jitter between readings; following the newest keeps the drift from adding up into a false reset.
  return { ...state, usedPercent: reading.usedPercent, resetsAt: reading.resetsAt ?? state.resetsAt, changedAt: climbed ? at : state.changedAt, seenAt: at };
}

/**
 * A refilling window gives back `refill.percent` each step, and its reset is the next step, so the steps between two
 * readings say how much returned: anything used beyond that is spend. A reading from an earlier step, or lower within
 * one step, is stale; a drop beyond the refills is a reset spent early, which is not spend.
 */
function advanceRefilling(state: FollowedWindow, reading: StatsLimitWindow & { refill: NonNullable<StatsLimitWindow["refill"]> },
  at: number, climb: Climbed): FollowedWindow {
  const stepMs = reading.refill.everyMins * 60_000;
  const steps = reading.resetsAt !== null && state.resetsAt !== null ? Math.round((reading.resetsAt - state.resetsAt) / stepMs) : null;
  if (steps !== null && steps < 0) return state;
  const expected = Math.max(0, state.usedPercent - (steps ?? 0) * reading.refill.percent);
  if (reading.usedPercent < expected) return steps ? { ...reading, changedAt: at, seenAt: at } : state;
  const climbed = reading.usedPercent > expected;
  if (climbed) climb(reading.usedPercent - expected, Math.min(state.seenAt, Math.max(state.changedAt, at - SPREAD_CAP_MS)), at);
  return { ...reading, changedAt: climbed ? at : state.changedAt, seenAt: at };
}

/**
 * Readings come from several processes and can lag, so a window is followed by its key; each climb is spread back to
 * the previous climb, since use is reported in whole steps that accrued over that time.
 */
function followWindow(samples: readonly Sample[], key: string, onClimb?: (climb: Climb) => void) {
  let state: FollowedWindow | null = null;
  const climb: Climbed = (amount, from, to) => {
    if (amount > 0) onClimb?.({ amount, from: Math.min(from, to), to });
  };
  const inner = new Map<string, StatsLimitWindow>();
  /** Points of this window that allowances inside it gave back by resetting early, until a reading shows them returned. */
  let returned = 0;
  for (const sample of samples) {
    for (const allowance of sample.windows) {
      if (allowance.within?.key !== key) continue;
      const before = inner.get(allowance.key);
      if (before && resetEarly(before, allowance)) returned += (before.usedPercent - allowance.usedPercent) * allowance.within.percent / 100;
      inner.set(allowance.key, allowance);
    }
    const reading = sample.windows.find((window) => window.key === key);
    const at = sample.observedAt;
    if (!reading) continue;
    // Nothing earlier compares across a changed length or refill, so such a reading only sets where it stands.
    if (!state || reading.durationMinutes !== state.durationMinutes || Boolean(reading.refill) !== Boolean(state.refill)) {
      state = { ...reading, changedAt: at, seenAt: at };
      returned = 0;
      continue;
    }
    // A lower reading within what an allowance returned is that return landing, not a stale reading.
    const fell = state.usedPercent - reading.usedPercent;
    if (returned > 0 && fell > 0 && fell <= returned + RETURN_SLACK && sameReset(state, reading)) {
      state = { ...state, usedPercent: reading.usedPercent, changedAt: at, seenAt: at };
      returned = 0;
      continue;
    }
    const stood = state.usedPercent;
    state = reading.refill ? advanceRefilling(state, { ...reading, refill: reading.refill }, at, climb) : advanceFixed(state, reading, at, climb);
    // A window that started over already holds whatever its allowances returned.
    if (state.usedPercent < stood) returned = 0;
  }
  return state;
}

/**
 * Where one window stands now, ignoring stale readings; null when the newest sample no longer reports it. A fixed window
 * whose reset has passed stands reset, and a refilling one has had the refills since its last reading.
 */
export function currentLimitWindow(samples: readonly Sample[], key: string, now: number): StatsLimitWindow | null {
  const latest = samples.at(-1)?.windows.some((window) => window.key === key);
  const state = latest ? followWindow(samples, key) : null;
  if (!state) return null;
  const { changedAt: _changed, seenAt: _seen, ...window } = state;
  if (window.resetsAt === null || window.resetsAt > now) return window;
  if (!window.refill) return { ...window, usedPercent: 0, resetsAt: null };
  const stepMs = window.refill.everyMins * 60_000;
  const steps = Math.floor((now - window.resetsAt) / stepMs) + 1;
  return { ...window, usedPercent: Math.max(0, window.usedPercent - steps * window.refill.percent), resetsAt: window.resetsAt + steps * stepMs };
}

/** One window a limit card draws: where it stands now, its readings since it opened, and recent daily spend. */
export interface LimitWindowState {
  window: WorkbenchRateLimitWindow;
  /** Readings since the window opened (a refilling window: the last week), oldest first. */
  history: readonly { at: number; usedPercent: number }[];
  /** Recent daily use of a refilling window, when history can say. */
  spentPerDay: number | null;
}

/** Only the newest sample decides which windows exist; each stands where `currentLimitWindow` puts it. */
export function currentLimitWindows(limit: Limit, now: number): LimitWindowState[] {
  return (limit.samples.at(-1)?.windows ?? []).flatMap(({ key }) => {
    const window = currentLimitWindow(limit.samples, key, now);
    if (!window) return [];
    // A refilling window has no opening, so its last week of readings stands in.
    const startsAt = window.refill ? now - 7 * DAY_MS
      : window.resetsAt !== null && window.durationMinutes ? window.resetsAt - window.durationMinutes * 60_000 : 0;
    return [{
      window: {
        key, label: window.label, usedPercent: window.usedPercent, durationMins: window.durationMinutes,
        resetsAt: window.resetsAt, refill: window.refill, models: window.models, within: window.within,
      },
      history: limit.samples.flatMap((sample) => {
        const reading = sample.windows.find((candidate) => candidate.key === key);
        return reading && sample.observedAt >= startsAt ? [{ at: sample.observedAt, usedPercent: reading.usedPercent }] : [];
      }),
      spentPerDay: window.refill ? limitSpentPerDay(limit.samples, key, now) : null,
    }];
  });
}

type LimitReading = LimitWindowState["history"][number];

/**
 * Use only falls when a reset or refill lands, and no reading in between saw when; so the earlier reading holds until
 * the one that saw the fall, instead of sloping back up across time nobody sampled.
 */
export function limitBurndownPoints(readings: readonly LimitReading[]): LimitReading[] {
  return readings.flatMap((reading, index) => {
    const before = readings[index - 1];
    return before && reading.usedPercent < before.usedPercent ? [{ at: reading.at, usedPercent: before.usedPercent }, reading] : [reading];
  });
}

/** How much of one window was used within each bucket. Buckets before the first sample are unknown (null). */
export function limitUsageByBucket(samples: readonly Sample[], key: string, buckets: StatsLimitBuckets) {
  const bucketOf = (at: number) => Math.floor((at - buckets.startedAt) / buckets.bucketMs);
  const firstKnown = samples.length ? Math.max(0, bucketOf(samples[0]!.observedAt)) : buckets.count;
  const values = Array.from({ length: buckets.count }, (_, index): number | null => index >= firstKnown ? 0 : null);
  const add = (index: number, amount: number) => {
    if (index >= 0 && index < buckets.count) values[index] = (values[index] ?? 0) + amount;
  };
  followWindow(samples, key, ({ amount, from, to }) => {
    if (to <= from) {
      add(bucketOf(to), amount);
      return;
    }
    for (let index = bucketOf(from); index <= bucketOf(to); index++) {
      const start = buckets.startedAt + index * buckets.bucketMs;
      const overlap = Math.min(to, start + buckets.bucketMs) - Math.max(from, start);
      if (overlap > 0) add(index, amount * overlap / (to - from));
    }
  });
  return values;
}

/** Use per day over the last day of readings; null until readings span an hour, which is too little to say. */
export function limitSpentPerDay(samples: readonly Sample[], key: string, now: number) {
  const since = Math.max(now - DAY_MS, samples[0]?.observedAt ?? now);
  if (now - since < HOUR_MS) return null;
  let spent = 0;
  followWindow(samples, key, ({ amount, from, to }) => {
    if (to <= since) return;
    spent += to <= from ? amount : amount * (to - Math.max(from, since)) / (to - from);
  });
  return spent * DAY_MS / (now - since);
}

export type LimitAccountName = AccountName;

/** Limits without a known account come from separate machines, so each counts as its own account. */
const accountKey = (limit: Limit, index: number) => `${limit.harness}\0${limit.account?.key ?? `#${index}`}`;

/**
 * Names, aligned with `limits`, only where a provider shows more than one account. Labels are private, so each shows
 * just enough of its start to tell it from the others.
 */
export function limitAccountNames(limits: readonly Limit[]): (LimitAccountName | null)[] {
  const keysByHarness = new Map<WorkbenchHarness, Set<string>>();
  limits.forEach((limit, index) => {
    keysByHarness.set(limit.harness, (keysByHarness.get(limit.harness) ?? new Set()).add(accountKey(limit, index)));
  });
  const full = (limit: Limit) => limit.account
    ? limit.account.label ?? `account ${limit.account.key.slice(0, 4)}`
    : "unknown account";
  return limits.map((limit) => {
    if ((keysByHarness.get(limit.harness)?.size ?? 0) < 2) return null;
    const name = full(limit);
    if (!limit.account?.label) return { short: name, full: name };
    const others = [...new Set(limits.filter((other) => other.harness === limit.harness && other.account?.label
      && other.account.key !== limit.account?.key).map((other) => other.account!.label!))];
    return AccountName.mask(name, others);
  });
}

/** Each account follows its limit with the longest window; windows without a duration cannot scale. */
export function providerWeeklyUsage(limits: readonly Limit[], buckets: StatsLimitBuckets) {
  const names = limitAccountNames(limits);
  const chosen = new Map<string, { harness: WorkbenchHarness; name: LimitAccountName | null; limit: Limit; key: string; durationMinutes: number }>();
  limits.forEach((limit, index) => {
    const window = largestLimitWindow(limit);
    if (!window?.durationMinutes) return;
    const key = accountKey(limit, index);
    const current = chosen.get(key);
    if (!current || window.durationMinutes > current.durationMinutes) {
      chosen.set(key, { harness: limit.harness, name: names[index] ?? null, limit, key: window.key, durationMinutes: window.durationMinutes });
    }
  });
  return [...chosen].sort(([left], [right]) => left.localeCompare(right)).map(([key, { harness, name, limit, key: windowKey, durationMinutes }]) => ({
    key, harness, name,
    values: limitUsageByBucket(limit.samples, windowKey, buckets).map((value) => value === null ? null : value * durationMinutes / WEEK_MINUTES),
  }));
}
