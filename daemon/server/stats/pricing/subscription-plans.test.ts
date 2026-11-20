/*
 * No production exports. Node tests protect how plans sharing a model pool into one scale per window.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { poolScale } from "./subscription-plans.ts";

const near = (actual: number, expected: number) => assert.ok(Math.abs(actual - expected) < 1e-12, `${actual} is not ${expected}`);

test("plans pool their cost over the API-priced usage they buy together", () => {
  const plans = [{ planUsd: 40, apiUsd: 200 }, { planUsd: 10, apiUsd: 100 }];
  near(poolScale(plans, true), 50 / 300);
  near(poolScale(plans, false), 50 / 300);
});

test("an allowance blind to off-peak discounts buys less API-priced usage off peak, raising the pooled scale", () => {
  const plans = [{ planUsd: 40, apiUsd: 200 }, { planUsd: 30, apiUsd: 251, offPeakApiUsd: 125.5 }];
  near(poolScale(plans, true), 70 / 451);
  near(poolScale(plans, false), 70 / 325.5);
});
