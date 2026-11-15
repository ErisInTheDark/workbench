/*
 * No production exports. Wards for in-process ref reads: symbolic HEAD, packed refs and loose refs overriding them,
 * per-worktree refs read from each worktree's own Git dir, and torn refs kept apart from absent ones.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import readGitRef, { readGitSymbolicRef } from "./git-ref-files";
import gitRepositoryFacts from "./git-repository-facts";

const execFileAsync = promisify(execFile);

function gitAt(root: string) {
  return async (...args: string[]) => (await execFileAsync("git", [
    "-c", "user.name=Test", "-c", "user.email=test@localhost", "-C", root, ...args,
  ], { windowsHide: true })).stdout.trim();
}

test("refs resolve like Git across symbolic, packed, loose, per-worktree and torn refs", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-ref-files-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  const linked = path.join(temporary.path, "linked");
  await fs.mkdir(root, { recursive: true });
  const git = gitAt(root);
  await git("init", "-q", "-b", "main");
  await git("commit", "-q", "--allow-empty", "-m", "first");
  const first = await git("rev-parse", "HEAD");
  await git("commit", "-q", "--allow-empty", "-m", "second");
  const second = await git("rev-parse", "HEAD");
  await git("update-ref", "refs/workbench/packed", first);
  await git("update-ref", "refs/workbench/overridden", first);
  await git("pack-refs", "--all");
  await git("update-ref", "refs/workbench/overridden", second);
  await git("update-ref", "refs/worktree/arc", first);
  await git("worktree", "add", "-q", "--detach", linked, first);
  await gitAt(linked)("update-ref", "refs/worktree/arc", second);
  const torn = path.join(root, ".git", "refs", "workbench", "torn");
  await fs.writeFile(torn, "not an object id\n", "utf8");

  const main = await gitRepositoryFacts(root);
  const other = await gitRepositoryFacts(linked);
  assert.deepEqual(await readGitRef(main, "HEAD"), { kind: "value", id: second });
  assert.equal(await readGitSymbolicRef(main, "HEAD"), "refs/heads/main");
  assert.deepEqual(await readGitRef(main, "refs/heads/main"), { kind: "value", id: second });
  assert.deepEqual(await readGitRef(main, "refs/workbench/packed"), { kind: "value", id: first });
  assert.deepEqual(await readGitRef(main, "refs/workbench/overridden"), { kind: "value", id: second });
  assert.deepEqual(await readGitRef(main, "refs/worktree/arc"), { kind: "value", id: first });
  assert.deepEqual(await readGitRef(other, "refs/worktree/arc"), { kind: "value", id: second });
  assert.deepEqual(await readGitRef(other, "HEAD"), { kind: "value", id: first });
  assert.equal(await readGitSymbolicRef(other, "HEAD"), null);
  assert.deepEqual(await readGitRef(other, "refs/workbench/packed"), { kind: "value", id: first });
  assert.deepEqual(await readGitRef(main, "refs/workbench/torn"), { kind: "torn" });
  assert.deepEqual(await readGitRef(main, "refs/workbench/absent"), { kind: "absent" });
  assert.deepEqual(await readGitRef(main, "refs/workbench"), { kind: "absent" });
  await assert.rejects(readGitRef(main, "refs/../escape"), /Invalid Git ref name/u);
});
