/* Exports: none; real Git tests protect integration ancestry, dirty work, line-ending-only stat dirt, published history
 * (device copies rewritable only by choice), equivalence-checked replacement and publication rollback. */
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { checkpointNamespace } from "workbench-shared/workbench/git/git-arc-storage";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "./GitTestFixtureCache";
import WorkbenchGitIntegration from "./WorkbenchGitIntegration";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const execute = promisify(execFile);
const fixtures = new GitTestFixtureCache();

/** Local `main` one commit ahead of their base; `incoming` is a sibling commit on the same base. */
const DIVERGED_FIXTURE = {
  commits: [{ files: { "base.txt": "base\n" }, message: "base.txt" }],
  name: "git-integration-diverged",
  prepare: async ({ repositoryRoot, runGit }) => {
    await runGit(["config", "commit.gpgsign", "false"]);
    const base = (await runGit(["rev-parse", "HEAD"])).trim();
    const commit = async (file: string) => {
      await fs.writeFile(path.join(repositoryRoot, file), `${file.replace(".txt", "")}\n`);
      await runGit(["add", file]);
      await runGit(["commit", "--quiet", "-m", file]);
      return (await runGit(["rev-parse", "HEAD"])).trim();
    };
    const incoming = await commit("incoming.txt");
    await runGit(["reset", "--quiet", "--hard", base]);
    return { incoming, local: await commit("local.txt") };
  },
} satisfies GitTestFixtureSpec<{ incoming: string; local: string }>;

