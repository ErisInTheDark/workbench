/*
 * No production exports. Regression wards protect which turns read as carrying on the turn above them.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { createCompactionContinueInput } from "workbench-shared/workbench/thread/thread-compaction-handoff";

import { continuesPreviousTurn } from "./thread-turn-continuation";

const said = (id: string, text: string): Extract<ThreadItem, { type: "userMessage" }> => ({
  clientId: null, content: [{ text, text_elements: [], type: "text" }], id, type: "userMessage",
});
const compaction = (handoff: boolean): ThreadItem => ({
  id: "compaction", status: "completed", type: "contextCompaction", ...handoff ? { handoff: { narrativeFrom: null, text: "notes" } } : {},
});
const opening = (...items: ThreadItem[]) => ({ items });

test("the fresh session after a Workbench compaction carries on its turn, whatever opens it", () => {
  const compacted = opening(said("ask", "fix it"), compaction(true));
  assert.equal(continuesPreviousTurn(opening(said("queued", "also this"), said("queued-2", "and that")), compacted), true);
  assert.equal(continuesPreviousTurn(opening({ ...said("resume", ""), content: createCompactionContinueInput("go on") }), compacted), true);
});

test("a new message after ordinary work, or after a native compaction, starts a new turn", () => {
  assert.equal(continuesPreviousTurn(opening(said("next", "thanks")), opening(said("ask", "fix it"))), false);
  assert.equal(continuesPreviousTurn(opening(said("next", "thanks")), opening(said("ask", "fix it"), compaction(false))), false);
  assert.equal(continuesPreviousTurn(opening(said("next", "thanks")), null), false);
});

test("a continuation opening reads as carrying on even when the turn above is not loaded", () => {
  assert.equal(continuesPreviousTurn(opening({ ...said("resume", ""), content: createCompactionContinueInput("go on") }), null), true);
});
