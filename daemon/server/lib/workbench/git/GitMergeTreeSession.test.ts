/*
 * No exports. Protect chained tree merges: one Git process answers each merge exactly as a one-shot merge-tree run does,
 * conflicts included; Git too old to answer `--stdin` merges is refused instead of deadlocking. Each runs only on the
 * installed Git it applies to.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { after, before, test } from "node:test";

import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { GitVersion } from "workbench-shared/workbench/git/git-runtime";
import operationUsage from "../../operation-usage";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const installed = GitVersion.parse(execFileSync("git", ["version"], { encoding: "utf8" })) ?? "unknown";
const supported = GitVersion.supported(installed);

let temporary: WorkbenchTemporaryDirectory | null = null;
let root = "";
before(async () => {
  temporary = await WorkbenchTemporaryDirectory.create("merge-tree-session-");
  root = path.join(temporary.path, "repo");
  execFileSync("git", ["init", "-q", root]);
});
after(async () => { await temporary?.dispose(); });

function tree(files: Record<string, string>) {
  const git = (args: string[], input: string) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", input }).trim();
  const entries = Object.entries(files).map(([name, text]) => `100644 blob ${git(["hash-object", "-w", "--stdin"], text)}\t${name}`);
  return git(["mktree"], `${entries.join("\n")}\n`);
}

test("outdated Git is refused before any merge-tree session starts", { skip: supported && `Git ${installed} answers --stdin merges` }, async () => {
  const repository = await WorkbenchGitRepository.open(root);
  const { usage, completion } = operationUsage.track("refused merges", async () => await repository.openTreeMerges({ renames: false }));
  await assert.rejects(completion, new RegExp(`Git ${installed.replaceAll(".", "\\.")} is outdated`, "u"));
  assert.equal(usage.spawns["merge-tree"] ?? 0, 0);
});

test("one session answers clean and conflicting merges in order, exactly as one-shot merges do", {
  skip: !supported && `Git ${installed} is older than Workbench supports`,
}, async () => {
  const repository = await WorkbenchGitRepository.open(root);
  const base = tree({ "a.txt": "1\n2\n3\n", "b.txt": "x\n" });
  const ours = tree({ "a.txt": "1\n2 ours\n3\n", "b.txt": "x\n" });
  const merges: Array<[string, string, string]> = [
    [base, ours, tree({ "a.txt": "1\n2\n3\n", "b.txt": "y\n" })],
    [base, ours, tree({ "a.txt": "1\n2 theirs\n3\n", "b.txt": "x\n" })],
    [base, ours, tree({ "a.txt": "1\n2\n3\n", "c.txt": "new\n" })],
  ];
  const expected = await Promise.all(merges.map(async ([left, right, theirs]) => await repository.mergeWorktreeTrees(left, right, theirs, { renames: false })));
  assert.deepEqual(expected.map(({ conflictedPaths }) => conflictedPaths), [[], ["a.txt"], []]);

  const { usage, completion } = operationUsage.track("chained merges", async () => {
    const session = await repository.openTreeMerges({ renames: false });
    try {
      const answers = [];
      for (const [left, right, theirs] of merges) answers.push(await session.merge(left, right, theirs));
      return answers;
    } finally {
      await session.close();
    }
  });
  assert.deepEqual(await completion, expected);
  assert.equal(usage.spawns["merge-tree"], 1);
});
