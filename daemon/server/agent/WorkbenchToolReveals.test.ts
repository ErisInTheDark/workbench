/*
 * No production exports. Tests that tools are revealed once per agent context and again after a fresh context forgets.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import WorkbenchToolReveals from "./WorkbenchToolReveals";

function harness() {
  let revealed: readonly string[] = [];
  const reveals = new WorkbenchToolReveals({
    readRevealed: async () => revealed,
    noteRevealed: async (_threadId, ids) => { revealed = ids; },
    describe: ids => ids.filter(id => id !== "unknown").map(id => `wb/${id}`).join("\n"),
  });
  return { reveals, freshContext: () => { revealed = []; } };
}

test("a context is shown each tool once, only the tools it has not seen yet", async () => {
  const { reveals } = harness();
  assert.match(await reveals.reveal("thread", ["a", "b"]), /wb\/a\nwb\/b/u);
  assert.equal(await reveals.reveal("thread", ["a", "b"]), "");
  const later = await reveals.reveal("thread", ["b", "c"]);
  assert.doesNotMatch(later, /wb\/b/u);
  assert.match(later, /wb\/c/u);
});

test("a fresh context is shown everything again, and unknown tools are never recorded as shown", async () => {
  const { reveals, freshContext } = harness();
  await reveals.reveal("thread", ["a"]);
  freshContext();
  assert.match(await reveals.reveal("thread", ["a"]), /wb\/a/u);
  assert.equal(await reveals.reveal("thread", ["unknown"]), "");
});