async function fixture(t: test.TestContext) {
  const copy = await fixtures.copyFresh(DIVERGED_FIXTURE);
  t.after(() => copy.dispose());
  const { root, state: { incoming, local } } = copy;
  const git = async (...args: string[]) => (await execute("git", args, {
    cwd: root, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout.trim();
  const status = () => git("status", "--porcelain", "--untracked-files=all");
  return { root, git, local, incoming, status, integration: new WorkbenchGitIntegration(new WorkbenchGitRepository(root)) };
}

test("local commits a configured remote or a peer daemon already holds are blocked instead of rewritten", async t => {
  const f = await fixture(t);
  await f.git("remote", "add", "elsewhere", f.root);
  await f.git("update-ref", "refs/remotes/elsewhere/main", f.local);
  const remote = await f.integration.prepare(f.incoming);
  assert.equal(remote.kind, "blocked");
  assert.match(remote.kind === "blocked" ? remote.reason ?? "" : "", /refs\/remotes\/elsewhere\/main/u);
  assert.equal(await f.git("rev-parse", "HEAD"), f.local);

  await f.git("remote", "remove", "elsewhere");
  await f.git("update-ref", "refs/remotes/wb-peer/main", f.local);
  const peer = await f.integration.prepare(f.incoming);
  assert.equal(peer.kind, "blocked");
  assert.match(peer.kind === "blocked" ? peer.reason ?? "" : "", /refs\/remotes\/wb-peer\/main/u);
});

test("a chosen rebase rewrites commits only devices hold, but never a configured remote's", async t => {
  const f = await fixture(t);
  await f.git("update-ref", "refs/remotes/wb-peer/main", f.local);
  const plan = await f.integration.prepare(f.incoming, "replay", { rewriteDeviceCopies: true });
  assert.equal(plan.kind, "replay");
  await f.integration.apply(plan);
  assert.equal(await f.git("rev-parse", "HEAD^"), f.incoming);

  await f.git("reset", "--hard", f.local);
  await f.git("update-ref", "refs/remotes/origin/main", f.local);
  assert.equal((await f.integration.prepare(f.incoming, "replay", { rewriteDeviceCopies: true })).kind, "blocked");
});

/** `rewritten`: the local commit replayed onto `incoming`, as another folder's rebase would leave it. */
async function rebasedElsewhere(f: Awaited<ReturnType<typeof fixture>>) {
  await f.git("checkout", "-q", "--detach", f.incoming);
  await f.git("cherry-pick", f.local);
  const rewritten = await f.git("rev-parse", "HEAD");
  await f.git("checkout", "-q", "main");
  return rewritten;
}

test("replacement drops only local commits the incoming branch carries equivalents of", async t => {
  const f = await fixture(t);
  const rewritten = await rebasedElsewhere(f);
  const plan = await f.integration.prepare(rewritten, "replace");
  assert.equal(plan.kind, "replace");
  await f.integration.apply(plan);
  assert.equal(await f.git("rev-parse", "HEAD"), rewritten);
  assert.equal(await f.status(), "");
});

test("replacement refuses a local commit without an equivalent, and dirty overlap, changing nothing", async t => {
  const f = await fixture(t);
  const rewritten = await rebasedElsewhere(f);
  await fs.writeFile(path.join(f.root, "incoming.txt"), "my unsaved work\n");
  const dirty = await f.integration.prepare(rewritten, "replace");
  assert.deepEqual(dirty.kind === "blocked" && dirty.conflicts, ["incoming.txt"]);
  await fs.rm(path.join(f.root, "incoming.txt"));
  await fs.writeFile(path.join(f.root, "here.txt"), "made only here\n");
  await f.git("add", "here.txt");
  await f.git("commit", "-m", "made only here");
  const own = await f.git("rev-parse", "HEAD");
  const plan = await f.integration.prepare(rewritten, "replace");
  assert.equal(plan.kind, "blocked");
  assert.match(plan.kind === "blocked" ? plan.reason ?? "" : "", /Pull first: this folder has 1 commit/u);
  assert.equal(await f.git("rev-parse", "HEAD"), own);
});

test("merge preserves both published histories and unrelated staged and unstaged work", async t => {
  const f = await fixture(t);
  await f.git("update-ref", "refs/remotes/published/main", f.local);
  await fs.writeFile(path.join(f.root, "base.txt"), "staged\n");
  await f.git("add", "base.txt");
  await fs.writeFile(path.join(f.root, "base.txt"), "unstaged\n");
  const before = await f.status();
  const plan = await f.integration.prepare(f.incoming, "merge");
  assert.equal(plan.kind, "merge");
  await f.integration.apply(plan);
  assert.deepEqual((await f.git("rev-parse", "HEAD^1", "HEAD^2")).split(/\r?\n/u), [f.local, f.incoming]);
  assert.equal(await f.git("show", "HEAD:incoming.txt"), "incoming");
  assert.equal(await f.git("show", "HEAD:local.txt"), "local");
  assert.equal(await f.git("rev-parse", "refs/remotes/published/main"), f.local);
  assert.equal(await f.status(), before);
  assert.equal(await f.git("show", ":base.txt"), "staged");
  assert.equal(await fs.readFile(path.join(f.root, "base.txt"), "utf8"), "unstaged\n");
  assert.equal((await f.integration.prepare(f.incoming, "merge")).kind, "current");
});

test("fast-forward-only refuses divergence, and merge refuses incoming dirty overlap, changing nothing", async t => {
  const f = await fixture(t);
  const fastForward = await f.integration.prepare(f.incoming, "fastForward");
  assert.equal(fastForward.kind, "blocked");
  assert.equal(await f.git("rev-parse", "HEAD"), f.local);
  assert.equal(await f.status(), "");

  await fs.writeFile(path.join(f.root, "incoming.txt"), "my unsaved work\n");
  const plan = await f.integration.prepare(f.incoming, "merge");
  assert.equal(plan.kind, "blocked");
  assert.deepEqual(plan.kind === "blocked" && plan.conflicts, ["incoming.txt"]);
  assert.equal(await f.git("rev-parse", "HEAD"), f.local);
  assert.equal(await fs.readFile(path.join(f.root, "incoming.txt"), "utf8"), "my unsaved work\n");
});

/** HEAD at `incoming`, with `next` one commit ahead rewriting base.txt, so a fast-forward replaces base.txt. */
async function behindOnBase(f: Awaited<ReturnType<typeof fixture>>) {
  await f.git("reset", "--hard", f.incoming);
  await fs.writeFile(path.join(f.root, "base.txt"), "next\n");
  await f.git("commit", "-am", "next");
  const next = await f.git("rev-parse", "HEAD");
  await f.git("reset", "--hard", f.incoming);
  return next;
}

test("a line-ending-only rewrite under autocrlf neither blocks nor breaks an overlapping fast-forward", async t => {
  const f = await fixture(t);
  await f.git("config", "core.autocrlf", "true");
  const next = await behindOnBase(f);
  // Checked out as CRLF; a tool rewriting it as LF changes its size but not its normalised content.
  await fs.writeFile(path.join(f.root, "base.txt"), "base\n");
  assert.equal(await f.status(), "M base.txt");
  assert.equal(await f.git("diff", "--name-only"), "");
  const plan = await f.integration.prepare(next);
  assert.equal(plan.kind, "fastForward");
  await f.integration.apply(plan);
  assert.equal(await f.git("rev-parse", "HEAD"), next);
  assert.equal(await f.status(), "");
});

test("a real CRLF rewrite without autocrlf still blocks overlapping incoming work", async t => {
  const f = await fixture(t);
  const next = await behindOnBase(f);
  await fs.writeFile(path.join(f.root, "base.txt"), "base\r\n");
  const plan = await f.integration.prepare(next);
  assert.equal(plan.kind, "blocked");
  assert.deepEqual(plan.kind === "blocked" && plan.conflicts, ["base.txt"]);
  assert.equal(await fs.readFile(path.join(f.root, "base.txt"), "utf8"), "base\r\n");
});

test("failed ref publication restores the worktree and index to the original HEAD", async t => {
  const f = await fixture(t);
  const repository = new WorkbenchGitRepository(f.root);
  const checkpoint = await f.git("commit-tree", await f.git("rev-parse", "HEAD^{tree}"), "-p", f.local, "-m", "checkpoint");
  const checkpointRef = `${checkpointNamespace("thread")}/${checkpoint}`;
  await repository.updateRef(checkpointRef, checkpoint);
  const plan = await f.integration.prepare(f.incoming);
  assert.equal(plan.kind, "replay");
  // A concurrent writer moves a remapped ref, so the atomic publication's expected old value no longer matches.
  await repository.updateRef(checkpointRef, f.local, checkpoint);
  await assert.rejects(f.integration.apply(plan));
  assert.equal(await f.git("rev-parse", "HEAD"), f.local);
  assert.equal(await f.status(), "");
  await assert.rejects(fs.access(path.join(f.root, "incoming.txt")));
});
