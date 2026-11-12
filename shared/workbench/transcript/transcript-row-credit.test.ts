/* No production exports. Tests protect counting transcript windows in visible rows, bounded inside long runs of work. */
import assert from "node:assert/strict";
import { test } from "node:test";

import { countTranscriptRows, RUN_ITEMS_PER_ROW, selectNewestTranscriptRows } from "./transcript-row-credit.ts";

const run = (length: number) => Array.from({ length }, (_, index) => index % 3 ? "operation" : "reasoning");

test("a short stretch of agent work counts as one row, standalone items one each", () => {
  const types = ["userMessage", ...run(RUN_ITEMS_PER_ROW - 1), "assistantMessage", "userMessage", ...run(5), "assistantMessage"];
  assert.equal(selectNewestTranscriptRows(types, 1), types.length - 1);
  assert.equal(selectNewestTranscriptRows(types, 2), types.length - 6, "the newest run is one row");
  assert.equal(selectNewestTranscriptRows(types, 5), 1, "the older run is one row, taken whole");
  assert.equal(selectNewestTranscriptRows(types, 6), 0);
  assert.equal(selectNewestTranscriptRows(types, 50), 0);
});

test("a long stretch of agent work spends credit per bounded slice, so a window can start inside it", () => {
  const types = ["userMessage", ...run(7_000), "assistantMessage"];
  assert.equal(selectNewestTranscriptRows(types, 1), types.length - 1);
  assert.equal(selectNewestTranscriptRows(types, 2), types.length - 1 - RUN_ITEMS_PER_ROW);
  assert.equal(selectNewestTranscriptRows(types, 20), types.length - 1 - 19 * RUN_ITEMS_PER_ROW);
  assert.equal(selectNewestTranscriptRows(types, 1_000), 0);
});

test("counted rows match the credit that selects every item", () => {
  for (const types of [
    ["userMessage", ...run(7_000), "assistantMessage"],
    [...run(3), "questionnaire", ...run(RUN_ITEMS_PER_ROW * 2), "approval", ...run(2)],
  ]) {
    const rows = countTranscriptRows(types);
    assert.equal(selectNewestTranscriptRows(types, rows), 0);
    assert.ok(selectNewestTranscriptRows(types, rows - 1) > 0);
  }
});

test("standalone items between runs split them into separate rows", () => {
  const types = [...run(3), "questionnaire", ...run(4), "approval", ...run(2)];
  assert.equal(selectNewestTranscriptRows(types, 1), types.length - 2);
  assert.equal(selectNewestTranscriptRows(types, 3), types.length - 7);
  assert.equal(selectNewestTranscriptRows(types, 4), 3);
});
