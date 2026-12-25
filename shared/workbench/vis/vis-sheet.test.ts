/* No production exports. Protect which frames a story sheet holds: the story as picked, every other option and every other view, for the stories asked. */
import assert from "node:assert/strict";
import test from "node:test";
import { visSheets, type VisLayout } from "./vis-sheet";

const story = (overrides: Partial<VisLayout[number]> = {}): VisLayout[number] => ({
  id: "code", title: "you open a code file", view: null, states: [], questions: [], ...overrides,
});

test("a sheet shows the story as picked, then each other option of each of its questions", () => {
  const { sheets } = visSheets([story({ questions: [
    { id: "counts", label: "counts", values: ["button", "label", "both"], picked: "label" },
    { id: "wedge", label: "wedge", values: ["wide", "bar"], picked: "wide" },
  ] })]);
  assert.deepEqual(sheets[0]!.frames, [
    { label: "as picked", controls: {} },
    { label: "counts: button", controls: { counts: "\"button\"" } },
    { label: "counts: both", controls: { counts: "\"both\"" } },
    { label: "wedge: bar", controls: { wedge: "\"bar\"" } },
  ]);
});

test("each state gets a frame; while a state is picked, the demo gets one instead of that state", () => {
  const states = ["menu open", "empty"];
  assert.deepEqual(visSheets([story({ states })]).sheets[0]!.frames.map(frame => frame.controls), [
    {}, { "story-view:code": "\"menu open\"" }, { "story-view:code": "\"empty\"" },
  ]);
  assert.deepEqual(visSheets([story({ states, view: "empty" })]).sheets[0]!.frames, [
    { label: "as picked (state: empty)", controls: {} },
    { label: "demo", controls: { "story-view:code": "null" } },
    { label: "state: menu open", controls: { "story-view:code": "\"menu open\"" } },
  ]);
  assert.equal(visSheets([story({ states, view: "removed" })]).sheets[0]!.frames.length, 3, "a vanished state reads as the demo");
});

test("stories narrow by id or title, once each, and names matching nothing come back", () => {
  const layout = [story(), story({ id: "svg", title: "agent redraws an icon" }), story()];
  assert.deepEqual(visSheets(layout).sheets.map(sheet => sheet.id), ["code", "svg"]);
  const narrowed = visSheets(layout, ["agent redraws an icon", "code", "nope"]);
  assert.deepEqual(narrowed.sheets.map(sheet => sheet.id), ["code", "svg"]);
  assert.deepEqual(narrowed.unmatched, ["nope"]);
});
