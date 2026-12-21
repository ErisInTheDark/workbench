/*
 * No production exports. Tests cover object maintenance: sweeps pack loose objects in bounded batches, draining a backlog
 * on a cooldown before sweep packs expire; expiry drops unreachable objects while keeping those any ref reaches, including
 * other worktrees' `refs/worktree/*`, commits Workbench state names only in text, and old objects recent ones point at;
 * keep packs protect what only arc state needs from Git's own gc and let it go once state stops naming it, and a
 * gitlinked commit already lost is reported without failing the run;
 * unreadable loose objects are set aside; runs honour the interval and the daemon's quiet window; machine roots use their
 * own Git dir and shorter grace.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import type { ProcessLogEntry } from "workbench-shared/process/process-log";

import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import { enableGitObjectMaintenance, maintainGitObjectsIfDue, startGitObjectMaintenance } from "./git-object-maintenance";
import { ensureMachineGitWorktree } from "./machine-git-worktrees";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const execFileAsync = promisify(execFile);
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

type Git = ReturnType<typeof gitAt>;

function gitAt(gitArgs: string[]) {
  return async (args: string[], input?: string) => {
    const child = execFileAsync("git", ["-c", "user.name=Test", "-c", "user.email=test@localhost", ...gitArgs, ...args], { windowsHide: true });
    if (input !== undefined) child.child.stdin!.end(input);
    return (await child).stdout.trim();
  };
}

function looseObject(gitDir: string, id: string) {
  return path.join(gitDir, "objects", id.slice(0, 2), id.slice(2));
}

async function exists(file: string) {
  return await fs.stat(file).then(() => true, () => false);
}

async function present(git: Git, id: string) {
  return await git(["cat-file", "-e", id]).then(() => true, () => false);
}

async function ageSweepPacks(gitDir: string, ms: number, prefix = "workbench-sweep-") {
  const packDir = path.join(gitDir, "objects", "pack");
  const past = new Date(Date.now() - ms);
  for (const name of await fs.readdir(packDir)) {
    if (name.startsWith(prefix)) await fs.utimes(path.join(packDir, name), past, past);
  }
}

/** One sweep, then a run once its sweep pack is past the grace. */
async function sweepThenExpire(root: string, gitDir: string, grace = DAY_MS) {
  const now = Date.now();
  await maintainGitObjectsIfDue(root, { now });
  await ageSweepPacks(gitDir, 2 * grace);
  await maintainGitObjectsIfDue(root, { now: now + HOUR_MS });
}

async function project(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-object-maintenance-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  const linked = path.join(temporary.path, "linked");
  await fs.mkdir(root, { recursive: true });
  const git = gitAt(["-C", root]);
  await git(["init", "-q"]);
  await fs.writeFile(path.join(root, "kept.txt"), "kept\n", "utf8");
  await git(["add", "kept.txt"]);
  await git(["commit", "-q", "-m", "base"]);
  await git(["worktree", "add", "-q", "--detach", linked]);
  return { root, linked, git, gitDir: path.join(root, ".git") };
}

/** Arc state reachable only from one worktree's `refs/worktree/*`, which Git's own reachability ignores elsewhere. */
async function worktreeArc(worktree: string, label: string) {
  const git = gitAt(["-C", worktree]);
  const blob = await git(["hash-object", "-w", "--stdin"], `${label} state\n`);
  const tree = await git(["mktree"], `100644 blob ${blob}\tstate.json\n`);
  const commit = await git(["commit-tree", tree, "-m", label]);
  await git(["update-ref", "refs/worktree/workbench/arc", commit]);
  return [blob, tree, commit];
}

/** A commit only Workbench text names, never a ref: what reachability alone would delete. */
async function unreferencedCommit(git: Git, label: string) {
  const blob = await git(["hash-object", "-w", "--stdin"], `${label}\n`);
  const tree = await git(["mktree"], `100644 blob ${blob}\t${label}.txt\n`);
  return [blob, tree, await git(["commit-tree", tree, "-m", label])] as const;
}

