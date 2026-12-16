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

test("the selected window is the force edge, with one notice and 10k warning marks below it", () => {
  const selected = { fullTokens: 1_000_000, selectedTokens: 400_000 };
  assert.deepEqual(readCompactionPressure(349_999, selected), { kind: "none" });
  assert.deepEqual(readCompactionPressure(350_000, selected), {
    kind: "notice", mark: 0, usedTokens: 350_000, leftTokens: 50_000, edgeTokens: 400_000,
  });
  assert.equal(readCompactionPressure(369_999, selected).kind, "notice");
  const marks = [370_000, 379_999, 380_000, 399_999].map(tokens => {
    const pressure = readCompactionPressure(tokens, selected);
    return pressure.kind === "warning" ? pressure.mark : null;
  });
  assert.deepEqual(marks, [1, 1, 2, 3]);
  assert.deepEqual(readCompactionPressure(400_000, selected), { kind: "force" });
});

test("notice and warning distances are a share of the edge held inside their bands", () => {
  const small = { fullTokens: 1_000_000, selectedTokens: 200_000 };
  assert.equal(readCompactionPressure(149_999, small).kind, "none");
  assert.equal(readCompactionPressure(150_000, small).kind, "notice");
  assert.equal(readCompactionPressure(170_000, small).kind, "warning");
  const largest = { fullTokens: 1_000_000, selectedTokens: null };
  assert.equal(readCompactionPressure(872_999, largest).kind, "none");
  assert.equal(readCompactionPressure(873_000, largest).kind, "notice");
  assert.equal(readCompactionPressure(921_499, largest).kind, "notice");
  assert.equal(readCompactionPressure(921_500, largest).kind, "warning");
});

test("an unselected window compacts at the model's default; no maximum means no window", () => {
  const model = { maxContextWindowTokens: 1_000_000, contextWindow: { defaultTokens: 500_000, maximumTokens: 1_000_000 } };
  assert.deepEqual(readCompactionWindow(model, null), { fullTokens: 1_000_000, selectedTokens: 500_000 });
  assert.deepEqual(readCompactionWindow(model, 800_000), { fullTokens: 1_000_000, selectedTokens: 800_000 });
  assert.deepEqual(readCompactionWindow({ maxContextWindowTokens: 272_000, contextWindow: null }, null), { fullTokens: 272_000, selectedTokens: null });
  assert.equal(readCompactionWindow({ maxContextWindowTokens: null }, 400_000), null);
});

test("the edge keeps 30k below the full window for the compaction itself", () => {
  const whole = { fullTokens: 1_000_000, selectedTokens: 1_000_000 };
  assert.equal(readCompactionPressure(969_999, whole).kind, "warning");
  assert.deepEqual(readCompactionPressure(970_000, whole), { kind: "force" });
  assert.deepEqual(readCompactionPressure(98_000, { fullTokens: 128_000, selectedTokens: null }), { kind: "force" });
  assert.deepEqual(readCompactionPressure(500_000, { fullTokens: 0, selectedTokens: null }), { kind: "none" });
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
