/* No production exports. Protect that a one-line summary never overflows: hidden items always leave room for their count. */
import assert from "node:assert/strict";
import test from "node:test";
import { fittingCount } from "./fitting-count";

const more = () => 20;

test("every item fits without reserving the count's room", () => {
  assert.equal(fittingCount([30, 30, 30], 10, 110, more), 3);
});

test("items that would leave no room for the count are left out with it", () => {
  // 30+10+30 = 70, plus gap and count = 100 fits; a third item would need 140.
  assert.equal(fittingCount([30, 30, 30, 30], 10, 100, more), 2);
  assert.equal(fittingCount([30, 30, 30, 30], 10, 99, more), 1);
});

test("one too-wide item leaves just the count", () => {
  assert.equal(fittingCount([200, 30], 10, 100, more), 0);
});
