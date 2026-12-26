/* No production exports. Tests protect `<if check>` expression parsing and evaluation over runtime slots. */
import assert from "node:assert/strict";
import test from "node:test";
import { evaluateInstructionCheck, parseInstructionCheck } from "./instruction-check-expression";

function check(text: string, slots: Readonly<Record<string, string>> = {}) {
  const parsed = parseInstructionCheck(text);
  assert.ok(parsed, `${text} should parse`);
  return evaluateInstructionCheck(parsed, slots);
}

test("comparisons read dotted slots, and missing slots equal nothing", () => {
  assert.equal(check("sender.type === 'user'", { "sender.type": "user" }), true);
  assert.equal(check("sender.type === \"agent\"", { "sender.type": "user" }), false);
  assert.equal(check("sender.type !== 'user'", { "sender.type": "agent" }), true);
  assert.equal(check("sender.type === 'user'"), false);
  assert.equal(check("sender.type !== 'user'"), true);
});

test("logic follows precedence and parentheses, and bare slots test non-empty values", () => {
  const slots = { tool: "shell_stop", "sender.id": "" };
  assert.equal(check("tool === 'shell_wait' || tool === 'shell_stop'", slots), true);
  assert.equal(check("tool === 'x' || tool === 'shell_stop' && !sender.id", slots), true);
  assert.equal(check("(tool === 'x' || tool === 'shell_stop') && sender.id", slots), false);
  assert.equal(check("!(tool === 'shell_stop')", slots), false);
  assert.equal(check("tool", slots), true);
});

test("checks that do not parse are rejected rather than guessed", () => {
  for (const text of ["", "tool ==", "tool = 'x'", "(tool === 'x'", "tool === 'x')", "tool 'x'", "tool === 'x' &&", "tool.call()"]) {
    assert.equal(parseInstructionCheck(text), null, text);
  }
});
