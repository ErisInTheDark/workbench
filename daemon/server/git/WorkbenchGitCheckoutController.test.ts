/* Exports: none; real Git tests protect that ref moves report disturbed threads instead of stranding their claims, that a
 * conflicted stash restore keeps the stash with plain markers and no merge in progress, that restores never touch
 * claimed files, and that upstream pulls fetch first and honour their mode. */
import assert from "node:assert/strict";
import test from "node:test";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import fs from "node:fs/promises";
import path from "node:path";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import type { GitArcRegistryEntry } from "../lib/workbench/git/GitArcRegistry";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "../lib/workbench/git/GitTestFixtureCache";
import WorkbenchBranchPositionController from "./WorkbenchBranchPositionController";
import WorkbenchGitCheckoutController from "./WorkbenchGitCheckoutController";

const execute = promisify(execFile);
const projectId = ProjectIdSchema.parse("project");
const fixtures = new GitTestFixtureCache();
const GIT_CONFIG = [["user.name", "Workbench test"], ["user.email", "test@workbench.invalid"],
  ["commit.gpgsign", "false"], ["core.autocrlf", "false"]] as const;

/** One root commit of `a.txt`. */
const CHECKOUT_FIXTURE = {
  commits: [{ files: { "a.txt": "one\n" }, message: "a.txt" }],
  name: "git-checkout",
  prepare: async ({ runGit }) => {
    for (const [key, value] of GIT_CONFIG) await runGit(["config", key, value]);
    return {};
  },
} satisfies GitTestFixtureSpec;

/** `repo` tracks a bare `origin.git`; `other`, a second clone, publishes commits `repo` has never fetched. */
const CHECKOUT_ORIGIN_FIXTURE = {
  commits: [{ files: { "base.txt": "base\n" }, message: "base.txt" }],
  name: "git-checkout-origin",
  prepare: async ({ bundleRoot, runGit }) => {
    for (const [key, value] of GIT_CONFIG) await runGit(["config", key, value]);
    await runGit(["init", "--quiet", "--bare", "-b", "main", "origin.git"], { cwd: bundleRoot });
    await runGit(["remote", "add", "origin", path.join(bundleRoot, "origin.git")]);
    await runGit(["push", "--quiet", "-u", "origin", "main"]);
    // `clone -c` stores the config before checkout, so the clone's files land with the line endings it keeps.
    await runGit(["clone", "--quiet", ...GIT_CONFIG.flatMap(([key, value]) => ["-c", `${key}=${value}`]), "origin.git", "other"],
      { cwd: bundleRoot });
    return {};
  },
} satisfies GitTestFixtureSpec;

function checkout(root: string) {
  const git = async (...args: string[]) => (await execute("git", args, {
    cwd: root, windowsHide: true, env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1" },
  })).stdout.trim();
  const write = (file: string, content: string) => fs.writeFile(path.join(root, file), content);
  const commit = async (file: string, content: string) => {
    await write(file, content);
    await git("add", file);
    await git("commit", "-m", file);
    return git("rev-parse", "HEAD");
  };
  return { git, write, commit };
}

/** With `origin`, the checkout tracks a bare origin that a second clone publishes to through `publish`. */
async function fixture(t: test.TestContext, { claims = [], origin = false }: {
  claims?: Array<Pick<GitArcRegistryEntry, "threadId" | "claimedPaths">>;
  origin?: boolean;
} = {}) {
  const copy = await fixtures.copyFresh(origin ? CHECKOUT_ORIGIN_FIXTURE : CHECKOUT_FIXTURE);
  t.after(() => copy.dispose());
  const { root } = copy;
  const { git, write, commit } = checkout(root);
  const other = checkout(path.join(copy.bundleRoot, "other"));
  if (origin) {
    // The template's checkouts name the template's origin; each copy publishes to and pulls from its own.
    const url = path.join(copy.bundleRoot, "origin.git");
    await Promise.all([git("remote", "set-url", "origin", url), other.git("remote", "set-url", "origin", url)]);
  }
  const publish = async (file: string, content: string) => {
    const sha = await other.commit(file, content);
    await other.git("push", "--quiet", "origin", "main");
    return sha;
  };
  const positions = new WorkbenchBranchPositionController({ resolveRoot: async () => root, log: () => undefined });
  t.after(() => positions.dispose());
  const controller = new WorkbenchGitCheckoutController({
    resolveRoot: async () => root,
    resolveIdentity: async () => null,
    readOwner: async threadId => ({ id: threadId, projectId, entry: { title: threadId } as never }),
    transitions: {
      read: async (_key, operation) => await operation(), run: async (_key, operation) => await operation(),
      runMany: async (_keys, operation) => await operation(),
    },
    discoverProject: async () => null,
    fetchUpstream: async id => await positions.fetch(id),
    listClaims: async () => claims.map(claim => ({
      checkpointCommit: "x", intentDescription: "", intentName: "", updatedAt: "", phase: "active", ...claim,
    })),
  });
  return { root, git, write, commit, controller, publish };
}

