/*
 * No production exports. Tests the agent-name rules: names agents choose take Unicode letters and combining marks and refuse
 * spaces, digits and punctuation; stored names, such as Workbench's "Little " adoptions, only need text; chosen names clash
 * with near or containing names held live or settled within a week, given names only with identical live ones.
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_NAME_ERROR, ChoosableAgentNameSchema, clashingAgentName, SETTLED_AGENT_NAME_HOLD_MS, WorkbenchAgentNameSchema,
} from "./agent-name";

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

test("a chosen name clashes with a live name it contains, sits inside, or is one letter off, ignoring case", () => {
  const chosen = { kind: "chosen", at: 0 } as const;
  const live = (name: string) => [{ name, settledAt: null }];
  for (const [name, held] of [["mira", "Mira"], ["Mir", "Mira"], ["Mirabel", "Mira"], ["Myra", "Mira"], ["Mia", "Mira"], ["Miras", "Mira"], ["Mirna", "Mira"], ["Léna", "Léna"]]) {
    assert.equal(clashingAgentName(name!, live(held!), chosen), held, `${name} vs ${held}`);
  }
  for (const [name, held] of [["Mria", "Mira"], ["Nora", "Mira"], ["Lena", "Lara"]]) {
    assert.equal(clashingAgentName(name!, live(held!), chosen), undefined, `${name} vs ${held}`);
  }
});

test("a settled name blocks chosen names for a week, and Workbench-given names only clash with identical live names", () => {
  const at = 10 * SETTLED_AGENT_NAME_HOLD_MS;
  const settled = (ago: number) => [{ name: "Mira", settledAt: at - ago }];
  assert.equal(clashingAgentName("Myra", settled(SETTLED_AGENT_NAME_HOLD_MS - 1), { kind: "chosen", at }), "Mira");
  assert.equal(clashingAgentName("Myra", settled(SETTLED_AGENT_NAME_HOLD_MS), { kind: "chosen", at }), undefined);
  assert.equal(clashingAgentName("Little Mira", [{ name: "Mira", settledAt: null }], { kind: "given" }), undefined);
  assert.equal(clashingAgentName("MIRA", [{ name: "Mira", settledAt: null }], { kind: "given" }), "Mira");
  assert.equal(clashingAgentName("Mira", settled(1), { kind: "given" }), undefined);
});

test("stored agent names keep Workbench-given spaces but never go empty", () => {
  assert.equal(WorkbenchAgentNameSchema.parse(" Little Little Joe "), "Little Little Joe");
  assert.equal(WorkbenchAgentNameSchema.safeParse(" ").success, false);
});
