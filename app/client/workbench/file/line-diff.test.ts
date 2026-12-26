/*
 * No exports. Wards for line diffs: rows rebuild both texts, and line changes mark added, modified and removed lines.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { lineChanges, lineDiff } from "./line-diff";

test("a line diff's rows rebuild both texts", () => {
  const before = "a\nb\nc\nd\ne\n";
  const after = "a\nB\nc\ne\nf\n";
  const { rows } = lineDiff(before, after);
  const side = (keep: "-" | "+") => rows.filter(([mark]) => mark === " " || mark === keep).map(([, line]) => `${line}\n`).join("");
  assert.equal(side("-"), before);
  assert.equal(side("+"), after);
});

test("added lines replace removed ones in order, and only removals with no added line mark where they were", () => {
  assert.deepEqual(lineChanges("a\nold\nz\n", "a\nnew\nmore\nz\n"), {
    changes: [null, "modified", "added", null], removedBefore: new Set(),
  });
  assert.deepEqual(lineChanges("a\nx\ny\nz\n", "a\nX\nz\n"), {
    changes: [null, "modified", null], removedBefore: new Set(),
  });
  assert.deepEqual(lineChanges("a\nb\n", "a\n"), { changes: [null], removedBefore: new Set([1]) });
});