/** A checkpoint, with its history and named lineage, that only the linked worktree's arc state gitlinks. */
async function gitlinkedCheckpoint(git: Git, linked: string) {
  const parent = await unreferencedCommit(git, "parent");
  const inLineage = await unreferencedCommit(git, "amended");
  const checkpoint = await git(["commit-tree", parent[1], "-p", parent[2], "-m", `checkpoint\n\namendedFrom: ${inLineage[2]}`]);
  const state = await git(["commit-tree", await git(["mktree"], `160000 commit ${checkpoint}\tcheckpoint\n`), "-m", "arc state"]);
  await gitAt(["-C", linked])(["update-ref", "refs/worktree/workbench/state", state]);
  return [checkpoint, ...parent, ...inLineage];
}

test("a sweep moves every loose object into a pack without losing any", async context => {
  const { root, linked, git, gitDir } = await project(context);
  const ids = [await git(["rev-parse", "HEAD"]), ...await worktreeArc(linked, "linked"), await git(["hash-object", "-w", "--stdin"], "garbage\n")];

  await maintainGitObjectsIfDue(root);

  for (const id of ids) {
    assert.equal(await present(git, id), true);
    assert.equal(await exists(looseObject(gitDir, id)), false);
  }
});

test("expiry drops unreachable objects and keeps history and every worktree's arc refs", async context => {
  const { root, linked, git, gitDir } = await project(context);
  const history = [await git(["rev-parse", "HEAD"]), await git(["rev-parse", "HEAD:kept.txt"])];
  const linkedArc = await worktreeArc(linked, "linked");
  const stale = await git(["hash-object", "-w", "--stdin"], "stale snapshot\n");
  const caches = [path.join(gitDir, "workbench-snapshot-index"), path.join(gitDir, "worktrees", path.basename(linked), "workbench-snapshot-index")];
  for (const cache of caches) await fs.writeFile(cache, "cached");

  await sweepThenExpire(root, gitDir);

  assert.equal(await present(git, stale), false);
  for (const id of [...history, ...linkedArc]) assert.equal(await present(git, id), true);
  for (const cache of caches) assert.equal(await exists(cache), false);
});

test("expiry from a linked worktree keeps the main worktree's arc refs", async context => {
  const { linked, git, gitDir } = await project(context);
  const mainArc = await worktreeArc(path.dirname(gitDir), "main");

  await sweepThenExpire(linked, gitDir);

  for (const id of mainArc) assert.equal(await present(git, id), true);
});

test("expiry keeps commits Workbench state names only in text", async context => {
  const { root, linked, git, gitDir } = await project(context);
  const linkedGit = gitAt(["-C", linked]);
  const inRegistry = await unreferencedCommit(git, "registry");
  const inRewrites = await unreferencedCommit(git, "rewritten");
  const inLineage = await unreferencedCommit(git, "amended");
  const registry = await git(["hash-object", "-w", "--stdin"], JSON.stringify([{ checkpointCommit: inRegistry[2] }]));
  await linkedGit(["update-ref", "refs/worktree/workbench/active-arcs", registry]);
  const rewrites = await git(["hash-object", "-w", "--stdin"], JSON.stringify({ [inRewrites[2]]: await git(["rev-parse", "HEAD"]) }));
  await git(["update-ref", "refs/worktree/workbench/commit-rewrites", rewrites]);
  const checkpoint = await git(["commit-tree", await git(["rev-parse", "HEAD^{tree}"]), "-m", `checkpoint\n\namendedFrom: ${inLineage[2]}`]);
  await linkedGit(["update-ref", "refs/worktree/workbench/checkpoint", checkpoint]);

  await sweepThenExpire(root, gitDir);

  for (const id of [...inRegistry, ...inRewrites, ...inLineage]) assert.equal(await present(git, id), true);
});

test("expiry keeps commits only the arc state tree gitlinks, with their history and named lineage", async context => {
  const { root, linked, git, gitDir } = await project(context);
  const needed = await gitlinkedCheckpoint(git, linked);

  await sweepThenExpire(root, gitDir);

  for (const id of needed) assert.equal(await present(git, id), true);
});

test("Git's own gc keeps everything only arc state needs once maintenance has run", async context => {
  const { root, linked, git } = await project(context);
  const needed = await gitlinkedCheckpoint(git, linked);
  const stale = await git(["hash-object", "-w", "--stdin"], "stale snapshot\n");

  await maintainGitObjectsIfDue(root);
  await git(["gc", "--quiet", "--prune=now"]);

  for (const id of needed) assert.equal(await present(git, id), true);
  assert.equal(await present(git, stale), false, "Git's gc still collects garbage nothing names");
});

