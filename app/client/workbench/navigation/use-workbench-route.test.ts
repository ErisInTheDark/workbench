/*
 * No production exports. Regression tests protect launch canonicalisation and the remembered launch selection across
 * asynchronous app-state loading.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { WorkbenchClientStateRecord } from "workbench-shared/state/workbench-client-state";
import { LogicalProjectIdSchema } from "workbench-shared/workbench/identity";
import { canCanonicalizeWorkbenchRoute, projectSelectionToRemember } from "./use-workbench-route";

const picked = LogicalProjectIdSchema.parse("6f1d3c2a-8b4e-4f7a-9c1d-2e3f4a5b6c7d");
const saved: WorkbenchClientStateRecord[] = [{ kind: "lastProjectSelection", selectedProjectIds: [picked] }];

test("launch waits for app state without delaying other route canonicalisation", () => {
  assert.equal(canCanonicalizeWorkbenchRoute("/launch", false), false);
  assert.equal(canCanonicalizeWorkbenchRoute("/launch", true), true);
  assert.equal(canCanonicalizeWorkbenchRoute("/project/@/", false), true);
});

test("a launch drawn before app state loads never overwrites the remembered selection", () => {
  assert.equal(projectSelectionToRemember(null, null), undefined);
  assert.equal(projectSelectionToRemember([picked], null), undefined);
});

test("a loaded selection is remembered only when it differs from the saved one", () => {
  assert.equal(projectSelectionToRemember([picked], saved), undefined);
  assert.equal(projectSelectionToRemember(null, saved), null);
  assert.deepEqual(projectSelectionToRemember([picked], []), [picked]);
});
