/*
 * No production exports. Protect that limit use is inferred only from climbs within one window (stale and older-window
 * readings never count), that a refilling window's refills are neither resets nor spend, that an allowance's early
 * reset frees its share of the wider window, that passed resets stand reset, that use spreads over the time it accrued, nests fine buckets inside days, scales to a week of allowance, and
 * names accounts privately per provider, and that a burndown holds through unsampled time before a reset lands.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  currentLimitWindow, currentLimitWindows, limitAccountNames, limitBurndownPoints, limitResolution, limitSpentPerDay, limitUsageByBucket, providerWeeklyUsage,
  type StatsLimitWindow,
} from "./stats-limit-usage";

const hour = 3_600_000;
const day = 24 * hour;
const week = 7 * 24 * 60;
const hours = { startedAt: 0, bucketMs: hour, count: 6 };
const window = (usedPercent: number, resetsAt: number | null, durationMinutes: number | null, extra: Partial<StatsLimitWindow> = {}): StatsLimitWindow =>
  ({ key: "weekly", label: "Weekly", durationMinutes, resetsAt, usedPercent, refill: null, ...extra });
const sample = (observedAt: number, usedPercent: number, resetsAt: number | null = 10 * day, durationMinutes = week) => ({
  observedAt, windows: [window(usedPercent, resetsAt, durationMinutes)],
});
const round = (values: readonly (number | null)[]) => values.map((value) => value === null ? null : Math.round(value * 100) / 100);
const limit = (samples: ReturnType<typeof sample>[], extra: object = {}) => ({
  harness: "codex" as const, limitId: "codex", limitName: null, confirmedAt: 0, current: true, samples, ...extra,
});

test("an old window still reported after an early reset never counts as use", () => {
  const samples = [
    sample(0.5 * hour, 95), sample(1.2 * hour, 96),
    // The week reset early; one source keeps reporting the old window beside the new one.
    sample(2.5 * hour, 0, 17 * day), sample(2.6 * hour, 96), sample(3.5 * hour, 0, 17 * day), sample(4.5 * hour, 96),
  ];
  // Only the 95% -> 96% climb counts, spread back across the 0.7h it accrued over.
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [0.71, 0.29, 0, 0, 0, 0]);
  assert.equal(currentLimitWindow(samples, "weekly", 5 * hour)?.usedPercent, 0);
});

test("lagging lower readings within a window neither count nor let their recovery count again", () => {
  const samples = [sample(0.5 * hour, 40), sample(0.6 * hour, 41), sample(0.7 * hour, 39), sample(0.8 * hour, 41), sample(0.9 * hour, 40)];
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [1, 0, 0, 0, 0, 0]);
  assert.equal(currentLimitWindow(samples, "weekly", hour)?.usedPercent, 41);
});

test("a large drop within the same window is an early reset, and use since then counts", () => {
  // The reset time stays put when a plan reset is spent mid-week.
  const samples = [sample(0.5 * hour, 98), sample(2.5 * hour, 0), sample(3.5 * hour, 28)];
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [0, 0, 14, 14, 0, 0]);
});

test("a climb spreads back to the previous climb, never more than three hours", () => {
  // Steady work reported in whole steps: 1% at 2h after the last step at 0h spreads over both hours.
  assert.deepEqual(round(limitUsageByBucket([sample(0, 10), sample(hour, 10), sample(2 * hour, 11)], "weekly", hours)), [0.5, 0.5, 0, 0, 0, 0]);
  // A step five hours after the last only reaches back three.
  assert.deepEqual(
    round(limitUsageByBucket([sample(0, 10), sample(4 * hour, 10), sample(5 * hour, 13)], "weekly", hours)),
    [0, 0, 1, 1, 1, 0],
  );
});

test("a new window counts what was used since its reset", () => {
  const samples = [sample(0.5 * hour, 80, 3 * hour), sample(3.5 * hour, 6, 3 * hour + 7 * day)];
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [0, 0, 0, 6, 0, 0]);
});

test("buckets before the first reading are unknown, and readings from a replaced window do not compare", () => {
  const values = limitUsageByBucket([sample(1.2 * hour, 10), sample(2.2 * hour, 30, 10 * day, 300)], "weekly", hours);
  assert.deepEqual(values, [null, 0, 0, 0, 0, 0]);
});

test("a fixed window whose reset has passed stands reset, not at its last use", () => {
  const samples = [sample(0.5 * hour, 60, 2 * hour)];
  assert.deepEqual(currentLimitWindow(samples, "weekly", hour), window(60, 2 * hour, week));
  assert.deepEqual(currentLimitWindow(samples, "weekly", 3 * hour), window(0, null, week));
});

const refill = { percent: 2, everyMins: 120 };
const refilling = (observedAt: number, usedPercent: number, nextRefillAt: number) => ({
  observedAt, windows: [window(usedPercent, nextRefillAt, week, { refill })],
});

test("a refill moves the next-refill time without counting as a new window's use", () => {
  // Nothing spent: each 2h refill gives back 2% and pushes the next refill 2h on.
  const samples = [refilling(0.5 * hour, 50, hour), refilling(1.5 * hour, 48, 3 * hour), refilling(3.5 * hour, 46, 5 * hour)];
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [0, 0, 0, 0, 0, 0]);
});

test("spend across a refill counts beyond what the refill gave back", () => {
  // 50% before the refill, 51% after it: the refill returned 2%, so 3% was spent.
  const samples = [refilling(0.5 * hour, 50, hour), refilling(1.5 * hour, 51, 3 * hour)];
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [1.5, 1.5, 0, 0, 0, 0]);
  assert.equal(Math.round(limitSpentPerDay(samples, "weekly", 1.5 * hour)!), 72);
});

test("a stale reading from before a refill neither counts nor rolls the window back", () => {
  const samples = [refilling(0.5 * hour, 50, hour), refilling(1.5 * hour, 48, 3 * hour), refilling(1.6 * hour, 50, hour), refilling(1.7 * hour, 48, 3 * hour)];
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [0, 0, 0, 0, 0, 0]);
  assert.equal(currentLimitWindow(samples, "weekly", 2 * hour)?.usedPercent, 48);
});

test("a usage reset spent early is not spend, and a refilling window gains the refills since its last reading", () => {
  const samples = [refilling(0.5 * hour, 90, hour), refilling(1.5 * hour, 0, 3 * hour), refilling(2.5 * hour, 4, 3 * hour)];
  // Only the 4% since the reset counts, spread back to the reset reading.
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [0, 2, 2, 0, 0, 0]);
  // Two refills since the last reading, one at 3h and one at 5h.
  assert.deepEqual(currentLimitWindow(samples, "weekly", 5.5 * hour), window(0, 7 * hour, week, { refill }));
});

test("an allowance reset early gives its share of the wider window back, which is neither stale nor spend", () => {
  const fable = (usedPercent: number) => window(usedPercent, 10 * day, week, { key: "weekly-fable", label: "Fable", models: "Fable", within: { key: "weekly", percent: 50 } });
  const both = (observedAt: number, weekly: number, inner: number) => ({ observedAt, windows: [window(weekly, 10 * day, week), fable(inner)] });
  // Fable's reset returns its 80% (40 weekly points); the week fell by only 25, less than an early reset of its own.
  const samples = [both(0.5 * hour, 60, 80), both(1.5 * hour, 35, 0), both(2.5 * hour, 37, 4)];
  assert.equal(currentLimitWindow(samples, "weekly", 3 * hour)?.usedPercent, 37);
  assert.deepEqual(round(limitUsageByBucket(samples, "weekly", hours)), [0, 1, 1, 0, 0, 0]);
  // Without an allowance resetting, the same lower readings stay stale.
  const lagging = [both(0.5 * hour, 60, 80), both(1.5 * hour, 35, 80), both(2.5 * hour, 37, 80)];
  assert.equal(currentLimitWindow(lagging, "weekly", 3 * hour)?.usedPercent, 60);
});

test("a burndown holds its last reading until the one that saw use fall, while spend slopes between readings", () => {
  assert.deepEqual(limitBurndownPoints([
    { at: 0, usedPercent: 10 }, { at: hour, usedPercent: 80 }, { at: day, usedPercent: 9 }, { at: day + hour, usedPercent: 9 },
  ]), [
    { at: 0, usedPercent: 10 }, { at: hour, usedPercent: 80 }, { at: day, usedPercent: 80 }, { at: day, usedPercent: 9 },
    { at: day + hour, usedPercent: 9 },
  ]);
});

test("only the newest sample decides which windows a card shows", () => {
  const older = { observedAt: hour, windows: [window(40, null, week), window(12, null, 300, { key: "5h", label: "5h" })] };
  const newer = { observedAt: 2 * hour, windows: [window(45, null, week), window(20, null, 43_200, { key: "monthly", label: "Monthly" })] };
  assert.deepEqual(currentLimitWindows(limit([older, newer]), 3 * hour).map(({ window: { key, usedPercent } }) => [key, usedPercent]), [
    ["weekly", 45], ["monthly", 20],
  ]);
});

test("fine buckets stay as fine as the budget allows and nest inside days", () => {
  assert.equal(limitResolution(0, 7 * day).bucketMs, hour);
  for (const span of [7, 30, 90, 371].map((days) => days * day)) {
    const { bucketMs, count } = limitResolution(0, span);
    assert.ok(count <= 720);
    assert.equal(day % bucketMs, 0);
  }
});

test("accounts are named only beside their provider's other accounts, masked to the shortest start that tells them apart", () => {
  const account = (key: string, label: string | null) => limit([sample(0.1 * hour, 1), sample(0.5 * hour, 4)], { account: { key, label } });
  const limits = [
    account("a1b2c3", "chiri@example.com"), account("d4e5f6", "claude@example.com"), account("9f9f9f", null),
    { ...account("solo", "solo@example.com"), harness: "claude" as const },
  ];
  assert.deepEqual(limitAccountNames(limits), [
    { short: "ch***", full: "chiri@example.com" },
    { short: "cl***", full: "claude@example.com" },
    { short: "account 9f9f", full: "account 9f9f" },
    null,
  ]);
  const usage = providerWeeklyUsage(limits, hours);
  assert.equal(new Set(usage.map(({ key }) => key)).size, 4);
  assert.deepEqual(usage.find(({ name }) => name?.full === "chiri@example.com")?.values.map((value) => value === null ? null : Math.round(value)), [3, 0, 0, 0, 0, 0]);
});

test("each provider follows its longest window, scaled to a week of that allowance", () => {
  const monthly = 30 * 24 * 60;
  const both = (observedAt: number, fiveHour: number, month: number) => ({
    observedAt,
    windows: [window(fiveHour, null, 300, { key: "5h", label: "5h" }), window(month, null, monthly, { key: "monthly", label: "Monthly" })],
  });
  const usage = providerWeeklyUsage([
    limit([both(0.1 * hour, 0, 0), both(0.5 * hour, 50, 7)]),
    limit([sample(0.1 * hour, 0), sample(0.5 * hour, 3)], { harness: "claude", limitId: "claude" }),
  ], hours);
  assert.deepEqual(usage.map(({ harness }) => harness), ["claude", "codex"]);
  assert.deepEqual(round(usage[0]!.values), [3, 0, 0, 0, 0, 0]);
  assert.deepEqual(round(usage[1]!.values).map((value) => value === null ? null : Math.round(value * 10) / 10), [30, 0, 0, 0, 0, 0]);
});