test("a commit arc state gitlinks that Git already lost is reported without stopping the rest being kept", async context => {
  const { root, linked, git } = await project(context);
  const linkedGit = gitAt(["-C", linked]);
  const needed = await gitlinkedCheckpoint(git, linked);
  const state = await linkedGit(["rev-parse", "refs/worktree/workbench/state"]);
  const lost = "1".repeat(40);
  const tree = await git(["mktree", "--missing"], `160000 commit ${needed[0]}\tcheckpoint\n160000 commit ${lost}\tlost\n`);
  await linkedGit(["update-ref", "refs/worktree/workbench/state", await git(["commit-tree", tree, "-p", state, "-m", "arc state"])]);
  const reported: ProcessLogEntry[] = [];
  enableGitObjectMaintenance(entry => reported.push(entry));

  await maintainGitObjectsIfDue(root);
  await git(["gc", "--quiet", "--prune=now"]);

  assert.ok(reported.some(entry => entry.status === "warning" && /1 commits/u.test(entry.detail ?? "")));
  assert.ok(!reported.some(entry => entry.status === "failed"));
  for (const id of needed) assert.equal(await present(git, id), true);
});

test("keep packs let go of objects arc state stops naming once they consolidate", async context => {
  const { root, linked, git, gitDir } = await project(context);
  const [checkpoint] = await gitlinkedCheckpoint(git, linked);
  const now = Date.now();
  await maintainGitObjectsIfDue(root, { now });
  await gitAt(["-C", linked])(["update-ref", "-d", "refs/worktree/workbench/state"]);
  await ageSweepPacks(gitDir, 2 * DAY_MS, "workbench-keep-");

  await maintainGitObjectsIfDue(root, { now: now + HOUR_MS });
  await git(["gc", "--quiet", "--prune=now"]);

  assert.equal(await present(git, checkpoint!), false);
});

test("a cutover's recovery archive keeps legacy storage recoverable for three days, then lets it go", async context => {
  const { root, linked, git } = await project(context);
  const linkedGit = gitAt(["-C", linked]);
  const legacy = await unreferencedCommit(git, "legacy checkpoint");
  const archive = await git(["commit-tree", await git(["mktree"], `160000 commit ${legacy[2]}\tcheckpoint\n`), "-m", "archive"]);
  await linkedGit(["update-ref", "refs/worktree/workbench/legacy-archive", archive]);
  const archived = async () => (await linkedGit(["for-each-ref", "refs/worktree/workbench/legacy-archive"])).trim() !== "";
  const now = Date.now();

  await maintainGitObjectsIfDue(root, { now: now + 2 * DAY_MS });
  assert.equal(await archived(), true);
  await maintainGitObjectsIfDue(root, { now: now + 4 * DAY_MS });
  assert.equal(await archived(), false);
});

test("expiry keeps old objects a recent object points at, as git prune does", async context => {
  const { root, git, gitDir } = await project(context);
  const oldBlob = await git(["hash-object", "-w", "--stdin"], "reused content\n");
  const now = Date.now();
  await maintainGitObjectsIfDue(root, { now });
  await ageSweepPacks(gitDir, 2 * DAY_MS);
  const recentTree = await git(["mktree"], `100644 blob ${oldBlob}\treused.txt\n`);

  await maintainGitObjectsIfDue(root, { now: now + HOUR_MS });

  assert.equal(await present(git, recentTree), true);
  assert.equal(await present(git, oldBlob), true);
});

test("a backlog drains in batches on a cooldown, and sweep packs expire only once it is drained", async context => {
  const { root, git, gitDir } = await project(context);
  const now = Date.now();
  const garbage = await git(["hash-object", "-w", "--stdin"], "old garbage\n");
  await maintainGitObjectsIfDue(root, { now });
  await ageSweepPacks(gitDir, 2 * DAY_MS);
  const backlog = await Promise.all(["a", "b", "c"].map(label => git(["hash-object", "-w", "--stdin"], `backlog ${label}\n`)));

  await maintainGitObjectsIfDue(root, { now: now + HOUR_MS, sweepBatch: 2 });
  assert.equal((await Promise.all(backlog.map(id => exists(looseObject(gitDir, id))))).filter(Boolean).length, 1);
  assert.equal(await present(git, garbage), true);

  // Well inside an hour: only a drain's cooldown makes the repository due this soon.
  await maintainGitObjectsIfDue(root, { now: now + HOUR_MS + 60_000, sweepBatch: 2 });
  for (const id of backlog) assert.equal(await exists(looseObject(gitDir, id)), false);
  assert.equal(await present(git, garbage), false);
});