test("a branch switch reports threads with live claims and moves only once disturbing them is admitted", async t => {
  const f = await fixture(t, { claims: [{ threadId: "agent", claimedPaths: ["a.txt"] }] });
  await f.git("branch", "side");
  const reported = await f.controller.mutate({ projectId, action: "switchBranch", branch: "side", disturb: false });
  assert.equal(reported.status, "disturbs");
  assert.deepEqual(reported.status === "disturbs" ? reported.owners.map(owner => owner.id) : [], ["agent"]);
  assert.equal(await f.git("branch", "--show-current"), "main");
  assert.equal((await f.controller.mutate({ projectId, action: "switchBranch", branch: "side", disturb: true })).status, "complete");
  assert.equal(await f.git("branch", "--show-current"), "side");
});

test("a conflicted stash restore keeps the stash and leaves only worktree markers", async t => {
  const f = await fixture(t);
  await f.write("a.txt", "stashed\n");
  await f.git("stash", "push", "-m", "idea");
  const sha = await f.git("rev-parse", "stash@{0}");
  await f.commit("a.txt", "moved on\n");
  const result = await f.controller.mutate({ projectId, action: "restoreStash", sha });
  assert.deepEqual(result.status === "complete" ? result.conflicts : null, ["a.txt"]);
  assert.match(await fs.readFile(path.join(f.root, "a.txt"), "utf8"), /<<<<<<<[\s\S]*stashed/u);
  assert.equal(await f.git("ls-files", "--unmerged"), "", "no merge is left in progress");
  assert.equal(await f.git("rev-parse", "stash@{0}"), sha, "the stash survives a conflicted restore");
});

test("a pull fetches upstream commits this checkout never fetched and fast-forwards onto them", async t => {
  const f = await fixture(t, { origin: true });
  const published = await f.publish("remote.txt", "remote\n");
  const result = await f.controller.pull({ projectId, mode: "fastForward" });
  assert.equal(result.kind === "applied" ? result.mode : result.kind, "fastForward");
  assert.equal(await f.git("rev-parse", "HEAD"), published);
  assert.equal(await fs.readFile(path.join(f.root, "remote.txt"), "utf8"), "remote\n");
});

test("a rebase pull replays the unpublished local commit onto the upstream tip", async t => {
  const f = await fixture(t, { origin: true });
  const published = await f.publish("remote.txt", "remote\n");
  await f.commit("local.txt", "local\n");
  const result = await f.controller.pull({ projectId, mode: "rebase" });
  assert.equal(result.kind === "applied" ? result.mode : result.kind, "replay");
  assert.equal(await f.git("rev-parse", "HEAD~1"), published);
  assert.equal(await f.git("log", "-1", "--format=%s"), "local.txt");
  assert.equal(await f.git("status", "--porcelain"), "");
});

test("a fast-forward pull refuses a diverged branch and moves nothing", async t => {
  const f = await fixture(t, { origin: true });
  await f.publish("remote.txt", "remote\n");
  const local = await f.commit("local.txt", "local\n");
  const result = await f.controller.pull({ projectId, mode: "fastForward" });
  assert.equal(result.kind, "blocked");
  assert.equal(await f.git("rev-parse", "HEAD"), local);
});

test("a clean stash restore applies its untracked files and drops the stash", async t => {
  const f = await fixture(t);
  await f.write("new.txt", "fresh\n");
  await f.git("stash", "push", "--include-untracked", "-m", "idea");
  const sha = await f.git("rev-parse", "stash@{0}");
  assert.equal((await f.controller.mutate({ projectId, action: "restoreStash", sha })).status, "complete");
  assert.equal(await fs.readFile(path.join(f.root, "new.txt"), "utf8"), "fresh\n");
  assert.equal(await f.git("stash", "list"), "");
});

test("a stash restore refuses to write files a thread claims", async t => {
  const f = await fixture(t, { claims: [{ threadId: "agent", claimedPaths: ["a.txt"] }] });
  await f.write("a.txt", "stashed\n");
  await f.git("stash", "push", "-m", "idea");
  const sha = await f.git("rev-parse", "stash@{0}");
  await assert.rejects(f.controller.mutate({ projectId, action: "restoreStash", sha }), /claims/u);
  assert.equal(await fs.readFile(path.join(f.root, "a.txt"), "utf8"), "one\n");
});

test("undoing HEAD keeps its changes in the worktree and refuses older commits", async t => {
  const f = await fixture(t);
  const first = await f.git("rev-parse", "HEAD");
  const second = await f.commit("a.txt", "two\n");
  await assert.rejects(f.controller.mutate({ projectId, action: "undoCommit", sha: first, disturb: false }), /latest/u);
  assert.equal((await f.controller.mutate({ projectId, action: "undoCommit", sha: second, disturb: false })).status, "complete");
  assert.equal(await f.git("rev-parse", "HEAD"), first);
  assert.equal(await fs.readFile(path.join(f.root, "a.txt"), "utf8"), "two\n");
});
