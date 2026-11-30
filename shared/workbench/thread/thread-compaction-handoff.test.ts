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
  readCompactionWindow,
  splitCompactionHandoff,
  wrapCompactionHandoff,
  wrapCompactionHandoffSection,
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

test("an unselected window reminds at the model's default; no maximum means no window", () => {
  const model = { maxContextWindowTokens: 1_000_000, contextWindow: { defaultTokens: 500_000, maximumTokens: 1_000_000 } };
  assert.deepEqual(readCompactionWindow(model, null), { fullTokens: 1_000_000, selectedTokens: 500_000 });
  assert.deepEqual(readCompactionWindow(model, 800_000), { fullTokens: 1_000_000, selectedTokens: 800_000 });
  assert.deepEqual(readCompactionWindow({ maxContextWindowTokens: 272_000, contextWindow: null }, null), { fullTokens: 272_000, selectedTokens: null });
  assert.equal(readCompactionWindow({ maxContextWindowTokens: null }, 400_000), null);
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

test("legacy handoffs without sections split into prose and verbatim results, in order", () => {
  const text = wrapCompactionHandoff([
    "## Narrative", "asked to ship", "",
    wrapCompactionResult("item-7", "line one\nline two"),
    wrapCompactionResult("item-9", "<b>raw</b>"),
    "## Notes", "keep the queue",
  ].join("\n"));
  const blocks = splitCompactionHandoff(text);
  assert.deepEqual(blocks.filter(block => block.kind === "result"), [
    { kind: "result", itemId: "item-7", text: "line one\nline two" },
    { kind: "result", itemId: "item-9", text: "<b>raw</b>" },
  ]);
  const first = blocks[0];
  const last = blocks.at(-1);
  assert.match(first?.kind === "text" ? first.text : "", /asked to ship/u);
  assert.match(last?.kind === "text" ? last.text : "", /keep the queue/u);
});

test("sections split by name around their results, even when notes carry headings of their own", () => {
  const text = wrapCompactionHandoff([
    "Your context was compacted.",
    wrapCompactionHandoffSection("narrative", "<user-message ref=\"r1\">\nship it\n</user-message>"),
    wrapCompactionHandoffSection("results", wrapCompactionResult("item-7", "exit 1")),
    wrapCompactionHandoffSection("notes", "## State at compaction\nmid-way"),
    wrapCompactionHandoffSection("state", ""),
  ].join("\n\n"));
  const blocks = splitCompactionHandoff(text);
  assert.deepEqual(blocks.map(block => block.kind === "section" ? block.name : block.kind), ["text", "narrative", "results", "notes", "state"]);
  const section = (name: string) => blocks.find(block => block.kind === "section" && block.name === name);
  assert.deepEqual(section("results"), { kind: "section", name: "results", parts: [{ kind: "result", itemId: "item-7", text: "exit 1" }] });
  assert.deepEqual(section("notes"), { kind: "section", name: "notes", parts: [{ kind: "text", text: "## State at compaction\nmid-way" }] });
  assert.deepEqual(section("state"), { kind: "section", name: "state", parts: [{ kind: "text", text: "(none)" }] });
});
