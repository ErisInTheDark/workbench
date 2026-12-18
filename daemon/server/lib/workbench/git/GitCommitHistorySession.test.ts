/*
 * Exports: none. Protect commit history sessions: plans squash, reorder, split and drop landed unpushed commits with
 * HEAD's tree kept (or short of only dropped hunks, which stay in the worktree), untouched commits keep their ids, other
 * threads' arcs follow the branch, moved changes stay findable through aliases and origins, refusals change nothing, and
 * undo restores the branch, index and arc state exactly.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";

import type { GitArcHistoryReport, GitCommitHistoryPlan } from "workbench-shared/workbench/git/git-arc-history";
import GitArcHistoryRewriter from "./GitArcHistoryRewriter";
import GitArcRegistry from "./GitArcRegistry";
import GitCommitHistorySession, { type GitCommitHistoryOperation } from "./GitCommitHistorySession";
import GitObjectReadSession from "./GitObjectReadSession";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const execFileAsync = promisify(execFile);
const lines = (edits: Record<number, string> = {}) => Array.from({ length: 9 }, (_, index) => edits[index + 1] ?? String(index + 1)).join("\n") + "\n";

/** `one` edits a.txt line 1 and adds one.txt; `two` edits the line beside it; `three` edits b.txt line 1; `four` edits both files' line 9. */
const COMMITS_FIXTURE: GitTestFixtureSpec = {
  commits: [
    { files: { "a.txt": lines(), "b.txt": lines() }, message: "base" },
    { files: { "a.txt": lines({ 1: "1 one" }), "one.txt": "one\n" }, message: "one" },
    { files: { "a.txt": lines({ 1: "1 one", 2: "2 two" }) }, message: "two" },
    { files: { "b.txt": lines({ 1: "1 three" }) }, message: "three\n\nwhy three" },
    { files: { "a.txt": lines({ 1: "1 one", 2: "2 two", 9: "9 four" }), "b.txt": lines({ 1: "1 three", 9: "9 four" }) }, message: "four" },
  ],
  name: "commit-history",
  revision: 1,
};

const fixtures = new GitTestFixtureCache();

async function branch(context: TestContext) {
  const copy = await fixtures.copyFresh(COMMITS_FIXTURE);
  context.after(copy.dispose);
  const cwd = copy.root;
  const repository = await WorkbenchGitRepository.open(cwd);
  const git = async (...args: string[]) => (await execFileAsync("git", args, { cwd, encoding: "utf8", windowsHide: true })).stdout.trim();
  const [one, two, three, four] = (await git("rev-list", "--reverse", "HEAD~4..HEAD")).split("\n");
  const session = new GitCommitHistorySession(repository, "owner");
  const run = async (request: Exclude<GitCommitHistoryOperation, { operation: "diff" }>): Promise<GitArcHistoryReport> => {
    const report = await session.run(request);
    assert.ok(typeof report !== "string");
    return report;
  };
  const titles = async () => (await git("log", "--format=%s", "HEAD")).split("\n").reverse();
  const worktree = async (files: string[]) => Object.fromEntries(await Promise.all(files.map(async file => (
    [file, await fs.readFile(path.join(cwd, file), "utf8").catch(() => null)] as const
  ))));
  const plan = (commits: GitCommitHistoryPlan["commits"], extra: Partial<GitCommitHistoryPlan> = {}): GitCommitHistoryPlan => ({
    from: one!, onConflict: "pause", pinned: [], drop: [], commits, ...extra,
  });
  return { commits: { one: one!, two: two!, three: three!, four: four! }, cwd, git, plan, repository, run, titles, worktree };
}

const FILES = ["a.txt", "b.txt", "one.txt"];

test("a squash keeps HEAD's tree and untouched commits' ids, moves other arcs along, and undoes exactly", async context => {
  const { commits, cwd, git, plan, repository, run, titles, worktree } = await branch(context);
  const headTree = await git("rev-parse", "HEAD^{tree}");
  const worktreeBefore = await worktree(FILES);
  await new WorkbenchGitCheckpointController().createAndStartPlan({ cwd, threadId: "other", intentName: "other", paths: ["b.txt"] });

  const view = await run({ operation: "start", from: null, plan: plan([
    { from: [commits.one], title: "one" },
    { from: [commits.two, commits.three], title: "two and three" },
    { from: [commits.four], title: "four" },
  ]) });
  assert.equal(view.phase, "finished");
  assert.deepEqual(view.top, { differing: [], unexplained: [] });
  assert.deepEqual(view.refusals, []);
  assert.deepEqual(view.layers.flatMap(({ proposals }) => proposals.map(({ title }) => title)), ["one", "two and three", "four"]);

  const applied = await run({ operation: "apply" });
  assert.equal(applied.phase, "applied");
  assert.ok(applied.undoable);
  assert.deepEqual(await titles(), ["base", "one", "two and three", "four"]);
  assert.equal(await git("rev-parse", "HEAD^{tree}"), headTree);
  assert.equal(await git("rev-parse", "HEAD~2"), commits.one, "the untouched oldest commit keeps its id");
  assert.deepEqual(await worktree(FILES), worktreeBefore);
  assert.equal(await git("status", "--porcelain"), "");
  const newHead = await git("rev-parse", "HEAD");
  const other = await new GitArcRegistry(repository).find({ threadId: "other" });
  assert.equal(await repository.resolveParent(other!.checkpointCommit), newHead, "another thread's arc follows the branch");

  const squashed = await git("rev-parse", "HEAD~1");
  const origins = await GitObjectReadSession.run(async () => await new GitArcHistoryRewriter(repository).originClosure(squashed));
  assert.deepEqual(new Set(origins), new Set([squashed, commits.two, commits.three]));

  await run({ operation: "undo" });
  assert.equal(await git("rev-parse", "HEAD"), commits.four);
  assert.equal(await git("status", "--porcelain"), "");
  assert.equal(await repository.resolveParent((await new GitArcRegistry(repository).find({ threadId: "other" }))!.checkpointCommit), commits.four);
});

