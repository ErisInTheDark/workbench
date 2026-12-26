/*
 * No production exports. Protect that `wb vis read` tells the agent which questions the user locked, apart from open
 * ones, which stored state a read drops, and that saved check frames never overwrite each other.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { formatVisControls, visCheckFrameFiles, visLockId, visPrunedControls, visReferenceText, visRemovalId } from "./vis-contract";

test("each frame of a sheet gets its own file, even when labels read alike", () => {
  const dark = visCheckFrameFiles(".workbench/vis/thread-stage.tsx", "agent redraws an icon", "dark", ["as picked", "as: picked", "!!!"]);
  const light = visCheckFrameFiles(".workbench/vis/thread-stage.tsx", "agent redraws an icon", "light", ["as picked"]);
  assert.equal(new Set(dark.files).size, dark.files.length);
  assert.notDeepEqual(dark.folder, light.folder, "each scheme's sheet keeps its own frames");
  for (const part of [...dark.folder, ...dark.files]) assert.match(part, /^[a-z0-9.-]+$/u, "names stay safe on every file system");
});

test("a dragged reference stays one token whatever its id holds", () => {
  assert.equal(visReferenceText({ kind: "question", id: "delegate-look" }), "#[vis:question/delegate-look]");
  assert.equal(visReferenceText({ kind: "story", id: "Odd ]title\nhere" }), "#[vis:story/Odd title here]");
});

function read(controls: Record<string, string>) {
  const [open, locked = ""] = formatVisControls({ controls, live: true, path: "a.tsx" }).split("Locked by the user");
  return { open: open!, locked };
}

test("a locked question is listed with its pick, apart from the open ones", () => {
  const { open, locked } = read({ frame: "\"dashed\"", start: "\"open\"", [visLockId("frame")]: "true" });
  assert.match(locked, /"frame": "dashed"/u);
  assert.doesNotMatch(locked, /start/u);
  assert.match(open, /"start": "open"/u);
  assert.doesNotMatch(open, /frame/u, "neither the locked pick nor its lock control reads as an open question");
});

test("an unlocked question stays an open one", () => {
  const { open, locked } = read({ frame: "\"dashed\"", [visLockId("frame")]: "false" });
  assert.equal(locked, "");
  assert.match(open, /"frame": "dashed"/u);
  assert.doesNotMatch(open, new RegExp(visLockId("frame"), "u"));
});

test("a question locked on its untouched default is still listed", () => {
  assert.match(read({ [visLockId("frame")]: "true" }).locked, /"frame"/u);
});

const story = (questions: Array<{ id: string; values: string[] }>) => ({
  id: "s", title: "s", view: null, states: [], questions: questions.map(question => ({ ...question, label: question.id, picked: question.values[0]! })),
});

test("a read drops every stored control the full page never read, a baked question's lock and marks included", () => {
  const stored = { look: "\"card\"", [visLockId("look")]: "true", baked: "\"x\"", [visLockId("baked")]: "true", [visRemovalId("baked")]: "[\"y\"]", "story:old": "true" };
  const { drop, set } = visPrunedControls(stored, { read: ["look", visLockId("look"), "never-stored"], stories: [] });
  assert.deepEqual(drop, ["baked", visLockId("baked"), visRemovalId("baked"), "story:old"].sort());
  assert.deepEqual(set, {});
});

test("removal marks keep only options their question still offers, and go once none is left", () => {
  const stored = { [visRemovalId("look")]: "[\"row\",\"gone\"]", [visRemovalId("tone")]: "[\"gone\"]", [visRemovalId("outside")]: "[\"gone\"]" };
  const { drop, set } = visPrunedControls(stored, {
    read: Object.keys(stored),
    stories: [story([{ id: "look", values: ["row", "card"] }, { id: "tone", values: ["loud"] }])],
  });
  assert.deepEqual(set, { [visRemovalId("look")]: "[\"row\"]" });
  assert.deepEqual(drop, [visRemovalId("tone")], "a question no story lists keeps its marks as they are");
});
