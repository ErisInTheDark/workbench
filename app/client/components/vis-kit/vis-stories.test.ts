/* No production exports. Protect which story a paged vis shows, where its arrows lead, and that the list follows mounting. */
import assert from "node:assert/strict";
import test from "node:test";
import { currentVisStory, readVisStories, registerVisStory, stepVisStory } from "./vis-stories";

const stories = [{ id: "a", title: "A" }, { id: "b", title: "B" }, { id: "c", title: "C" }];

test("the stored story shows while it exists, else the first", () => {
  assert.equal(currentVisStory(stories, "b"), "b");
  assert.equal(currentVisStory(stories, "gone"), "a");
  assert.equal(currentVisStory(stories, null), "a");
  assert.equal(currentVisStory([], "a"), null);
});

test("arrows wrap round both ends, from a missing story too", () => {
  assert.equal(stepVisStory(stories, "c", 1), "a");
  assert.equal(stepVisStory(stories, "a", -1), "c");
  assert.equal(stepVisStory(stories, "a", 1), "b");
  assert.equal(stepVisStory(stories, "gone", 1), "b");
  assert.equal(stepVisStory([], "a", 1), null);
});

test("stories list in mount order, and a shared id keeps its place until its last story unmounts", () => {
  const listed = () => readVisStories().map(story => story.id);
  const first = registerVisStory({ id: "x", title: "X" });
  const second = registerVisStory({ id: "y", title: "Y" });
  const again = registerVisStory({ id: "x", title: "X" });
  assert.deepEqual(listed(), ["x", "y"]);
  first();
  assert.deepEqual(listed(), ["x", "y"]);
  again();
  assert.deepEqual(listed(), ["y"]);
  second();
  assert.deepEqual(listed(), []);
});
