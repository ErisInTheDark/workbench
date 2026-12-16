import assert from "node:assert/strict";
import { test } from "node:test";
import { ThreadDetails } from "./thread-details.ts";

test("normalizing keeps known showable entries once and drops everything else on its own", () => {
  assert.deepEqual(ThreadDetails.normalize([
    { surface: "rows", status: "working", detail: "stash" },
    { surface: "rows", status: "working", detail: "stash" },
    { surface: "rows", status: "working", detail: "sparkles" },
    { surface: "rows", status: "working", detail: "feedback" },
    { surface: "subagentTabs", status: "finished", detail: "time" },
    { surface: "subagentTabs", status: "finished", detail: "claims" },
    "junk",
  ]), [
    { surface: "rows", status: "working", detail: "stash" },
    { surface: "subagentTabs", status: "finished", detail: "claims" },
  ]);
  assert.deepEqual(ThreadDetails.normalize("junk"), []);
});

test("a display reads only its own surface and status, and a thread without a status hides nothing", () => {
  const hidden = [
    { surface: "rows", status: "working", detail: "stash" },
    { surface: "rows", status: "finished", detail: "claims" },
    { surface: "subagentTabs", status: "working", detail: "todos" },
  ] as const;
  assert.deepEqual([...ThreadDetails.hiddenFor(hidden, "rows", "working")], ["stash"]);
  assert.deepEqual([...ThreadDetails.hiddenFor(hidden, "subagentTabs", "working")], ["todos"]);
  assert.deepEqual([...ThreadDetails.hiddenFor(hidden, "rows", null)], []);
});

test("waiting threads share the working list and stopped ones the finished list", () => {
  assert.equal(ThreadDetails.statusOf("working"), "working");
  assert.equal(ThreadDetails.statusOf("needsAttention"), "needsAttention");
  assert.equal(ThreadDetails.statusOf("completed"), "finished");
  assert.equal(ThreadDetails.statusOf("stopped"), "finished");
  assert.equal(ThreadDetails.statusOf(null), null);
});
