/* Exports: none. Protect row facts travelling beside a tool's result and landing in the structured content its row reads. */
import assert from "node:assert/strict";
import test from "node:test";
import { mergeToolRowFacts, withToolRowFacts } from "./tool-row-facts.ts";

const content = [{ type: "text", text: "page" }];

test("row facts leave the caller's result alone and land in the stored structured content", () => {
  const meta = { "workbench/row": { recordKinds: ["commentary"] } };
  const sent = withToolRowFacts({ content, isError: false }, { recordKinds: ["commentary"] });
  assert.deepEqual(sent, { content, isError: false, _meta: meta }, "the caller reads only the text");
  assert.deepEqual(mergeToolRowFacts({ content, structuredContent: null, _meta: meta }), {
    content, structuredContent: { recordKinds: ["commentary"] }, _meta: null,
  });
  const bare = { content };
  assert.equal(withToolRowFacts(bare, {}), bare, "no facts adds no metadata");
  assert.deepEqual(withToolRowFacts(withToolRowFacts(bare, { kind: "timedOut" }), { command: "build" })._meta,
    { "workbench/row": { kind: "timedOut", command: "build" } }, "later facts join earlier ones");
});

test("row facts join a real structured result and keep other metadata", () => {
  const meta = { other: 1, "workbench/row": { subagentIdentities: [{ name: "Lily" }] } };
  const sent = withToolRowFacts({ content, structuredContent: { kind: "success" }, _meta: { other: 1 } }, { subagentIdentities: [{ name: "Lily" }] });
  assert.deepEqual(sent, { content, structuredContent: { kind: "success" }, _meta: meta });
  assert.deepEqual(mergeToolRowFacts({ content, structuredContent: { kind: "success" }, _meta: meta }), {
    content, structuredContent: { kind: "success", subagentIdentities: [{ name: "Lily" }] }, _meta: { other: 1 },
  });
});

test("results without row facts, or whose structured content cannot hold them, are stored as sent", () => {
  const plain = { content, structuredContent: { kind: "success" }, _meta: { other: 1 } };
  assert.equal(mergeToolRowFacts(plain), plain);
  const listed = { content, structuredContent: ["a"], _meta: { "workbench/row": { shellId: "s" } } };
  assert.equal(mergeToolRowFacts(listed), listed);
});
