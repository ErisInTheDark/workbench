/*
 * No production exports. Tests the agent-name rules: names agents choose take Unicode letters and combining marks and refuse
 * spaces, digits and punctuation; stored names, such as Workbench's "Little " adoptions, only need text.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { AGENT_NAME_ERROR, ChoosableAgentNameSchema, WorkbenchAgentNameSchema } from "./agent-name";

test("chosen agent names accept letters in any script and reject spaces, digits and punctuation", () => {
  for (const name of ["Mira", "Léna", "Зоя", "さくら", "हीरा", "mirá"]) {
    assert.equal(ChoosableAgentNameSchema.safeParse(name).success, true, name);
  }
  assert.equal(ChoosableAgentNameSchema.parse(" Mira "), "Mira");
  for (const name of ["", " "]) {
    assert.equal(ChoosableAgentNameSchema.safeParse(name).success, false, name);
  }
  for (const name of ["sparkle-scout", "Lily INFINITE", "O'Brien", "Agent1", "a_b", "Mira!", "Mira.", "Mira🙂"]) {
    const parsed = ChoosableAgentNameSchema.safeParse(name);
    assert.equal(parsed.success, false, name);
    assert.equal(parsed.error.issues[0]?.message, AGENT_NAME_ERROR);
  }
});

test("stored agent names keep Workbench-given spaces but never go empty", () => {
  assert.equal(WorkbenchAgentNameSchema.parse(" Little Little Joe "), "Little Little Joe");
  assert.equal(WorkbenchAgentNameSchema.safeParse(" ").success, false);
});
