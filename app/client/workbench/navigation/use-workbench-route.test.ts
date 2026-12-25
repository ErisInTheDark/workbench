/*
 * No production exports. Regression tests protect launch canonicalisation across asynchronous app-state loading.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { canCanonicalizeWorkbenchRoute } from "./use-workbench-route";

test("launch waits for app state without delaying other route canonicalisation", () => {
  assert.equal(canCanonicalizeWorkbenchRoute("/launch", false), false);
  assert.equal(canCanonicalizeWorkbenchRoute("/launch", true), true);
  assert.equal(canCanonicalizeWorkbenchRoute("/project/@/", false), true);
});
