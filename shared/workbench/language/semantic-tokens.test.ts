/*
 * No production exports. Protects how other servers' tokens join dxlint's highlights.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { decodeSemanticTokens, encodeSemanticTokens, mergeSemanticTokens, translateSemanticTokens } from "./semantic-tokens";

const OURS = ["keyword", "variable-other", "variable-other-constant", "variable-other-property", "entity-name-type-class", "comment-line"];
const THEIRS = { tokenTypes: ["class", "variable", "property", "label"], tokenModifiers: ["declaration", "readonly"] };
const at = (line: number, character: number, length: number, type: string) => ({
  line, character, length, type: OURS.indexOf(type), modifiers: 0,
});

test("other servers' standard types become dxlint scopes, readonly variables constants, unknown types dropped", () => {
  const theirs = encodeSemanticTokens([
    { line: 0, character: 0, length: 4, type: 0, modifiers: 1 },
    { line: 0, character: 5, length: 1, type: 1, modifiers: 0 },
    { line: 1, character: 2, length: 3, type: 1, modifiers: 2 | 1 },
    { line: 1, character: 6, length: 3, type: 2, modifiers: 2 },
    { line: 2, character: 0, length: 5, type: 3, modifiers: 0 },
  ]);
  assert.deepEqual(translateSemanticTokens(theirs, THEIRS, OURS), [
    at(0, 0, 4, "entity-name-type-class"), at(0, 5, 1, "variable-other"),
    at(1, 2, 3, "variable-other-constant"), at(1, 6, 3, "variable-other-property"),
  ]);
});

test("where both colour the same text the other server wins, elsewhere dxlint's tokens stay", () => {
  const ours = encodeSemanticTokens([
    at(0, 1, 5, "keyword"), at(0, 7, 7, "variable-other"), at(0, 19, 4, "comment-line"),
    at(1, 1, 5, "keyword"), at(1, 7, 5, "variable-other"),
  ]);
  const theirs = [at(0, 7, 7, "variable-other-property"), at(1, 7, 5, "variable-other-property")];
  assert.deepEqual(decodeSemanticTokens(mergeSemanticTokens(ours, theirs)), [
    at(0, 1, 5, "keyword"), at(0, 7, 7, "variable-other-property"), at(0, 19, 4, "comment-line"),
    at(1, 1, 5, "keyword"), at(1, 7, 5, "variable-other-property"),
  ]);
});
