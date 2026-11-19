/*
 * No production exports. Node tests protect how subscription plans combine into one effective DeepSeek rate per window.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { combineSubscriptionRates, isDeepSeekPeak, type DeepSeekFlashSubscription } from "./deepseek-flash-prices.ts";
import { rates } from "./model-price.ts";

const api = rates(0.3, 0.006, 1.2);
const plan = (planUsd: number, apiUsd: number, peakBilled: boolean): DeepSeekFlashSubscription => ({ name: "plan", planUsd, apiUsd, peakBilled });
const scaleOf = (combined: ReturnType<typeof combineSubscriptionRates>) => {
  const scales = [combined.input / api.input, combined.cachedInput / api.cachedInput, combined.output / api.output, combined.cacheWrite / api.cacheWrite];
  for (const scale of scales) assert.ok(Math.abs(scale - scales[0]!) < 1e-12, "every category scales alike");
  return scales[0]!;
};

test("plans pool their cost over the list-priced tokens they buy, which off-peak discounts double for peak-billed plans", () => {
  const plans = [plan(40, 200, true), plan(10, 100, true)];
  assert.ok(Math.abs(scaleOf(combineSubscriptionRates(api, plans, true)) - 50 / 300) < 1e-12);
  assert.ok(Math.abs(scaleOf(combineSubscriptionRates(api, plans, false)) - 50 / 600) < 1e-12);
});

test("a flat plan buys the same tokens at any hour, so only peak-billed plans move the blend", () => {
  const flat = [plan(30, 251, false)];
  assert.deepEqual(combineSubscriptionRates(api, flat, true), combineSubscriptionRates(api, flat, false));
  const mixed = [plan(40, 200, true), plan(30, 251, false)];
  assert.ok(Math.abs(scaleOf(combineSubscriptionRates(api, mixed, false)) - 70 / 651) < 1e-12);
});

test("peak is weekday 01-04 and 06-10 UTC", () => {
  const monday = (hour: number) => Date.UTC(2026, 10, 16, hour);
  assert.deepEqual([0, 1, 3, 4, 5, 6, 9, 10].map((hour) => isDeepSeekPeak(monday(hour))), [false, true, true, false, false, true, true, false]);
  assert.equal(isDeepSeekPeak(Date.UTC(2026, 10, 15, 7)), false);
});