test("maintenance runs at most once per interval per repository, across its worktrees", async context => {
  const { root, linked, git, gitDir } = await project(context);
  const now = Date.now();
  await maintainGitObjectsIfDue(root, { now });
  const loose = looseObject(gitDir, await git(["hash-object", "-w", "--stdin"], "later snapshot\n"));

  await maintainGitObjectsIfDue(linked, { now: now + HOUR_MS / 2 });
  assert.equal(await exists(loose), true);

  await maintainGitObjectsIfDue(linked, { now: now + HOUR_MS });
  assert.equal(await exists(loose), false);
});

test("unreadable loose objects are set aside instead of blocking every sweep", async context => {
  const { root, git, gitDir } = await project(context);
  const good = await git(["hash-object", "-w", "--stdin"], "readable\n");
  const broken = "0".repeat(39) + "1";
  await fs.mkdir(path.dirname(looseObject(gitDir, broken)), { recursive: true });
  await fs.writeFile(looseObject(gitDir, broken), Buffer.alloc(64));
  const reported: ProcessLogEntry[] = [];
  enableGitObjectMaintenance(entry => reported.push(entry));

  await maintainGitObjectsIfDue(root);

  assert.ok(reported.some(entry => entry.status === "warning"));
  assert.equal(await present(git, good), true);
  assert.equal(await exists(looseObject(gitDir, good)), false);
  assert.equal(await exists(looseObject(gitDir, broken)), false);
  assert.equal(await exists(path.join(gitDir, "workbench-corrupt-objects", broken)), true);
});

test("daemon maintenance waits out the quiet window after load", async context => {
  const { root } = await project(context);
  const loadedAt = Date.now();
  enableGitObjectMaintenance(() => {}, loadedAt);
  assert.equal(startGitObjectMaintenance(root, loadedAt + 9 * 60_000), null);
  const run = startGitObjectMaintenance(root, loadedAt + 11 * 60_000);
  assert.ok(run);
  await run;
});

test("machine maintenance uses the machine Git dir and its shorter grace", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-machine-maintenance-");
  context.after(async () => await temporary.dispose());
  const drive = path.join(temporary.path, "drive");
  await fs.mkdir(drive, { recursive: true });
  const gitDir = await ensureMachineGitWorktree(drive, path.join(temporary.path, "data", "machine-git"));
  const git = gitAt(["--git-dir", gitDir]);

  await fs.writeFile(path.join(drive, "kept.txt"), "kept\n", "utf8");
  const repository = new WorkbenchGitRepository(drive);
  const head = await repository.headOrNull();
  const tree = await repository.writeScopedWorktreeTree(["kept.txt"], head);
  const commit = await repository.createCommitFromTree(tree, head, "absorb\n");
  await repository.updateRefs([{ ref: await repository.symbolicHead() ?? "HEAD", newValue: commit, oldValue: head }]);
  const reachable = [commit, tree, await git(["rev-parse", `${commit}:kept.txt`])];
  const stale = await git(["hash-object", "-w", "--stdin"], "stale snapshot\n");
  const temporaryPack = path.join(gitDir, "objects", "pack", "tmp_pack_abandoned");
  await fs.mkdir(path.dirname(temporaryPack), { recursive: true });
  await fs.writeFile(temporaryPack, "partial pack");
  const past = new Date(Date.now() - 2 * HOUR_MS);
  await fs.utimes(temporaryPack, past, past);

  await sweepThenExpire(drive, gitDir, HOUR_MS);

  assert.equal(await present(git, stale), false);
  for (const id of reachable) assert.equal(await present(git, id), true);
  assert.equal(await exists(temporaryPack), false);
  assert.equal(await exists(path.join(drive, ".git")), false);
});
