/*
 * No production exports. Tests protect that seeds left before a new-thread composer takes them merge in order, are taken once, and
 * announce themselves to an open composer.
 */

import assert from "node:assert/strict";
import test from "node:test";
import { seedNewThread, subscribeNewThreadSeeds, takeNewThreadSeed } from "./new-thread-reference-seeds";

test("seeds merge per project until taken once, and wake open composers", () => {
  let heard = 0;
  const unsubscribe = subscribeNewThreadSeeds(() => { heard += 1; });
  const issue = { kind: "updateIssue" as const, text: "Install failed" };
  seedNewThread("project-a", { promptBlocks: ["first"] });
  seedNewThread("project-a", { promptBlocks: ["second"], references: [issue] });
  seedNewThread("project-b", { promptBlocks: ["elsewhere"] });
  unsubscribe();
  seedNewThread("project-b", { promptBlocks: ["unheard"] });

  assert.equal(heard, 3);
  assert.deepEqual(takeNewThreadSeed("project-a"), { promptBlocks: ["first", "second"], references: [issue] });
  assert.equal(takeNewThreadSeed("project-a"), null);
  assert.deepEqual(takeNewThreadSeed("project-b")?.promptBlocks, ["elsewhere", "unheard"]);
});
