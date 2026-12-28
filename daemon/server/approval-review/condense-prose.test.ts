/*
 * No production exports. Tests protect what condensing must never lose: negations and logic words, code, and the words that carry
 * meaning, while connectors, kaomoji and markup go.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { condenseProse } from "./condense-prose";

test("negations, limits and conditions survive, so a rule never flips", () => {
  const condensed = condenseProse("Do not delete the files unless the user asks, and never push without a review. Only run it if it's safe.");
  for (const word of ["not", "delete", "unless", "never", "push", "without", "Only", "if"]) assert.match(condensed, new RegExp(`\\b${word}\\b`, "u"), word);
  for (const word of ["the", "and", "a", "it's"]) assert.doesNotMatch(condensed, new RegExp(`(^|\\s)${word}(\\s|$)`, "iu"), word);
});

test("code stays exactly as written, inline and fenced", () => {
  const condensed = condenseProse("run `rm -rf ./dist && the build` then:\n\n```ps1\nRemove-Item -Recurse .\\the\\dist\n```");
  assert.match(condensed, /`rm -rf \.\/dist && the build`/u);
  assert.match(condensed, /```ps1\nRemove-Item -Recurse \.\\the\\dist\n```/u);
});

test("kaomoji, emoji, markup tags and repeated punctuation go while their words and titles stay", () => {
  const condensed = condenseProse([
    "yaaay tests are GREEN!!!! (ﾉ◕ヮ◕)ﾉ':･ﾟ✧ the cache is fixed,,,, ʚ♡ɞ",
    "<notice title=\"still risky\" color=\"purple\">The key is <icon color=\"red\" type=\"x\">expired</icon>.</notice>",
    "see #[daemon/server/x.ts:12] (my call)",
  ].join("\n"));
  assert.equal(condensed, ["tests GREEN! cache fixed,", "still risky: key expired.", "see daemon/server/x.ts:12 (call)"].join("\n"));
});
