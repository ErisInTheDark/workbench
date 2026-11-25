/* No exports. Protect when a pointer over the sidebar holds its placement. */
import assert from "node:assert/strict";
import test from "node:test";
import { SIDEBAR_HOLD_IDLE_MS, sidebarPointerHold } from "./sidebar-hold";

test("a moving pointer holds until it rests a full idle window", () => {
  assert.deepEqual(sidebarPointerHold({ inside: true, lastMoveAt: 100, now: 100 }), { held: true, releaseInMs: SIDEBAR_HOLD_IDLE_MS });
  assert.deepEqual(sidebarPointerHold({ inside: true, lastMoveAt: 100, now: 700 }), { held: true, releaseInMs: SIDEBAR_HOLD_IDLE_MS - 600 });
  assert.equal(sidebarPointerHold({ inside: true, lastMoveAt: 100, now: 100 + SIDEBAR_HOLD_IDLE_MS }).held, false);
});

test("a pointer outside the sidebar, or one that never moved there, holds nothing", () => {
  assert.equal(sidebarPointerHold({ inside: false, lastMoveAt: 100, now: 100 }).held, false);
  assert.equal(sidebarPointerHold({ inside: true, lastMoveAt: null, now: 100 }).held, false);
});
