/*
 * No production exports. Tests protect how tool-facing arc reads lay out: held paths by owning thread, claim checks by
 * state and owner, tree facts, several repositories, and output that is not the read's JSON.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGitArcToolRead, presentGitArcToolRead } from "./thread-git-arc-reads";

const SHA = "a".repeat(40);
const names = new Map([["teasel-thread", "Teasel"]]);
const threadName = (threadId: string) => names.get(threadId) ?? `thread ${threadId.slice(0, 8)}`;

function present(action: "held" | "check" | "tree", value: object) {
  const read = parseGitArcToolRead(action, JSON.stringify(value));
  assert.ok(read, action);
  return presentGitArcToolRead(read, threadName);
}

test("held paths list by owning thread, naming known subagents and shortening the rest", () => {
  const held = present("held", {
    writeStamps: ["stamp"],
    repositories: [{
      baseline: SHA, head: SHA, repoRoot: "C:/git/game",
      held: [{ threadId: "teasel-thread", paths: ["src/a.ts", "src/b.ts"] }, { threadId: "0123456789abcdef", paths: ["src/c.ts"] }, { threadId: "idle", paths: [] }],
    }],
  });
  assert.deepEqual(held.pathGroups.map(({ label, paths }) => [label, paths]), [
    ["Held by Teasel", ["src/a.ts", "src/b.ts"]], ["Held by thread 01234567", ["src/c.ts"]],
  ]);
  assert.deepEqual(held.meta, ["3 held files"]);
});

test("claim checks list by state, held and planned paths by owner, and carry the denial", () => {
  const checked = present("check", {
    denial: "Inspect mode denies edits.",
    paths: [
      { path: "a.ts", state: "claimed" },
      { path: "b.ts", owner: "Sorrel", state: "held", threadId: "x" },
      { path: "c.ts", owner: "Sorrel", state: "held", threadId: "x" },
      { path: "d.ts", owner: "Mochi", state: "planned", threadId: "y" },
      { path: "e.ts", proposalId: "p", state: "frozen" },
    ],
  });
  assert.deepEqual(checked.pathGroups.map(({ label, paths }) => [label, paths]), [
    ["Claimed", ["a.ts"]], ["Held by Sorrel", ["b.ts", "c.ts"]], ["Planned by Mochi", ["d.ts"]], ["In pending proposal", ["e.ts"]],
  ]);
  assert.equal(checked.notice, "Inspect mode denies edits.");
  assert.deepEqual(checked.meta, ["5 paths"]);
});

test("trees name their tree and what a mirror wrote, and several repositories label lists by folder", () => {
  const tree = present("tree", {
    repositories: [
      { head: SHA, held: [{ paths: ["x.ts"], threadId: "teasel-thread" }], repoRoot: "C:/git/game", tree: "b".repeat(40), written: 2, deleted: 1 },
      { head: null, held: [{ paths: ["y.ts"], threadId: "teasel-thread" }], repoRoot: "C:/git/game/mods", tree: "c".repeat(40) },
    ],
  });
  assert.deepEqual(tree.meta, ["bbbbbbbb", "cccccccc", "2 held files", "2 written", "1 removed"]);
  assert.deepEqual(tree.pathGroups.map(({ label }) => label), ["game: Held by Teasel", "mods: Held by Teasel"]);
});

test("output that is not the action's whole JSON reads as nothing", () => {
  assert.equal(parseGitArcToolRead("held", ""), null);
  assert.equal(parseGitArcToolRead("held", "401\r\n"), null);
  assert.equal(parseGitArcToolRead("held", '{"repositories":[{"baseline":"'), null);
  assert.equal(parseGitArcToolRead("check", JSON.stringify({ repositories: [] })), null);
  assert.equal(parseGitArcToolRead("status", JSON.stringify({ denial: null, paths: [] })), null);
});
