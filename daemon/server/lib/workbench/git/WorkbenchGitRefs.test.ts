/* Exports: none; real Git tests protect upstream counts, peer counts that set rewritten copies apart, marked history,
 * non-forced pushes and approved pushes landing only what was approved, fetch failures that keep
 * git's reason, branch listings with their
 * occupying worktrees, stash listings, and commit/stash file sides including stashed untracked files. */
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { DaemonIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "./GitTestFixtureCache";
import WorkbenchGitPeerTransport from "./WorkbenchGitPeerTransport";
import WorkbenchGitRefs from "./WorkbenchGitRefs";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const execute = promisify(execFile);
const fixtures = new GitTestFixtureCache();

/** One root commit of `a.txt`. */
const LOCAL_FIXTURE = {
  commits: [{ files: { "a.txt": "one\n" }, message: "a.txt" }],
  name: "git-refs-local",
  prepare: async ({ runGit }) => {
    await runGit(["config", "commit.gpgsign", "false"]);
    return {};
  },
} satisfies GitTestFixtureSpec;

/** `repo` seeds a bare `origin.git` that `clone` tracks, so the clone's branch has a real upstream. */
const ORIGIN_FIXTURE = {
  commits: [{ files: { "base.txt": "base.txt\n" }, message: "base.txt" }],
  name: "git-refs-origin",
  prepare: async ({ bundleRoot, runGit }) => {
    await runGit(["config", "commit.gpgsign", "false"]);
    await runGit(["clone", "--quiet", "--bare", "repo", "origin.git"], { cwd: bundleRoot });
    // `clone -c` stores the config before checkout, so the clone's files land with the line endings it keeps.
    await runGit(["clone", "--quiet", ...[["user.name", "Workbench test"], ["user.email", "test@workbench.invalid"],
      ["commit.gpgsign", "false"], ["core.autocrlf", "false"]].flatMap(([key, value]) => ["-c", `${key}=${value}`]),
    "origin.git", "clone"], { cwd: bundleRoot });
    return {};
  },
  revision: 2,
} satisfies GitTestFixtureSpec;

function repository(root: string) {
  const git = async (...args: string[]) => (await execute("git", args, {
    cwd: root, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout.trim();
  const commit = async (file: string, content = `${file}\n`) => {
    await fs.writeFile(path.join(root, file), content);
    await git("add", file);
    await git("commit", "-m", file);
    return git("rev-parse", "HEAD");
  };
  return { root, git, commit, refs: new WorkbenchGitRefs(new WorkbenchGitRepository(root)) };
}

async function localRepository(t: test.TestContext) {
  const copy = await fixtures.copyFresh(LOCAL_FIXTURE);
  t.after(() => copy.dispose());
  return repository(copy.root);
}

async function withOrigin(t: test.TestContext) {
  const copy = await fixtures.copyFresh(ORIGIN_FIXTURE);
  t.after(() => copy.dispose());
  const origin = path.join(copy.bundleRoot, "origin.git");
  const clone = repository(path.join(copy.bundleRoot, "clone"));
  // The template's clone names the template's origin; each copy pushes to its own.
  await clone.git("remote", "set-url", "origin", origin);
  return { scratch: copy.bundleRoot, origin, local: clone, other: repository(copy.root) };
}

test("upstream counts, history marks and pushes follow the branch's real upstream", async t => {
  const { local } = await withOrigin(t);
  const pushed = await local.git("rev-parse", "HEAD");
  const first = await local.commit("one.txt");
  const second = await local.commit("two.txt");
  assert.deepEqual((await local.refs.position([])).upstream, { name: "origin/main", ahead: 2, behind: 0 });

  const history = await local.refs.history({ limit: 2, peers: [] });
  assert.deepEqual(history.commits.map(({ commit, unpushed }) => ({ commit, unpushed })),
    [{ commit: second, unpushed: true }, { commit: first, unpushed: true }]);
  assert.equal(history.complete, false, "the base commit lies beyond the page");
  const all = await local.refs.history({ limit: 10, peers: [] });
  assert.equal(all.complete, true);
  assert.deepEqual(all.commits.at(-1), { ...all.commits.at(-1)!, commit: pushed, unpushed: false, subject: "base.txt" });

  assert.deepEqual(await local.refs.push(), { branch: "main", upstream: "origin/main", pushed: 2 });
  assert.deepEqual((await local.refs.position([])).upstream, { name: "origin/main", ahead: 0, behind: 0 });
  assert.ok((await local.refs.history({ limit: 10, peers: [] })).commits.every(commit => !commit.unpushed));
});

test("an approved push sends exactly the commits the user saw, even after the branch moves on", async t => {
  const { origin, local } = await withOrigin(t);
  const first = await local.commit("one.txt");
  const second = await local.commit("two.txt");
  const outgoing = await local.refs.outgoing();
  assert.deepEqual({ ahead: outgoing.ahead, commits: outgoing.commits, head: outgoing.head }, { ahead: 2, commits: [first, second], head: second });

  await local.commit("later.txt");
  assert.deepEqual(await local.refs.push(undefined, outgoing), { branch: "main", upstream: "origin/main", pushed: 2 });
  assert.equal((await execute("git", ["rev-parse", "main"], { cwd: origin, windowsHide: true })).stdout.trim(), second);
  assert.deepEqual((await local.refs.position([])).upstream, { name: "origin/main", ahead: 1, behind: 0 });
});

test("a peer's copies of commits this branch rewrote count as replaced, not as commits to pull", async t => {
  const local = await localRepository(t);
  const copied = await local.commit("copied.txt");
  const peerOnly = await local.commit("peer-only.txt");
  await local.git("reset", "--hard", copied);
  await local.git("commit", "--amend", "-m", "copied, rebased");
  const peer = { daemonId: DaemonIdSchema.parse("00000000-0000-4000-8000-000000000002"), projectId: ProjectIdSchema.parse("peer") };
  const position = async () => (await local.refs.position([peer])).peers[0];
  await local.git("update-ref", WorkbenchGitPeerTransport.trackingRef(peer, "main"), copied);
  assert.deepEqual(await position(), { ...peer, tip: copied, ahead: 1, behind: 0, replaced: 1 });
  await local.git("update-ref", WorkbenchGitPeerTransport.trackingRef(peer, "main"), peerOnly);
  assert.deepEqual(await position(), { ...peer, tip: peerOnly, ahead: 1, behind: 1, replaced: 1 });
});

test("a push never overwrites upstream commits this branch lacks", async t => {
  const { origin, local, other } = await withOrigin(t);
  await other.git("remote", "add", "origin", origin);
  await other.commit("theirs.txt");
  await other.git("push", "--quiet", "origin", "main");
  const theirs = await other.git("rev-parse", "HEAD");
  await local.commit("mine.txt");
  await local.git("fetch", "--quiet");
  await assert.rejects(local.refs.push(), /pull them first/u);
  assert.equal((await execute("git", ["rev-parse", "main"], { cwd: origin, windowsHide: true })).stdout.trim(), theirs);
});

test("a failed fetch reports git's reason, not only the remote name", async t => {
  const { scratch, local } = await withOrigin(t);
  await local.git("remote", "set-url", "origin", path.join(scratch, "missing.git"));
  await assert.rejects(local.refs.fetchUpstream(), /Could not fetch from origin: \S/u);
});

test("branches carry upstream counts and name the other worktree holding them", async t => {
  const { scratch, local } = await withOrigin(t);
  await local.commit("one.txt");
  await local.git("branch", "side");
  const linked = path.join(scratch, "linked");
  await local.git("worktree", "add", "--quiet", linked, "side");
  const listed = await local.refs.branches();
  assert.equal(listed.current, "main");
  const main = listed.branches.find(branch => branch.name === "main");
  assert.deepEqual(main?.upstream, { name: "origin/main", ahead: 1, behind: 0 });
  assert.equal(main?.worktree, null, "the current checkout does not count as elsewhere");
  const side = listed.branches.find(branch => branch.name === "side");
  assert.ok(side?.worktree && path.resolve(side.worktree) === path.resolve(linked));
});

test("commit files compare against their parent and the root commit against the empty tree", async t => {
  const local = await localRepository(t);
  const root = await local.git("rev-parse", "HEAD");
  const second = await local.commit("a.txt", "one\ntwo\n");
  const detail = await local.refs.objectDetail({ kind: "commit", sha: second });
  assert.equal(detail.subject, "a.txt");
  assert.deepEqual(detail.parents, [root]);
  assert.deepEqual(detail.files.map(({ path, status, additions, deletions }) => ({ path, status, additions, deletions })),
    [{ path: "a.txt", status: "M", additions: 1, deletions: 0 }]);
  assert.equal(detail.undoBlocked, null, "an unpublished HEAD can be undone");
  assert.match((await local.refs.objectDetail({ kind: "commit", sha: root })).undoBlocked ?? "", /latest/u);
  const [rootFile] = await local.refs.objectFiles({ kind: "commit", sha: root });
  assert.equal(rootFile?.sides.head, null);
  assert.equal(rootFile?.file.status, "A");
});

test("stashes list newest first and show tracked changes plus untracked files", async t => {
  const local = await localRepository(t);
  await fs.writeFile(path.join(local.root, "a.txt"), "one\nchanged\n");
  await fs.writeFile(path.join(local.root, "new.txt"), "fresh\n");
  await local.git("stash", "push", "--include-untracked", "-m", "first idea");
  await fs.writeFile(path.join(local.root, "a.txt"), "other\n");
  await local.git("stash", "push", "-m", "second idea");
  const { stashes } = await local.refs.stashes();
  assert.deepEqual(stashes.map(({ index, message }) => ({ index, message })),
    [{ index: 0, message: "second idea" }, { index: 1, message: "first idea" }]);
  const detail = await local.refs.objectDetail({ kind: "stash", sha: stashes[1]!.sha });
  assert.equal(detail.subject, "first idea");
  assert.deepEqual(detail.files.map(file => `${file.status} ${file.path}`).sort(), ["A new.txt", "M a.txt"]);
  assert.equal(await local.refs.stashName(stashes[1]!.sha), "stash@{1}");
  await local.git("stash", "drop", "stash@{1}");
  await assert.rejects(local.refs.objectDetail({ kind: "stash", sha: stashes[1]!.sha }), /gone/u);
});

test("a branch lists only its own stashes and Git's generated names read as unnamed", async t => {
  const local = await localRepository(t);
  await fs.writeFile(path.join(local.root, "a.txt"), "main work\n");
  await local.git("stash", "push");
  await local.git("switch", "--quiet", "-c", "side");
  await fs.writeFile(path.join(local.root, "a.txt"), "side work\n");
  await local.git("stash", "push", "-m", "side idea");
  assert.deepEqual((await local.refs.stashes()).stashes.map(stash => stash.message), ["side idea"]);
  await local.git("switch", "--quiet", "main");
  assert.deepEqual((await local.refs.stashes()).stashes.map(stash => stash.message), [""], "main sees only its unnamed stash");
});
