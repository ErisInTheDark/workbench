/*
 * No production exports. Regression wards for judging a limit window's pace: against an even pace to its reset, or a
 * refilling window's spend against its refill, and for which window a surface leads with.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import { compareLimitRelevance, isLimitConcerning, paceHeadroom, refillOutlook, windowPace } from "./rate-limit-pace";

const hour = 3_600_000;
const day = 24 * hour;
const week = 7 * 24 * 60;
const window = (key: string, durationMins: number, usedPercent: number, resetsIn: number, extra: Partial<WorkbenchRateLimitWindow> = {}) =>
  ({ key, label: key, durationMins, usedPercent, resetsAt: resetsIn, refill: null, ...extra }) satisfies WorkbenchRateLimitWindow;

test("a window spent faster than its reset allows runs out before it, and says when", () => {
  // Half the week gone, 62% used: the average burn empties it in about 2.1 more days, well before the reset.
  const pace = windowPace(window("weekly", week, 62, 3.5 * day), 0);
  assert.equal(pace.verdict, "runsOut");
  assert.equal(Math.round(pace.runsOutAt! / hour), Math.round(38 * 3.5 * 24 / 62));
  assert.equal(Math.round(paceHeadroom(window("weekly", week, 62, 3.5 * day), 0)!), -12);
});

test("early in a window one burst is not a projection", () => {
  assert.equal(windowPace(window("weekly", week, 4, 6.9 * day), 0).verdict, "even");
});

test("a refilling window is judged by spend against its refill, and fills by steps", () => {
  const weekly = window("weekly", week, 37, hour, { refill: { percent: 2, everyMins: 201.6 } });
  const outlook = refillOutlook(weekly, 0, 20);
  assert.equal(Math.round(outlook!.refillPerDay * 10) / 10, 14.3);
  assert.equal(outlook!.verdict, "runsOut");
  assert.equal(refillOutlook(weekly, 0, 9)?.verdict, "under");
  // 37% used returns in 19 steps; the first lands at the next refill.
  assert.equal(Math.round(outlook!.fullAt!), Math.round(hour + 18 * 201.6 * 60_000));
  assert.equal(refillOutlook(weekly, 0)?.verdict, "unknown", "without history nothing says how fast it is spent");
});

test("a worrying window leads; while all keep pace the longest leads", () => {
  const lead = (windows: WorkbenchRateLimitWindow[]) =>
    windows.map((value) => ({ window: value })).sort((left, right) => compareLimitRelevance(left, right, 0))[0]!.window.key;
  const comfortableFiveHour = window("5h", 300, 30, 3 * hour);
  assert.equal(lead([comfortableFiveHour, window("weekly", week, 2, 6.8 * day), window("monthly", 30 * 24 * 60, 16, 23 * day)]), "monthly");
  assert.equal(lead([window("5h", 300, 100, hour), window("weekly", week, 86, day)]), "5h");
  assert.equal(lead([comfortableFiveHour, window("weekly", week, 62, 3.5 * day)]), "weekly");
});

test("little left is worth a look whatever the pace", () => {
  const nearlySpent = window("weekly", week, 80, day);
  assert.equal(windowPace(nearlySpent, 0).verdict, "under");
  assert.ok(isLimitConcerning(nearlySpent, 0));
});
