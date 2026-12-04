/* No production exports. Protect that closed questions still say what is picked: the synced pick, or the first option. */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement, Fragment } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControlStateContext, type ControlStateStore } from "../ui/control-state";
import { Question, QuestionGroup, questionIds } from "./Question";

const questions = createElement(Fragment, null,
  createElement(Question, { id: "frame", key: "frame", label: "Frame", options: [["window", "window strip"], ["dashed", "dashed outline"]] }),
  createElement(Question, { id: "start", key: "start", label: "Start", options: [["open", "start open"], ["closed", "start closed"]] }),
);

test("closed questions show each current pick and no other answer", () => {
  const store: ControlStateStore = { get: id => ({ frame: "dashed" } as Record<string, unknown>)[id], set: () => {}, subscribe: () => () => {} };
  const html = renderToStaticMarkup(createElement(ControlStateContext.Provider, { value: store }, createElement(QuestionGroup, { children: questions, mode: "line" })));
  assert.match(html, /dashed outline/u);
  assert.match(html, /start open/u, "an unpicked question shows its first answer");
  assert.doesNotMatch(html, /window strip|start closed/u);
});

test("a story finds its questions through fragments", () => {
  assert.deepEqual(questionIds(createElement(Fragment, null, questions, createElement(Question, { id: "x", label: "X", options: [["a", "a"]] }))), ["frame", "start", "x"]);
});
