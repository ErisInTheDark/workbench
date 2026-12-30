/*
 * No production exports. Real Git tests protect that new worktrees never show as changes in the checkout holding them
 * (a submodule's included), and that removal refuses anything it would lose except ignored files, keeping the branch.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "./GitTestFixtureCache";
import WorkbenchGitWorktrees from "./WorkbenchGitWorktrees";

const execute = promisify(execFile);
const fixtures = new GitTestFixtureCache();
const GIT_CONFIG = [["user.name", "Workbench test"], ["user.email", "test@workbench.invalid"],
  ["commit.gpgsign", "false"], ["core.autocrlf", "false"]] as const;

/** `repo` tracks `a.txt` and ignores `*.log`; `lib` beside it is a repository to register as `repo`'s submodule. */
const WORKTREE_FIXTURE = {
  commits: [{ files: { "a.txt": "one\n", ".gitignore": "*.log\n" }, message: "base" }],
  name: "git-worktrees",
  prepare: async ({ bundleRoot, runGit }) => {
    for (const [key, value] of GIT_CONFIG) await runGit(["config", key, value]);
    const lib = path.join(bundleRoot, "lib");
    await fs.mkdir(lib);
    await fs.writeFile(path.join(lib, "lib.txt"), "lib\n");
    await runGit(["init", "--quiet", "-b", "main"], { cwd: lib });
    for (const [key, value] of GIT_CONFIG) await runGit(["config", key, value], { cwd: lib });
    await runGit(["add", "lib.txt"], { cwd: lib });
    await runGit(["commit", "--quiet", "-m", "lib"], { cwd: lib });
    return {};
  },
} satisfies GitTestFixtureSpec;

async function fixture(context: test.TestContext) {
  const copy = await fixtures.copyFresh(WORKTREE_FIXTURE);
  context.after(() => copy.dispose());
  const git = async (cwd: string, ...args: string[]) => (await execute("git", args, {
    cwd, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout.trim();
  return { root: copy.root, bundleRoot: copy.bundleRoot, git, worktrees: await WorkbenchGitWorktrees.open(copy.root) };
}

test("worktrees inside a checkout are excluded there, a submodule's in its containing checkout, until removed", async (context) => {
  const { root, bundleRoot, git, worktrees } = await fixture(context);
  const lab = path.join(root, "inner", "lab");
  await worktrees.add({ target: lab, branch: "lab", create: true, from: null });
  assert.equal(await git(root, "status", "--porcelain"), "");
  assert.equal(await git(lab, "symbolic-ref", "--short", "HEAD"), "lab");
  assert.equal(await worktrees.defaultPath("feat/x"), path.join(root, ".workbench", "worktrees", "feat-x"));

  await git(root, "-c", "protocol.file.allow=always", "submodule", "add", "--quiet", path.join(bundleRoot, "lib"), "lib");
  await git(root, "commit", "--quiet", "-m", "lib");
  const libLab = path.join(root, "lib+lab");
  await (await WorkbenchGitWorktrees.open(path.join(root, "lib"))).add({ target: libLab, branch: "lib-lab", create: true, from: null });
  assert.equal(await git(root, "status", "--porcelain"), "");

  assert.deepEqual((await worktrees.list()).map(({ branch, dirty }) => ({ branch, dirty })), [
    { branch: "main", dirty: false }, { branch: "lab", dirty: false },
  ]);
  await worktrees.remove(await worktrees.linked(lab));
  await fs.mkdir(path.join(root, "inner", "lab"), { recursive: true });
  await fs.writeFile(path.join(root, "inner", "lab", "left.txt"), "left\n");
  assert.equal(await git(root, "status", "--porcelain", "--untracked-files=all"), "?? inner/lab/left.txt");
});

test("removal refuses uncommitted, untracked and branchless work, then removes ignored files and keeps the branch", async (context) => {
  const { root, bundleRoot, git, worktrees } = await fixture(context);
  const side = path.join(bundleRoot, "repo+side");
  await worktrees.add({ target: side, branch: "side", create: true, from: "HEAD" });
  const loss = async () => await worktrees.removalLoss(await worktrees.linked(side));

  await fs.writeFile(path.join(side, "a.txt"), "edited\n");
  assert.match(await loss() ?? "", /uncommitted or untracked files/u);
  await git(side, "checkout", "--", "a.txt");
  await fs.writeFile(path.join(side, "new.txt"), "new\n");
  assert.match(await loss() ?? "", /uncommitted or untracked files/u);
  await fs.rm(path.join(side, "new.txt"));

  await git(side, "checkout", "--quiet", "--detach");
  await git(side, "commit", "--quiet", "--allow-empty", "-m", "branchless");
  assert.match(await loss() ?? "", /1 commit no branch, tag or remote holds/u);
  await git(side, "checkout", "--quiet", "side");

  await fs.writeFile(path.join(side, "debug.log"), "ignored\n");
  assert.equal(await loss(), null);
  await worktrees.remove(await worktrees.linked(side));
  await assert.rejects(fs.stat(side));
  assert.equal(await git(root, "rev-parse", "side"), await git(root, "rev-parse", "HEAD"));
  await assert.rejects(worktrees.linked(side), /not a linked worktree/u);
  await assert.rejects(worktrees.linked(root), /main worktree/u);
});
