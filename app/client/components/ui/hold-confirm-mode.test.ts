/* Exports: none. Tests protect what each press, click and key does under each confirm mode, and which modifier confirms. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { hasHoldConfirmModifier, holdConfirmAction, holdConfirmDurationMs } from "./hold-confirm-mode";

test("short mode holds a third as long; the others keep the hold", () => {
  assert.equal(holdConfirmDurationMs("short", 900), 300);
  assert.equal(holdConfirmDurationMs("normal", 900), 900);
  assert.equal(holdConfirmDurationMs("modifier", 900), 900);
});

test("short mode never holds shorter than its floor, so quick holds stay deliberate", () => {
  assert.equal(holdConfirmDurationMs("short", 500), 300);
  assert.equal(holdConfirmDurationMs("normal", 200), 200);
});

test("timed modes hold on every press and key and refuse plain clicks", () => {
  for (const mode of ["normal", "short"] as const) {
    assert.equal(holdConfirmAction(mode, { kind: "press", pointerType: "mouse" }), "hold");
    assert.equal(holdConfirmAction(mode, { kind: "key", key: " ", modifier: false }), "hold");
    assert.equal(holdConfirmAction(mode, { kind: "click", modifier: true }), "refuse");
  }
});

test("modifier mode confirms modifier clicks and modifier+Enter and nudges plain attempts", () => {
  assert.equal(holdConfirmAction("modifier", { kind: "click", modifier: true }), "confirm");
  assert.equal(holdConfirmAction("modifier", { kind: "click", modifier: false }), "nudge");
  assert.equal(holdConfirmAction("modifier", { kind: "key", key: "Enter", modifier: true }), "confirm");
  assert.equal(holdConfirmAction("modifier", { kind: "key", key: "Enter", modifier: false }), "nudge");
  assert.equal(holdConfirmAction("modifier", { kind: "press", pointerType: "mouse" }), "refuse");
});

test("modifier mode never confirms on Space, which input methods and Spotlight own", () => {
  assert.equal(holdConfirmAction("modifier", { kind: "key", key: " ", modifier: true }), "nudge");
});

test("touch keeps the timed hold in modifier mode", () => {
  assert.equal(holdConfirmAction("modifier", { kind: "press", pointerType: "touch" }), "hold");
});

test("Apple confirms on Cmd, since Ctrl+click is its secondary click", () => {
  assert.equal(hasHoldConfirmModifier({ ctrlKey: true, metaKey: false }, true), false);
  assert.equal(hasHoldConfirmModifier({ ctrlKey: false, metaKey: true }, true), true);
  assert.equal(hasHoldConfirmModifier({ ctrlKey: true, metaKey: false }, false), true);
  assert.equal(hasHoldConfirmModifier({ ctrlKey: false, metaKey: true }, false), false);
});
