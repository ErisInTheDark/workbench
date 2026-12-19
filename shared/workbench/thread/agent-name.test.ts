/* No production exports. Tests the agent-name character rule: Unicode letters and combining marks pass, spaces and punctuation/digits fail. */
import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_NAME_ERROR, WorkbenchAgentNameSchema } from "./agent-name";

test("agent names accept letters in any script and reject spaces, digits and punctuation", () => {
  for (const name of ["Mira", "Léna", "Зоя", "さくら", "हीरा", "mira\u0301"]) {
    assert.equal(WorkbenchAgentNameSchema.safeParse(name).success, true, name);
  }
  assert.equal(WorkbenchAgentNameSchema.parse(" Mira "), "Mira");
  for (const name of ["", " "]) {
    assert.equal(WorkbenchAgentNameSchema.safeParse(name).success, false, name);
  }
  for (const name of ["sparkle-scout", "Lily INFINITE", "O'Brien", "Agent1", "a_b", "Mira!", "Mira.", "Mira🙂"]) {
    const parsed = WorkbenchAgentNameSchema.safeParse(name);
    assert.equal(parsed.success, false, name);
    assert.equal(parsed.error.issues[0]?.message, AGENT_NAME_ERROR);
  }
});
