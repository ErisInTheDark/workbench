/* No exports. Protect native agy tool semantics from its structured arguments: read ranges, edit hunks placed only where the daemon found them, creates versus rewrites, claim denials, hidden focus updates and the title fallback. */
import assert from "node:assert/strict";
import test from "node:test";
import type { JsonValue, ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getAntigravityToolDisplay } from "./antigravity";
import { getNativeFileChanges, isNativeFileOperation } from "./native-file-changes";

type NativeItem = Extract<ThreadItem, { type: "dynamicToolCall" }>;

function item(tool: string, args: Record<string, JsonValue>, extra: Partial<NativeItem> = {}): NativeItem {
  return { type: "dynamicToolCall", id: "native", namespace: "antigravity", tool, arguments: args,
    status: "completed", success: true, contentItems: [], durationMs: 10, ...extra };
}

test("read_file names its file and line range", () => {
  const read = (args: Record<string, JsonValue>) => getAntigravityToolDisplay(item("read_file", args))?.summaryText;
  assert.equal(read({ Path: "src/a.ts" }), "Read src/a.ts");
  assert.equal(read({ Path: "src/a.ts", StartLine: 10, EndLine: 40 }), "Read lines 10-40 of src/a.ts");
  assert.equal(read({ Path: "src/a.ts", StartLine: 10 }), "Read from line 10 of src/a.ts");
  assert.equal(getAntigravityToolDisplay(item("read_file", { Path: "a.ts" }))?.summaryStats.readFiles, 1);
});

test("focus updates leave no row, steps keep their own item, and other tools show agy's title", () => {
  assert.equal(getAntigravityToolDisplay(item("update_focus", { focus: "Reading" }))?.omitFromDisplay, true);
  assert.equal(getAntigravityToolDisplay(item("update_steps", { steps: [] })), null);
  assert.equal(getAntigravityToolDisplay(item("search_web", { title: "Web search" }))?.summaryText, "Web search");
  assert.equal(getAntigravityToolDisplay(item("mystery", {}))?.summaryText, "mystery");
});

test("edit_file places each hunk where the daemon found it, shifting old lines by earlier edits", () => {
  const edit = item("edit_file", {
    Path: "a.ts",
    Edits: [{ Target: "e", Replacement: "E" }, { Target: "b", Replacement: "B1\nB2" }],
  }, { metadata: { editLineStarts: [6, 2] } });
  assert.ok(isNativeFileOperation(edit));
  const [change] = getNativeFileChanges(edit);
  assert.equal(change?.change.diff, ["@@ -5,1 +6,1 @@", "-e", "+E", "@@ -2,1 +2,2 @@", "-b", "+B1", "+B2"].join("\n"));
  assert.equal(change?.summaryTotals, undefined, "counts come from the diff");
});

test("edit_file without every line start shows counts only, never invented line numbers", () => {
  const edit = item("edit_file", { Path: "a.ts", Target: "a\nb", Replacement: "a\nc\nd" }, { metadata: { editLineStarts: [null] } });
  const [change] = getNativeFileChanges(edit);
  assert.equal(change?.change.diff, "");
  assert.deepEqual(change?.summaryTotals, { additions: 2, deletions: 1 });
});

test("write_file creates show their content, rewrites claim no diff, and claim denials fail as unclaimed", () => {
  const [created] = getNativeFileChanges(item("write_file", { Path: "n.ts", Content: "x\ny\n" }));
  assert.deepEqual([created?.change.kind, created?.change.diff], [{ type: "add" }, "@@ -0,0 +1,2 @@\n+x\n+y"]);
  const [rewritten] = getNativeFileChanges(item("write_file", { Path: "n.ts", Content: "x", Overwrite: true }));
  assert.deepEqual([rewritten?.change.kind.type, rewritten?.change.diff, rewritten?.presentationLabel], ["update", "", "Wrote"]);
  const [denied] = getNativeFileChanges(item("write_file", { Path: "n.ts", Content: "x" },
    { status: "failed", success: false, metadata: { workbenchFailureKind: "unclaimed" } }));
  assert.deepEqual([denied?.danger, denied?.failureKind, denied?.change.diff], [true, "unclaimed", ""]);
});
