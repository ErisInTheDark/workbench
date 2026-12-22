/* Exports: none. Protect hidden opening recognition, included-result transport and recovered handoffs. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  createCompactionContinueInput,
  createCompactionRequestInput,
  isWorkbenchCompactionContinueInput,
  isRecoveredCompactionHandoff,
  isWorkbenchCompactionRequestInput,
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
