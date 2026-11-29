/* No production exports. Protect that a real component's design follows the vis Question synced under the same id, and falls back to its default in the app or for an unknown pick. */
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { ControlStateContext, type ControlStateStore } from "../ui/control-state";
import { useVisVariant } from "./vis-variants";

function Card() {
  return createElement("p", null, useVisVariant("subscription-record", ["open", "line"]));
}

const render = (stored: Record<string, unknown> | null) => {
  const store: ControlStateStore | null = stored && { get: id => stored[id], set: () => {}, subscribe: () => () => {} };
  return renderToStaticMarkup(createElement(ControlStateContext.Provider, { value: store }, createElement(Card)));
};

test("a real component draws the design picked under its exploration id, else its default", () => {
  assert.equal(render({ "subscription-record": "line" }), "<p>line</p>");
  assert.equal(render({ "subscription-record": "retired" }), "<p>open</p>", "a pick the component no longer offers");
  assert.equal(render({}), "<p>open</p>");
  assert.equal(render(null), "<p>open</p>", "the app provides no control store");
});
