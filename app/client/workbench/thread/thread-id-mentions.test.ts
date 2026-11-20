/*
 * No production exports. Tests protect which uuids in running text become thread mentions and which stay text.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { isThreadIdMention, splitThreadIdMentions } from "./thread-id-mentions";

const ID = "4148c9ad-75b2-4a22-9732-6cb8bb82f414";

test("standalone uuids split out of text, including at sentence ends and in brackets", () => {
  assert.deepEqual(splitThreadIdMentions(`see ${ID}.`), [
    { kind: "text", text: "see " }, { kind: "thread", threadId: ID }, { kind: "text", text: "." },
  ]);
  assert.deepEqual(splitThreadIdMentions(`(${ID}) and thread:${ID}`).filter(part => part.kind === "thread").length, 2);
});

test("uuids inside paths, file names and longer identifiers stay text", () => {
  for (const text of [
    `threads/${ID}/log`, `${ID}.jsonl`, `C:\\data\\${ID}`, `x${ID}`, `${ID}-extra`, `subagent-${ID}`, `${ID}abc`,
  ]) {
    assert.deepEqual(splitThreadIdMentions(text), [{ kind: "text", text }], text);
  }
});

test("a whole string is a mention only when it is exactly one uuid", () => {
  assert.equal(isThreadIdMention(ID), true);
  assert.equal(isThreadIdMention(`${ID} `), false);
  assert.equal(isThreadIdMention("not-a-uuid"), false);
});
