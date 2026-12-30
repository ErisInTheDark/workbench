/* No production exports. Protects point lookups (menu hit tests) answering for the page or the focused preview frame. */
import "../../workbench/testing/jsdom-environment";
import assert from "node:assert/strict";
import { test } from "node:test";
import { registerFrameRealm } from "./frame-realms";

/* jsdom has no layout, so each document answers point lookups with a marker node of its own. */
function answerPointLookups(page: Document, answer: Element) {
  Object.defineProperty(Object.getPrototypeOf(page), "elementFromPoint", { configurable: true, value: () => answer });
}

const pageHit = document.createElement("div");
answerPointLookups(document, pageHit);
const frame = document.createElement("iframe");
document.body.append(frame);
const view = frame.contentWindow!;
const frameHit = view.document.createElement("div");
answerPointLookups(view.document, frameHit);
const unregister = registerFrameRealm(view);

test("point lookups answer for the page while no preview frame has focus", () => {
  assert.equal(document.elementFromPoint(1, 1), pageHit);
});

test("point lookups answer for the preview frame holding focus", () => {
  frame.focus();
  assert.equal(document.activeElement, view.document.activeElement);
  assert.equal(document.elementFromPoint(1, 1), frameHit);
  frame.blur();
});

test.after(unregister);
