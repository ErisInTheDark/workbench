/*
 * Exports:
 * - No production exports; Node tests cover held-steer ordering, which held steers show, and when each was sent.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import type { WorkbenchSteerHistoryEntry } from "../../types.ts";
import type { ThreadItem } from "./workbench-thread-items.ts";
import { createUndeliveredSteerItems } from "./thread-steer-history.ts";
import { getWorkbenchInputState } from "./thread-input-item.ts";

function entry(id: string, sequence: number, status: WorkbenchSteerHistoryEntry["status"]): WorkbenchSteerHistoryEntry {
  return {
    attemptedAt: 1, canonicalItemId: null, clientUserMessageId: id, dispatchSequence: sequence, entryKey: `turn-steer-client:${id}`,
    error: status === "failed" ? "failed" : null, input: [{ text: id, text_elements: [], type: "text" }], requestId: id,
    resolvedAt: status === "pending" ? null : 2, status, threadId: "thread", turnId: "turn",
  };
}

function shownClients(items: readonly ThreadItem[], entries: WorkbenchSteerHistoryEntry[]) {
  return createUndeliveredSteerItems(items, entries).items.map(item => item.clientId);
}

test("native pending history uses dispatch sequence rather than UUID order", () => {
  assert.deepEqual(shownClients([], [entry("z", 0, "pending"), entry("a", 1, "pending")]), ["z", "a"]);
});

test("held steers show with their status; sent and dismissed ones never do", () => {
  for (const status of ["pending", "failed", "interrupted"] as const) {
    const [item] = createUndeliveredSteerItems([], [{ ...entry("steer", 0, status), itemId: "held" }]).items;
    assert.equal(item?.id, "held");
    assert.deepEqual(getWorkbenchInputState(item!), { kind: "steer", status });
  }
  assert.deepEqual(shownClients([], [entry("sent", 0, "sent"), entry("dismissed", 1, "dismissed"), entry("failed", 2, "failed")]), ["failed"]);
});

test("each held steer is stamped with when it was sent", () => {
  const held = createUndeliveredSteerItems([], [{ ...entry("steer", 0, "pending"), itemId: "held", attemptedAt: 5_000 }]);
  assert.deepEqual(held.timeline.map(({ itemId, firstSeenAt }) => ({ itemId, firstSeenAt })), [{ itemId: "held", firstSeenAt: 5_000 }]);
});

test("native client identity suppresses terminal history after an item id alias changes", () => {
  const canonical: ThreadItem = {
    clientId: "failed", content: [{ text: "failed", text_elements: [], type: "text" }], id: "canonical-new", type: "userMessage",
  };
  assert.deepEqual(shownClients([canonical], [{ ...entry("failed", 0, "failed"), canonicalItemId: "canonical-old" }]), []);
});

test("legacy history retains attempted-time ordering and content compatibility", () => {
  const legacyA = { ...entry("z", 0, "pending"), attemptedAt: 1, clientUserMessageId: null, dispatchSequence: null, entryKey: "legacy-z" };
  const legacyB = { ...entry("a", 1, "pending"), attemptedAt: 2, clientUserMessageId: null, dispatchSequence: null, entryKey: "legacy-a" };
  assert.deepEqual(createUndeliveredSteerItems([], [legacyB, legacyA]).items.map(item => item.id), [
    "workbench:steer-history:pending:thread:legacy-z",
    "workbench:steer-history:pending:thread:legacy-a",
  ]);
  const canonical: ThreadItem = { clientId: null, content: legacyA.input, id: "canonical", type: "userMessage" };
  assert.deepEqual(createUndeliveredSteerItems([canonical], [legacyA]).items, []);
});
