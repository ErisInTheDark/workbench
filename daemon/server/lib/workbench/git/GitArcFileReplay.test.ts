/*
 * Exports: none. Protect the file-by-file replay: merging every file along its own chain gives what replaying the
 * sources in order gives, pausing at the first conflicting source with that moment's state, and carries settle files
 * without stopping the step.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import GitArcFileReplay, { type GitArcConflictDecision, type GitArcFileTouch, type GitArcReplayConflict } from "./GitArcFileReplay";
import type GitArcPathMerges from "./GitArcPathMerges";
import type { GitArcPathSides } from "./GitArcPathMerges";
import type GitArcReplayTree from "./GitArcReplayTree";
import type { GitTreeEdit } from "./GitTreeObjects";

const file = (id: string): GitTreeEdit => ({ id, mode: "100644" });
const touch = (path: string, base: string, theirs: string): GitArcFileTouch => ({ base: file(base), file: path, theirs: file(theirs) });

/** Merges join ids; files listed in `conflicting` by their incoming id conflict unless the merge favors the current side. */
function fakeMerges(conflicting: ReadonlySet<string>) {
  const calls: string[][] = [];
  const merges = {
    async mergeFiles(favorCurrent: boolean, files: ReadonlyMap<string, GitArcPathSides>) {
      calls.push([...files.keys()]);
      const conflictedPaths = favorCurrent ? [] : [...files].filter(([, sides]) => conflicting.has(sides.theirs!.id)).map(([path]) => path);
      const entries = new Map([...files].map(([path, sides]) => [path, file(
        conflictedPaths.includes(path) ? `<${sides.ours!.id}|${sides.theirs!.id}>` : favorCurrent ? `${sides.ours!.id}*${sides.theirs!.id}` : `${sides.ours!.id}+${sides.theirs!.id}`,
      )]));
      return { conflictedPaths, entries, tree: "merged", unsupportedConflictTypes: [] };
    },
  };
  return { calls, merges: merges as unknown as GitArcPathMerges };
}

function fakeState(start: Record<string, string>) {
  return {
    async collisions() { return new Set<string>(); },
    async entries(paths: readonly string[]) { return new Map(paths.map(path => [path, start[path] ? file(start[path]) : null])); },
    set() {},
  } as unknown as GitArcReplayTree;
}

const ids = (map: ReadonlyMap<string, GitTreeEdit>) => Object.fromEntries([...map].map(([path, entry]) => [path, entry?.id ?? null]));

test("files merge along their own chains, together per round, into what replaying the sources in order gives", async () => {
  const { calls, merges } = fakeMerges(new Set());
  const replay = new GitArcFileReplay(fakeState({ a: "a0", b: "b0" }), merges, async () => assert.fail("nothing conflicts"));
  const outcome = await replay.run([
    [touch("a", "a0", "a1"), touch("b", "b0", "b1")],
    [touch("a", "a0", "a2"), touch("b", "b1", "b2")],
    [touch("a", "a0", "a3"), touch("b", "b0", "b3")],
  ], false);
  assert.equal(outcome.kind, "done");
  assert.deepEqual(ids(outcome.kind === "done" ? outcome.versions : new Map()), { a: "a1+a2+a3", b: "b2+b3" });
  assert.deepEqual(calls, [["a", "b"], ["a"]], "a's second merge and b's only merge share one call");
});

test("a pause lands on the earliest conflicting source, with the state as it stood there", async () => {
  const { merges } = fakeMerges(new Set(["a2", "b2"]));
  const seen: GitArcReplayConflict[] = [];
  const replay = new GitArcFileReplay(fakeState({ a: "a0", b: "b0", c: "c0" }), merges, async (conflict): Promise<GitArcConflictDecision> => {
    seen.push(conflict);
    return { settle: "pause", reason: null };
  });
  const outcome = await replay.run([
    [touch("a", "a0", "a1"), touch("b", "b0", "b1")],
    [touch("b", "b0", "b2"), touch("c", "c0", "c1")],
    [touch("a", "a0", "a2"), touch("c", "c1", "c2")],
  ], false);
  assert.equal(outcome.kind, "pause");
  if (outcome.kind !== "pause") return;
  assert.equal(outcome.source, 1);
  assert.deepEqual(outcome.conflicts, ["b"]);
  assert.deepEqual(ids(outcome.before), { a: "a1", b: "b1" });
  assert.deepEqual(ids(outcome.merged), { a: "a1", b: "<b1|b2>", c: "c1" }, "c's later change is not part of the paused moment");
  assert.match(outcome.triples.b!, /^b\0b0:b1:b2$/u);
});

test("deferring keeps the current side's overlaps and the step goes on; deferring whole skips the file's later changes", async () => {
  const { merges } = fakeMerges(new Set(["a1", "b1"]));
  const replay = new GitArcFileReplay(fakeState({ a: "a0", b: "b0" }), merges, async ({ file: path }): Promise<GitArcConflictDecision> => (
    { settle: "carry", mode: path === "a" ? "defer" : "defer-whole" }
  ));
  const outcome = await replay.run([
    [touch("a", "x", "a1"), touch("b", "x", "b1")],
    [touch("a", "a0", "a2"), touch("b", "b0", "b2")],
  ], false);
  assert.equal(outcome.kind, "done");
  if (outcome.kind !== "done") return;
  assert.deepEqual(ids(outcome.versions), { a: "a0*a1+a2" });
  assert.deepEqual(Object.fromEntries(outcome.carried), { a: "defer", b: "defer-whole" });
});
