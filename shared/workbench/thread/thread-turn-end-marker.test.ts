/*
 * No production exports. Tests protect turn-end display cleanup.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { isVisibleWorkbenchAgentMessageText, stripWorkbenchTurnEndMarker } from "./thread-turn-end-marker.ts";

test("trailing turn-end markers disappear without hiding the preceding reply", () => {
  for (const text of ["done<wb:end />", "done\n<wb:end />\n", "done \r\n<wb:end />  "]) {
    assert.equal(stripWorkbenchTurnEndMarker(text), "done");
    assert.equal(isVisibleWorkbenchAgentMessageText(text), true);
  }
  assert.equal(stripWorkbenchTurnEndMarker("\n<wb:end />\n"), "");
  assert.equal(isVisibleWorkbenchAgentMessageText("\n<wb:end />\n"), false);
});

test("turn-end cleanup preserves ordinary text and quoted or non-trailing markers", () => {
  for (const text of ["  ordinary reply\n", "use `<wb:end />`", "<wb:end /> then continue", "<wb:end", "```\n<wb:end />\n```"]) {
    assert.equal(stripWorkbenchTurnEndMarker(text), text);
  }
});
