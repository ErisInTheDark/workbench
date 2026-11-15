/* Exports: none; tests protect what a clone carries, what stays home, and the identity that groups copies. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import WorkbenchGitPeerClone, { GIT_PEER_CLONE_REFUSED } from "./WorkbenchGitPeerClone";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const execute = promisify(execFile);
// The clone runs Git with this process's configuration, so assertions must read the worktree through the same one.
const ENV = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

async function workspace(t: test.TestContext, objectFormat: "sha1" | "sha256" = "sha1") {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-peer-clone-");
  t.after(() => temporary.dispose());
  const sender = path.join(temporary.path, "sender");
  const git = async (cwd: string, ...args: string[]) => (await execute("git", args, { cwd, env: ENV, windowsHide: true })).stdout.trim();
  await git(temporary.path, "init", "--quiet", `--object-format=${objectFormat}`, "--initial-branch=main", sender);
  for (const [key, value] of [["user.name", "Clone test"], ["user.email", "clone@workbench.invalid"], ["commit.gpgsign", "false"]]) {
    await git(sender, "config", key!, value!);
  }
  const commit = async (file: string) => {
    await fs.writeFile(path.join(sender, file), `${file}\n`);
    await git(sender, "add", file);
    await git(sender, "commit", "--quiet", "-m", file);
    return await git(sender, "rev-parse", "HEAD");
  };
  /** Streams the sender through a real bundle into a new folder, as the two daemons would. */
  const copy = async (name = "copy") => {
    const opened = await WorkbenchGitPeerClone.open(await WorkbenchGitRepository.open(sender), new AbortController().signal);
    const target = path.join(temporary.path, name);
    await fs.mkdir(target);
    const body = new PassThrough();
    opened.bundle.pipe(body);
    await Promise.all([WorkbenchGitPeerClone.populate(target, opened.manifest, body, new AbortController().signal), opened.done]);
    return { ...opened, target };
  };
  return { sender, git, commit, copy };
}

test("a clone carries branches, tags, origin tracking refs, upstream and HEAD, and leaves peer and Workbench refs home", async t => {
  const w = await workspace(t);
  const base = await w.commit("base.txt");
  await w.git(w.sender, "tag", "v1");
  await w.git(w.sender, "branch", "feature");
  const head = await w.commit("main.txt");
  await w.git(w.sender, "remote", "add", "origin", "https://example.test/owner/repo.git");
  await w.git(w.sender, "update-ref", "refs/remotes/origin/main", base);
  await w.git(w.sender, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  await w.git(w.sender, "config", "branch.main.remote", "origin");
  await w.git(w.sender, "config", "branch.main.merge", "refs/heads/main");
  await w.git(w.sender, "update-ref", "refs/remotes/wb-peer-12345678/main", base);
  await w.git(w.sender, "update-ref", "refs/workbench/arc/state", base);
  await fs.writeFile(path.join(w.sender, "uncommitted.txt"), "stays home\n");

  const { target, manifest, identified } = await w.copy();
  assert.equal(identified, false);
  assert.equal(manifest.identity, null);
  assert.equal(await w.git(target, "rev-parse", "HEAD"), head);
  assert.equal(await w.git(target, "symbolic-ref", "HEAD"), "refs/heads/main");
  assert.equal(await w.git(target, "status", "--porcelain"), "");
  assert.equal(await w.git(target, "remote", "get-url", "origin"), "https://example.test/owner/repo.git");
  assert.equal(await w.git(target, "rev-parse", "--abbrev-ref", "main@{upstream}"), "origin/main");
  assert.deepEqual((await w.git(target, "for-each-ref", "--format=%(refname)")).split(/\r?\n/u).sort(), [
    "refs/heads/feature", "refs/heads/main", "refs/remotes/origin/main", "refs/tags/v1",
  ]);
  assert.equal(await fs.stat(path.join(target, "uncommitted.txt")).then(() => true, () => false), false);
});

test("an origin-less repository gives sender and copy one portable identity", async t => {
  const w = await workspace(t);
  await w.commit("base.txt");
  const first = await w.copy("first");
  assert.equal(first.identified, true);
  const identity = await w.git(w.sender, "config", "--get", "workbench.identity");
  assert.equal(first.manifest.identity, identity);
  assert.equal(await w.git(first.target, "config", "--get", "workbench.identity"), identity);
  assert.equal(await w.git(first.target, "remote"), "");
  const second = await w.copy("second");
  assert.equal(second.identified, false);
  assert.equal(await w.git(second.target, "config", "--get", "workbench.identity"), identity);
});

test("a detached sender copies detached at the same commit", async t => {
  const w = await workspace(t);
  const base = await w.commit("base.txt");
  await w.commit("next.txt");
  await w.git(w.sender, "checkout", "--quiet", "--detach", base);
  const { target, manifest } = await w.copy();
  assert.equal(manifest.head.branch, null);
  assert.equal(await w.git(target, "rev-parse", "HEAD"), base);
  await assert.rejects(w.git(target, "symbolic-ref", "-q", "HEAD"));
});

test("a sha256 repository copies in its own object format", async t => {
  const w = await workspace(t, "sha256");
  const head = await w.commit("base.txt");
  const { target } = await w.copy();
  assert.equal(await w.git(target, "rev-parse", "--show-object-format"), "sha256");
  assert.equal(await w.git(target, "rev-parse", "HEAD"), head);
});

test("a repository without commits is refused before anything streams", async t => {
  const w = await workspace(t);
  await assert.rejects(WorkbenchGitPeerClone.open(await WorkbenchGitRepository.open(w.sender), new AbortController().signal),
    (error: Error) => error.name === GIT_PEER_CLONE_REFUSED);
});
