/* Exports: none. Protect compaction pressure thresholds, hidden opening recognition, included-result transport and recovered handoffs. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  createCompactionContinueInput,
  createCompactionRequestInput,
  isWorkbenchCompactionContinueInput,
  isRecoveredCompactionHandoff,
  isWorkbenchCompactionRequestInput,
  readCompactionPressure,
  splitCompactionHandoff,
  wrapCompactionHandoff,
  wrapCompactionRecovery,
  wrapCompactionResult,
} from "./thread-compaction-handoff.ts";

test("a recovered handoff is told apart from an agent-written one and splits to its prose", () => {
  const recovered = wrapCompactionRecovery("## Narrative\nship it");
  assert.equal(isRecoveredCompactionHandoff(recovered), true);
  assert.equal(isRecoveredCompactionHandoff(wrapCompactionHandoff("## Narrative\nship it")), false);
  assert.deepEqual(splitCompactionHandoff(recovered), [{ kind: "text", text: "## Narrative\nship it" }]);
});

test("reminders start at the lower of the selected window and 100k below the full window", () => {
  const full = { fullTokens: 1_000_000, selectedTokens: null };
  assert.equal(readCompactionPressure(899_999, full), "none");
  assert.equal(readCompactionPressure(900_000, full), "notice");
  const selected = { fullTokens: 1_000_000, selectedTokens: 400_000 };
  assert.equal(readCompactionPressure(399_999, selected), "none");
  assert.equal(readCompactionPressure(400_000, selected), "notice");
  assert.equal(readCompactionPressure(400_000, { fullTokens: 1_000_000, selectedTokens: 1_000_000 }), "none");
});

test("force starts 50k below the full window even when a selected window is larger", () => {
  assert.equal(readCompactionPressure(949_999, { fullTokens: 1_000_000, selectedTokens: 400_000 }), "notice");
  assert.equal(readCompactionPressure(950_000, { fullTokens: 1_000_000, selectedTokens: 400_000 }), "force");
  assert.equal(readCompactionPressure(78_000, { fullTokens: 128_000, selectedTokens: null }), "force");
});

test("hidden openings are recognised only alone in their reserved wrapper, whatever the instruction body says", () => {
  assert.equal(isWorkbenchCompactionRequestInput(createCompactionRequestInput("any edited wording")), true);
  assert.equal(isWorkbenchCompactionContinueInput(createCompactionContinueInput("")), true);
  assert.equal(isWorkbenchCompactionRequestInput(createCompactionContinueInput("body")), false);
  const sibling = { type: "text" as const, text: "visible", text_elements: [] };
  assert.equal(isWorkbenchCompactionContinueInput([...createCompactionContinueInput("body"), sibling]), false);
});

test("included results split back out of handoff text verbatim, in order, between prose", () => {
  const text = wrapCompactionHandoff([
    "## Narrative", "asked to ship", "",
    wrapCompactionResult("item-7", "line one\nline two"),
    wrapCompactionResult("item-9", "<b>raw</b>"),
    "## Notes", "keep the queue",
  ].join("\n"));
  const parts = splitCompactionHandoff(text);
  assert.deepEqual(parts.filter(part => part.kind === "result"), [
    { kind: "result", itemId: "item-7", text: "line one\nline two" },
    { kind: "result", itemId: "item-9", text: "<b>raw</b>" },
  ]);
  assert.match(parts[0]?.kind === "text" ? parts[0].text : "", /asked to ship/u);
  assert.match(parts.at(-1)?.kind === "text" ? parts.at(-1)!.text : "", /keep the queue/u);
});
