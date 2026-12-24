/*
 * No production exports. Tests protect joining messages into one input: blank-line separated text that keeps its element
 * ranges, and later messages' attachment mentions still naming their own attachments.
 */
import assert from "node:assert/strict";
import test from "node:test";

import type { WorkbenchUserInput } from "../provider/provider-input.ts";
import { joinUserInputs } from "./user-input-join.ts";

const text = (value: string, elements: Array<{ start: number; end: number }> = []): WorkbenchUserInput => ({
  type: "text", text: value, text_elements: elements.map(byteRange => ({ byteRange, placeholder: null })),
});
const image = (name: string): WorkbenchUserInput => ({ type: "image", url: `data:image/png;base64,${name}` });

test("joined messages read as one blank-line separated text that keeps its element ranges", () => {
  const joined = joinUserInputs([[text("hé")], [text("@x", [{ start: 0, end: 2 }]), image("a")], [text("after")]]);
  assert.deepEqual(joined, [text("hé\n\n@x", [{ start: 5, end: 7 }]), image("a"), text("after")]);
});

test("a later message's attachment mentions shift past the attachments joined before it", () => {
  const first = [image("a"), text("see #[attach:1]")];
  const second = [text("and #[attach:1] @x", [{ start: 16, end: 18 }]), image("b")];
  const joined = joinUserInputs([first, second]);
  assert.deepEqual(joined, [image("a"), text("see #[attach:1]\n\nand #[attach:2] @x", [{ start: 33, end: 35 }]), image("b")]);
});

test("shifted mentions widen by digits, moving the ranges after them, and removed mentions stay", () => {
  const nine = Array.from({ length: 9 }, (_, index) => image(String(index)));
  const joined = joinUserInputs([nine, [text("#[attach:1] #[attach:removed] @x", [{ start: 30, end: 32 }])]]);
  assert.deepEqual(joined.at(-1), text("#[attach:10] #[attach:removed] @x", [{ start: 31, end: 33 }]));
});
