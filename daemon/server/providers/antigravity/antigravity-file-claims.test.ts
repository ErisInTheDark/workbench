/* No production exports. Tests protect which agy permission requests count as file edits, the paths they write, and the denial each claim check outcome gives. */
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX } from "workbench-shared/workbench/thread/workbench-file-change";
import { antigravityClaimDenial, antigravityFileTargets } from "./antigravity-file-claims";

const cwd = path.resolve("repo");

test("file edits name their paths from locations, else from the tool's own Path", () => {
  assert.deepEqual(antigravityFileTargets({ kind: "edit", locations: [{ path: "a.ts" }] }, cwd), [path.resolve(cwd, "a.ts")]);
  assert.deepEqual(antigravityFileTargets({ title: "Run write_file?", rawInput: { Path: "b.ts", Content: "x" } }, cwd), [path.resolve(cwd, "b.ts")]);
  assert.deepEqual(antigravityFileTargets({ title: "Run edit_file?", rawInput: {} }, cwd), [], "an edit naming no path still counts, so it is refused");
  assert.equal(antigravityFileTargets({ kind: "execute", title: "Run command", rawInput: { CommandLine: "ls" } }, cwd), null);
  assert.equal(antigravityFileTargets({ kind: "read", title: "Run read_file?", rawInput: { Path: "a.ts" } }, cwd), null);
});

test("each refusing claim check gives its own reason, and an allowed one none", () => {
  assert.equal(antigravityClaimDenial({ allowed: true, uncoveredPaths: [] }), null);
  assert.equal(antigravityClaimDenial({ allowed: false, uncoveredPaths: ["a.ts"], modeDenial: "Inspect mode denies edits." }), "Inspect mode denies edits.");
  assert.ok(antigravityClaimDenial({ allowed: false, uncoveredPaths: ["a.ts"] })?.startsWith(WORKBENCH_UNCLAIMED_FILE_CHANGE_REASON_PREFIX));
  assert.ok(antigravityClaimDenial({ allowed: false, uncoveredPaths: [], pendingProposals: [{ proposalId: "p1", paths: ["a.ts"] }] })?.includes("p1"));
});
