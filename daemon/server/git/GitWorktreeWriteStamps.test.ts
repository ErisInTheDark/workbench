/* No exports. Protect worktree write stamps: one stable file per worktree, whose contents change on every bump. */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import GitWorktreeWriteStamps from "./GitWorktreeWriteStamps";

test("each spelling of one worktree shares a stamp that exists before any write and changes on every bump", async t => {
  const temporary = await WorkbenchTemporaryDirectory.create("git-write-stamps-");
  t.after(() => temporary.dispose());
  const failures: unknown[] = [];
  const stamps = new GitWorktreeWriteStamps(path.join(temporary.path, "stamps"), entry => { failures.push(entry); });
  const worktree = path.join(temporary.path, "Repo");
  const spellings = [`${worktree}${path.sep}`, ...process.platform === "win32" ? [worktree.toUpperCase()] : []];

  const file = stamps.stampPath(worktree);
  assert.deepEqual(spellings.map(spelling => stamps.stampPath(spelling)), spellings.map(() => file));
  assert.notEqual(stamps.stampPath(path.join(temporary.path, "other")), file);
  const seen = [fs.readFileSync(file, "utf8")];
  for (const spelling of [worktree, ...spellings]) {
    stamps.bump(spelling);
    seen.push(fs.readFileSync(file, "utf8"));
  }
  assert.equal(new Set(seen).size, seen.length, "every bump leaves a token no reader has seen");
  assert.deepEqual(failures, []);
});
