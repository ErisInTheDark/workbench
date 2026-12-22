/*
 * No exports. Save-guard sweep over markdown on disk: spaced and glued token pairs as bare paragraphs, and every token behind
 * each block prefix, must open, save without blocking or changing their words, and save again unchanged once reopened.
 */
import assert from "node:assert/strict";
import test from "node:test";
import MountedFilePanel from "./testing/MountedFilePanel";
import { markdownToHtml } from "./markdown/markdown-html-render";
import { renderedWords } from "./testing/editor-text";
import { checkReopenedFixpoint, checkSavedWords, reportSweep, type SweepFailure } from "./testing/save-guard-sweep";

const MARKDOWN_TOKENS = [
  "word", "**bold**", "*em*", "***both***", "`code`", "`a``b`", "<del>gone</del>", "<ins>new</ins>", "~~struck~~",
  "[link](https://example.test/)", "[rel](docs/a.md)", "<!-- note -->", "\\*", "snake_case", "2*3", "#hash", "a_b_",
  "a&nbsp;b", "<u data-mark=\"bad\">tagged</u>",
];
const MARKDOWN_PREFIXES = ["", "# ", "> ", "- ", "1. ", "- top\n  - "];

async function sweepMarkdown(markdowns: readonly string[]) {
  const failures: SweepFailure[] = [];
  for (const markdown of markdowns) {
    const panel = await MountedFilePanel.open(markdown);
    let saved: string | null;
    try {
      saved = await checkSavedWords(panel, markdown, renderedWords(markdownToHtml(markdown)), failures);
    } finally {
      panel.dispose();
    }
    if (saved !== null) await checkReopenedFixpoint(markdown, saved, failures);
  }
  assert.equal(failures.length, 0, reportSweep(failures, markdowns.length));
}

// Spaced and glued pairs probe delimiter interactions, which block prefixes do not change, so only bare lines cross them.
// Blank lines keep each pair its own paragraph, so one document carries every pair of a first token.
for (const first of MARKDOWN_TOKENS) {
  test(`${JSON.stringify(first)} token pairs save their words and stay stable`, () => sweepMarkdown([
    `${MARKDOWN_TOKENS.flatMap(second => [`${first} ${second}`, `${first}${second}`]).join("\n\n")}\n`,
  ]));
}

for (const prefix of MARKDOWN_PREFIXES.filter(Boolean)) {
  test(`every token behind ${JSON.stringify(prefix)} saves its words and stays stable`, () => sweepMarkdown(
    MARKDOWN_TOKENS.map(token => `${prefix}${token}\n`),
  ));
}
