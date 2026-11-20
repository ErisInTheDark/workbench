/*
 * No production exports. Node tests protect DeepSeek peak hours.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { isDeepSeekPeak } from "./deepseek-flash-prices.ts";

test("peak is weekday 01-04 and 06-10 UTC", () => {
  const monday = (hour: number) => Date.UTC(2026, 10, 16, hour);
  assert.deepEqual([0, 1, 3, 4, 5, 6, 9, 10].map((hour) => isDeepSeekPeak(monday(hour))), [false, true, true, false, false, true, true, false]);
  assert.equal(isDeepSeekPeak(Date.UTC(2026, 10, 15, 7)), false);
});
