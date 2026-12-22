/*
 * Tests:
 * - thread row section moves: reorder within a section, cross-section only into allowed priorities, settled kept apart.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { canMoveWorkbenchThreadRowToSection, type WorkbenchThreadRowDragPayload } from "./workbench-drag";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";

const row = (section: WorkbenchThreadRowDragPayload["section"], priorities: WorkbenchThreadRowDragPayload["priorities"]) => ({
  canWait: true,
  ownerProjectId: "project",
  priorities,
  projectSourceKey: fixtureIdentitySchemas.ThreadDisplayKeySchema.parse("thread:source"),
  section,
  sourceKey: "thread:source",
  target: { kind: "provider", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("source") },
  type: "home-thread-row",
} satisfies WorkbenchThreadRowDragPayload);

test("a row is offered only the sections it may move into, and may always reorder within its own", () => {
  const claimedIdle = row("main", ["pinned", "main"]);
  assert.equal(canMoveWorkbenchThreadRowToSection(claimedIdle, "pinned"), true);
  assert.equal(canMoveWorkbenchThreadRowToSection(claimedIdle, "snoozed"), false);
  assert.equal(canMoveWorkbenchThreadRowToSection(row("snoozed", ["pinned", "main"]), "snoozed"), true);
  assert.equal(canMoveWorkbenchThreadRowToSection(claimedIdle, "pinned", "other-project"), false);
});

test("settled rows reorder among themselves and nothing else crosses into or out of settled", () => {
  assert.equal(canMoveWorkbenchThreadRowToSection(row("settled", []), "settled"), true);
  assert.equal(canMoveWorkbenchThreadRowToSection(row("settled", []), "pinned"), false);
  assert.equal(canMoveWorkbenchThreadRowToSection(row("main", ["pinned", "main", "snoozed"]), "settled"), false);
});