test("a reorder pauses on adjacent edits, resumes after resolving, and aliases each old commit to where its change went", async context => {
  const { commits, cwd, git, plan, repository, run, titles } = await branch(context);
  const headTree = await git("rev-parse", "HEAD^{tree}");
  const scratch = path.join(cwd, ".workbench", "commit-history", "owner", "a.txt");
  let view = await run({ operation: "start", from: null, plan: plan([
    { from: [commits.two], title: "two" },
    { from: [commits.one], title: "one" },
    { from: [commits.three], title: "three" },
    { from: [commits.four], title: "four" },
  ]) });
  assert.equal(view.paused?.step, 1);
  assert.deepEqual(view.paused?.files, ["a.txt"]);
  await fs.writeFile(scratch, lines({ 2: "2 two" }));
  view = await run({ operation: "resolve", strategies: [], forget: [] });
  assert.equal(view.paused?.step, 2);
  await fs.writeFile(scratch, lines({ 1: "1 one", 2: "2 two" }));
  view = await run({ operation: "resolve", strategies: [], forget: [] });
  assert.equal(view.phase, "finished");
  assert.deepEqual(view.top, { differing: [], unexplained: [] });

  await run({ operation: "apply" });
  assert.deepEqual(await titles(), ["base", "two", "one", "three", "four"]);
  assert.equal(await git("rev-parse", "HEAD^{tree}"), headTree);
  const holder = await GitObjectReadSession.run(async () => await new GitArcHistoryRewriter(repository).resolveAlias(commits.one));
  assert.equal(await git("log", "-1", "--format=%s", holder), "one");
  assert.equal(await git("show", `${holder}:a.txt`), lines({ 1: "1 one", 2: "2 two" }).trim());
});

test("a split by paths makes one commit per part, and rest collects the commits left unplaced", async context => {
  const { commits, git, plan, run, titles } = await branch(context);
  const headTree = await git("rev-parse", "HEAD^{tree}");
  await run({ operation: "start", from: null, plan: plan([
    { from: [commits.one], paths: ["one.txt"], title: "add one.txt" },
    { from: [commits.one], paths: ["a.txt"], title: "edit a line" },
    { from: "rest", title: "rest" },
  ]) });
  await run({ operation: "apply" });
  assert.deepEqual(await titles(), ["base", "add one.txt", "edit a line", "rest"]);
  assert.equal(await git("show", "--name-only", "--format=", "HEAD~2"), "one.txt");
  assert.equal(await git("rev-parse", "HEAD^{tree}"), headTree);
});

test("a drop leaves only its own hunks in the worktree, keeps later edits to the same file, and undo restores the index", async context => {
  const { commits, git, plan, run, titles, worktree } = await branch(context);
  const worktreeBefore = await worktree(FILES);
  await run({ operation: "start", from: null, plan: plan([
    { from: [commits.one], title: "one" },
    { from: [commits.two], title: "two" },
    { from: [commits.four], title: "four" },
  ], { drop: [commits.three], onConflict: "defer" }) });
  const applied = await run({ operation: "apply" });
  assert.deepEqual(applied.uncommitted, ["b.txt"]);
  assert.deepEqual(await titles(), ["base", "one", "two", "four"]);
  assert.equal(await git("show", "HEAD:b.txt"), lines({ 9: "9 four" }).trim());
  assert.deepEqual(await worktree(FILES), worktreeBefore, "the worktree keeps the dropped hunks");
  assert.equal(await git("status", "--porcelain"), "M b.txt", "the dropped hunks are unstaged changes");

  await run({ operation: "undo" });
  assert.equal(await git("rev-parse", "HEAD"), commits.four);
  assert.equal(await git("status", "--porcelain"), "");
});

test("apply refuses, changing nothing, while another thread holds a dropped file, once HEAD moved, and for pushed commits", async context => {
  const { commits, cwd, git, plan, run } = await branch(context);
  const dropThree = plan([{ from: "rest", title: "rest" }], { drop: [commits.three] });
  await new WorkbenchGitCheckpointController().createAndStartPlan({ cwd, threadId: "holder", intentName: "holder", paths: ["b.txt"] });
  const held = await run({ operation: "start", from: null, plan: dropThree });
  assert.match(held.refusals.join("\n"), /other threads hold: holder \(b\.txt\)/u);
  await assert.rejects(run({ operation: "apply" }), /other threads hold/u);
  assert.equal(await git("rev-parse", "HEAD"), commits.four);
  await run({ operation: "end" });

  await run({ operation: "start", from: commits.two, plan: null });
  await git("commit", "--allow-empty", "--quiet", "-m", "moved on");
  await assert.rejects(run({ operation: "apply" }), /HEAD moved/u);
  await run({ operation: "end" });

  await git("update-ref", "refs/remotes/origin/main", commits.two);
  await assert.rejects(run({ operation: "start", from: commits.one, plan: null }), /already present on remote refs/u);
});
