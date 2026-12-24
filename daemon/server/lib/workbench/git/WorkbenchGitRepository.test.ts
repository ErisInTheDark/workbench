/*
 * No production exports. Tests cover atomic index/ref publication, object/ref-format compatibility, object framing, combined file changes, direct worktree dirt, large path/ref selections, machine worktrees never walking untracked machine files while still seeing files inside nested repositories, change listing reusing the real index's stat cache, snapshots, scoped ones too (file scopes staged as the listing would), reusing the previous snapshot's stat cache while matching fresh snapshots, and checkout bytes following the tree's own attributes.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { GIT_ARC_THREAD_REFS } from "workbench-shared/workbench/git/git-arc-storage";
import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import GitArcHistoryRewriter from "./GitArcHistoryRewriter";
import GitIndexLock from "./GitIndexLock";
import GitObjectReadSession from "./GitObjectReadSession";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository, { GIT_STATE_GENERATION_REF } from "./WorkbenchGitRepository";
import parseGitFileChangeOutput from "./git-file-change-output";
import { ensureMachineGitWorktree, replaceMachineKnownPaths } from "./machine-git-worktrees";
import WorktreeSnapshotIndex from "./worktree-snapshot-index";
import { THREAD_GIT_BASE_FIXTURE, UNBORN_FIXTURE } from "./WorkbenchGitTestFixtures";

const execFileAsync = promisify(execFile);
const fixtureCache = new GitTestFixtureCache();
const repositoryFormats = [
  { object: "sha1", refs: "files" },
  { object: "sha1", refs: "reftable" },
  { object: "sha256", refs: "files" },
  { object: "sha256", refs: "reftable" },
] as const;

async function git(cwd: string, args: string[]) {
  return (await execFileAsync("git", args, { cwd, encoding: "utf8", windowsHide: true })).stdout;
}

type RepositoryFormat = typeof repositoryFormats[number];

/** One commit of `tracked.txt` in a repository of the format, at `root` in the bundle; null when Git lacks the ref format. */
function formatFixture(object: RepositoryFormat["object"], refs: RepositoryFormat["refs"]): GitTestFixtureSpec<{ root: string | null }> {
  return {
    commits: [],
    name: `repository-format-${object}-${refs}`,
    prepare: async ({ bundleRoot, runGit }) => {
      const root = path.join(bundleRoot, "formatted");
      try {
        await runGit(["init", "-q", "-b", "main", `--object-format=${object}`, `--ref-format=${refs}`, root], { cwd: bundleRoot });
      } catch (error) {
        if (refs === "reftable" && error instanceof Error && /ref-format|reftable/iu.test(error.message)) return { root: null };
        throw error;
      }
      await runGit(["config", "user.name", "Workbench Fixture"], { cwd: root });
      await runGit(["config", "user.email", "fixture@workbench.invalid"], { cwd: root });
      await fs.writeFile(path.join(root, "tracked.txt"), "base\n", "utf8");
      await runGit(["add", "tracked.txt"], { cwd: root });
      await runGit(["commit", "--quiet", "-m", "base"], { cwd: root });
      return { root: "formatted" };
    },
  };
}

async function initialiseRepository(context: TestContext, objectFormat: RepositoryFormat["object"], refFormat: RepositoryFormat["refs"]) {
  const fixture = await fixtureCache.copyFresh(formatFixture(objectFormat, refFormat));
  context.after(fixture.dispose);
  if (!fixture.state.root) {
    context.skip("installed Git does not support the reftable ref backend");
    return null;
  }
  return path.join(fixture.bundleRoot, fixture.state.root);
}

test("listing worktree changes hashes only files whose stat differs from the real index, and still sees every change", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  const hashed = path.join(path.dirname(root), "hashed.log");
  await git(root, ["config", "filter.spy.clean", `echo %f >> "${hashed.replaceAll("\\", "/")}"; cat`]);
  const write = async (name: string, content: string) => await fs.writeFile(path.join(root, name), content, "utf8");
  await write(".gitattributes", "*.spy filter=spy\n");
  for (const name of ["clean.spy", "edited.spy", "staged.spy", "older.spy"]) await write(name, "base\n");
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "--quiet", "-m", "older"]);
  const older = (await git(root, ["rev-parse", "HEAD"])).trim();
  await write("older.spy", "next\n");
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "--quiet", "-m", "head"]);
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();

  await write("staged.spy", "edit\n");
  // Files older than the index write are not racily clean, so the stat cache is trusted deterministically.
  const past = new Date(Date.now() - 3_600_000);
  for (const name of ["clean.spy", "edited.spy", "staged.spy", "older.spy"]) await fs.utimes(path.join(root, name), past, past);
  await git(root, ["add", "-A"]);
  await git(root, ["update-index", "--really-refresh"]);
  await write("edited.spy", "edit\n");
  await fs.rm(hashed, { force: true });

  const repository = await WorkbenchGitRepository.open(root);
  assert.deepEqual(await repository.listWorktreeChangedPaths(head), ["edited.spy", "staged.spy"]);
  const log = await fs.readFile(hashed, "utf8").catch(() => "");
  assert.deepEqual([...new Set(log.split(/\r?\n/u).filter(Boolean))].sort(), ["edited.spy", "staged.spy"]);
  assert.deepEqual(await repository.listWorktreeChangedPaths(older), ["edited.spy", "older.spy", "staged.spy"]);
});

test("listing worktree changes ignores line endings autocrlf normalises away, yet keeps ones that change the blob", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  await git(root, ["config", "core.autocrlf", "true"]);
  await fs.writeFile(path.join(root, "normalised.ts"), "one\ntwo\n");
  await fs.writeFile(path.join(root, "edited.ts"), "before\n");
  await fs.writeFile(path.join(root, "crlf-blob.ts"), "one\r\ntwo\r\n");
  await git(root, ["add", "normalised.ts", "edited.ts"]);
  await git(root, ["-c", "core.autocrlf=false", "add", "crlf-blob.ts"]);
  await git(root, ["commit", "--quiet", "-m", "line endings"]);
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  // The index keeps the LF size, so Git calls this modified without re-hashing it.
  await fs.writeFile(path.join(root, "normalised.ts"), "one\r\ntwo\r\n");
  await fs.writeFile(path.join(root, "edited.ts"), "after\n");
  await fs.writeFile(path.join(root, "crlf-blob.ts"), "one\ntwo\n");
  assert.match(await git(root, ["status", "--porcelain"]), / M normalised\.ts/u, "fixture leaves stale index stat");

  const repository = await WorkbenchGitRepository.open(root);
  assert.deepEqual(await repository.listWorktreeChangedPaths(head), ["crlf-blob.ts", "edited.ts"]);
  assert.deepEqual(await repository.listWorktreeChangedPaths(head, ["normalised.ts"]), []);
});

test("worktree snapshots skip re-hashing unchanged untracked files, yet always equal a snapshot taken without the cache", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  const hashed = path.join(path.dirname(root), "hashed.log");
  await git(root, ["config", "filter.spy.clean", `echo %f >> "${hashed.replaceAll("\\", "/")}"; cat`]);
  const write = async (name: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content, "utf8");
  };
  await write(".gitattributes", "*.spy filter=spy\n");
  await write(".gitignore", "*.ignored\n");
  await write("kept.ignored", "tracked although ignored\n");
  await git(root, ["add", "-A"]);
  await git(root, ["add", "-f", "kept.ignored"]);
  await git(root, ["commit", "--quiet", "-m", "ignore rules"]);
  await write("loose.spy", "untracked\n");
  // Files older than the index write are not racily clean, so the stat cache is trusted deterministically.
  const past = new Date(Date.now() - 3_600_000);
  await fs.utimes(path.join(root, "loose.spy"), past, past);
  const repository = await WorkbenchGitRepository.open(root);
  const cache = new WorktreeSnapshotIndex(path.join(root, ".git", "index"));
  const snapshotPaths = async () => {
    const cached = (await repository.writeWorktreeSnapshot()).tree;
    await cache.forget();
    assert.equal(cached, (await repository.writeWorktreeSnapshot()).tree, "the cached snapshot differs from a fresh one");
    return await repository.listTreePaths(cached);
  };

  await repository.writeWorktreeSnapshot();
  await fs.rm(hashed, { force: true });
  await repository.writeWorktreeSnapshot();
  assert.equal(await fs.readFile(hashed, "utf8").catch(() => ""), "", "an unchanged untracked file was hashed again");
  assert.ok((await snapshotPaths()).includes("loose.spy"));

  await write(".gitignore", "*.ignored\nloose.spy\n");
  assert.ok(!(await snapshotPaths()).includes("loose.spy"), "a newly ignored file stayed in the snapshot");

  await fs.rm(path.join(root, "kept.ignored"));
  assert.ok(!(await snapshotPaths()).includes("kept.ignored"));
  await write("kept.ignored", "back again\n");
  assert.ok((await snapshotPaths()).includes("kept.ignored"), "a tracked ignored file did not return to the snapshot");

  await fs.rm(path.join(root, "kept.ignored"));
  await write("kept.ignored/inner.txt", "ignored with its folder\n");
  assert.ok(!(await snapshotPaths()).some(file => file.startsWith("kept.ignored")), "a folder replacing a tracked file staged its ignored files");

  await write("fresh.spy", "new\n");
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "--quiet", "-m", "move head"]);
  await write("after.txt", "after the head moved\n");
  assert.ok((await snapshotPaths()).includes("after.txt"));
});

test("scoped snapshots skip re-hashing unchanged dirty files, yet always equal a scoped snapshot taken without the cache", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  const hashed = path.join(path.dirname(root), "hashed.log");
  await git(root, ["config", "filter.spy.clean", `echo %f >> "${hashed.replaceAll("\\", "/")}"; cat`]);
  const write = async (name: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content, "utf8");
  };
  await write(".gitattributes", "*.spy filter=spy\n");
  await write(".gitignore", "*.ignored\n");
  for (const name of ["in/edited.spy", "in/deleted.spy", "out/edited.spy"]) await write(name, "base\n");
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "--quiet", "-m", "older"]);
  const older = (await git(root, ["rev-parse", "HEAD"])).trim();
  await write("in/edited.spy", "next\n");
  await git(root, ["commit", "--quiet", "-am", "head"]);
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();

  await write("in/edited.spy", "dirty\n");
  await write("in/new.spy", "new\n");
  await fs.rm(path.join(root, "in/deleted.spy"));
  await write("out/edited.spy", "outside dirt\n");
  await write("out/new.spy", "outside new\n");
  // Files older than the cache write are not racily clean, so the stat cache is trusted deterministically.
  const past = new Date(Date.now() - 3_600_000);
  for (const name of ["in/edited.spy", "in/new.spy", "out/edited.spy", "out/new.spy"]) await fs.utimes(path.join(root, name), past, past);
  const repository = await WorkbenchGitRepository.open(root);
  const cache = new WorktreeSnapshotIndex(path.join(root, ".git", "index"));
  const scope = ["in"];
  const scopedPaths = async (base: string) => {
    const cached = await repository.writeScopedWorktreeTree(scope, base);
    await cache.forget();
    assert.equal(cached, await repository.writeScopedWorktreeTree(scope, base), "the cached scoped snapshot differs from a fresh one");
    await repository.writeWorktreeSnapshot();
    return await repository.listTreePaths(cached);
  };

  await repository.writeWorktreeSnapshot();
  await fs.rm(hashed, { force: true });
  await repository.writeScopedWorktreeTree(scope, head);
  assert.equal(await fs.readFile(hashed, "utf8").catch(() => ""), "", "an unchanged dirty file was hashed again");

  const paths = await scopedPaths(head);
  assert.ok(paths.includes("in/new.spy") && !paths.includes("in/deleted.spy"));
  assert.ok(!paths.includes("out/new.spy"), "dirt outside the scope leaked into the snapshot");
  await scopedPaths(older);

  await write(".gitignore", "*.ignored\nin/new.spy\n");
  assert.ok(!(await scopedPaths(head)).includes("in/new.spy"), "a newly ignored file stayed in the scoped snapshot");
});

test("file scopes stage their content, drop the folder a file replaced and leave untracked ignored files out", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  const write = async (name: string, content: string) => {
    await fs.mkdir(path.dirname(path.join(root, name)), { recursive: true });
    await fs.writeFile(path.join(root, name), content, "utf8");
  };
  await write(".gitignore", "*.ignored\n");
  await write("folder/inner.txt", "inside\n");
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "--quiet", "-m", "base"]);
  const head = (await git(root, ["rev-parse", "HEAD"])).trim();
  await write("tracked.txt", "edited\n");
  await fs.rm(path.join(root, "folder"), { recursive: true });
  await write("folder", "a file now\n");
  await write("loose.ignored", "ignored\n");
  await write("new.txt", "new\n");
  const repository = await WorkbenchGitRepository.open(root);
  const scopes = ["folder", "loose.ignored", "new.txt", "tracked.txt"];
  const assertScoped = async (label: string) => {
    const tree = await repository.writeScopedWorktreeTree(scopes, head);
    assert.deepEqual(await repository.listTreePaths(tree), [".gitignore", "folder", "new.txt", "tracked.txt"], label);
    assert.equal(await repository.run(["show", `${tree}:tracked.txt`]), "edited\n", label);
  };

  await assertScoped("fresh scoped snapshot");
  await repository.writeWorktreeSnapshot();
  await assertScoped("scoped snapshot from the stat cache");
});

test("checkout bytes match a real checkout of the tree, whose own attributes outrank the worktree's", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  await git(root, ["config", "core.autocrlf", "true"]);
  await git(root, ["config", "filter.up.smudge", "tr a-z A-Z"]);
  await git(root, ["config", "filter.up.clean", "tr A-Z a-z"]);
  const attributes = "*.bin binary\n*.lf text eol=lf\n*.crlf text eol=crlf\n*.up filter=up\n*.id ident\n*.dirty text eol=lf\n";
  const files = new Map<string, string | Buffer>([
    [".gitattributes", attributes],
    ["sub/.gitattributes", "*.nested text eol=crlf\n"],
    ["plain.txt", "one\ntwo\n"],
    ["a.lf", "one\ntwo\n"],
    ["a.crlf", "one\ntwo\n"],
    ["a.up", "shout\n"],
    ["a.id", "$Id$\n"],
    ["a.dirty", "one\ntwo\n"],
    ["sub/a.nested", "one\ntwo\n"],
    ["with space.txt", "space\n"],
    ["empty.txt", ""],
    ["a.bin", Buffer.from([0, 10, 13, 10, 255, 0])],
  ]);
  await fs.mkdir(path.join(root, "sub"));
  for (const [name, content] of files) await fs.writeFile(path.join(root, name), content);
  await git(root, ["add", "-A"]);
  await git(root, ["commit", "--quiet", "-m", "attributes"]);
  const tree = (await git(root, ["rev-parse", "HEAD^{tree}"])).trim();
  await fs.writeFile(path.join(root, ".gitattributes"), attributes.replace("*.dirty text eol=lf", "*.dirty text eol=crlf"));

  const repository = await WorkbenchGitRepository.open(root);
  const paths = [...files.keys()];
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-git-checkout-bytes-");
  context.after(async () => await temporary.dispose());
  await repository.checkoutInto(tree, temporary.path, paths);
  const bytes = await repository.readCheckoutBytes(tree, paths);
  for (const name of paths) {
    assert.deepEqual(bytes.get(name), await fs.readFile(path.join(temporary.path, name)), `${name} differs from a checkout`);
  }
  assert.equal(bytes.get("a.dirty")!.toString(), "one\ntwo\n", "another thread's uncommitted attributes change nothing");
});

test("restoring a committed file with mixed line endings under autocrlf leaves it clean", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  const mixed = Buffer.from("one\r\ntwo\r\nthree\n");
  await fs.writeFile(path.join(root, "mixed.ts"), mixed);
  // Committed byte for byte, as a checkout without autocrlf once did; machine-wide autocrlf would normalise it.
  await git(root, ["-c", "core.autocrlf=false", "add", "mixed.ts"]);
  await git(root, ["commit", "--quiet", "-m", "mixed"]);
  await git(root, ["config", "core.autocrlf", "true"]);
  // An editor that normalises every line ending, as the reported churn did.
  await fs.writeFile(path.join(root, "mixed.ts"), "one\r\ntwo\r\nthree\r\n");
  const repository = await WorkbenchGitRepository.open(root);
  const head = await repository.currentHead();
  const changed = async () => await repository.listChangedPaths(head, await repository.writeScopedWorktreeTree(["mixed.ts"], head), ["mixed.ts"]);
  assert.deepEqual(await changed(), ["mixed.ts"], "a rewritten line ending is a real byte change, as git status says");
  await repository.restorePaths(head, ["mixed.ts"]);
  assert.deepEqual(await fs.readFile(path.join(root, "mixed.ts")), mixed, "restore writes the committed bytes back");
  assert.deepEqual(await changed(), []);
});

test("checkout bytes keep symlink targets unfiltered and omit what holds no file bytes", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  await git(root, ["config", "core.autocrlf", "true"]);
  const repository = await WorkbenchGitRepository.open(root);
  const target = "target\nwith-newline";
  const blob = await repository.writeBlob(target);
  await repository.runWithInput(
    ["update-index", "-z", "--index-info"],
    [`120000 ${blob}\tlink`, `160000 ${"1".repeat(40)}\tsubmodule`, ""].join("\0"),
  );
  const tree = (await git(root, ["write-tree"])).trim();
  const bytes = await repository.readCheckoutBytes(tree, ["link", "submodule", "absent.txt"]);
  assert.equal(bytes.get("link")?.toString(), target);
  assert.deepEqual([...bytes.keys()], ["link"]);
});

for (const format of repositoryFormats) {
  test(`Git arc ref publication supports ${format.object} objects with ${format.refs} refs`, async context => {
    const root = await initialiseRepository(context, format.object, format.refs);
    if (!root) return;

    const controller = new WorkbenchGitCheckpointController();
    const threadId = `${format.object}-${format.refs}`;
    await controller.createAndStartPlan({
      cwd: root,
      intentName: "format compatibility",
      paths: ["tracked.txt"],
      threadId,
    });
    await fs.writeFile(path.join(root, "tracked.txt"), "proposed\n", "utf8");
    await controller.createProposal({
      cwd: root,
      description: "",
      paths: ["tracked.txt"],
      threadId,
      title: "change tracked",
    });

    const repository = await WorkbenchGitRepository.open(root);
    const previous = await repository.currentHead();
    const replacement = await repository.createCommitFromTree(
      await repository.resolveTree(previous),
      [],
      "replacement root",
    );
    const rewrite = await new GitArcHistoryRewriter(repository).prepare(new Map([[previous, replacement]]));
    await repository.updateRefs(rewrite.updates, rewrite.deletes);

    const expectedLength = format.object === "sha1" ? 40 : 64;
    const threadRefs = await repository.listRefsWithValues(GIT_ARC_THREAD_REFS);
    assert.ok(threadRefs.some(({ ref }) => ref.includes("/checkpoints/")));
    assert.ok(threadRefs.some(({ ref }) => ref.includes("/checkpoint-proposals/")));
    assert.equal(await new GitArcHistoryRewriter(repository).resolveAlias(previous!), replacement);
    const refs = [...threadRefs, ...await repository.listRefsWithValues("refs/worktree")];
    assert.ok(refs.every(({ value }) => value.length === expectedLength));
    await git(root, ["fsck", "--strict"]);
  });
}

test("first-parent ranges and commit messages read history exactly", async context => {
  const root = await initialiseRepository(context, "sha1", "files");
  assert.ok(root);
  const commit = async (message: string) => {
    await git(root, ["commit", "--quiet", "--allow-empty", "--cleanup=verbatim", "-m", message]);
    return (await git(root, ["rev-parse", "HEAD"])).trim();
  };
  const base = (await git(root, ["rev-parse", "HEAD"])).trim();
  await git(root, ["checkout", "--quiet", "-b", "side"]);
  const side = await commit("side");
  await git(root, ["checkout", "--quiet", "main"]);
  const first = await commit("first");
  await git(root, ["merge", "--quiet", "--no-ff", "side", "-m", "merge"]);
  const merge = (await git(root, ["rev-parse", "HEAD"])).trim();
  const head = await commit("subject\n\nbody without trailing newline");
  const repository = new WorkbenchGitRepository(root);

  await GitObjectReadSession.run(async () => {
    assert.equal(await repository.currentHead(), head);
    assert.deepEqual(await repository.firstParentRange(first, head), [first, merge, head]);
    assert.deepEqual(await repository.firstParentRange(base, head), [base, first, merge, head]);
    assert.deepEqual(await repository.firstParentRange(head, head), [head]);
    await assert.rejects(repository.firstParentRange(side, head), /first-parent chain/u);
    assert.equal(await repository.readCommitMessage(head), await git(root, ["show", "-s", "--format=%B", head]));
  });
});

test("object-only three-way merges return text markers without disturbing Git operation state", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const file = path.join(fixture.root, "conflict.txt");
  await fs.writeFile(file, "base\n");
  await repository.run(["add", "conflict.txt"]);
  await repository.run(["commit", "--quiet", "-m", "add conflict base"]);
  const base = await repository.currentHead();
  await fs.writeFile(file, "stashed\n");
  const stashed = await repository.writeScopedWorktreeTree(["conflict.txt"], base);
  await repository.restorePaths(base, ["conflict.txt"]);
  await fs.writeFile(file, "current\n");
  await repository.run(["add", "conflict.txt"]);
  await repository.run(["commit", "--quiet", "-m", "change conflict target"]);
  const current = await repository.currentHead();
  const index = await repository.writeIndexTree();

  const result = await repository.mergeWorktreeTrees(base, current, stashed);
  assert.deepEqual(result.conflictedPaths, ["conflict.txt"]);
  assert.deepEqual(result.unsupportedConflictTypes, []);
  await repository.restorePaths(result.tree, ["conflict.txt"]);
  assert.match(await fs.readFile(file, "utf8"), /<<<<<<<[\s\S]*=======[\s\S]*>>>>>>>/u);
  assert.equal(await repository.writeIndexTree(), index);
  assert.equal(await repository.run(["ls-files", "--unmerged"]), "");
  await assert.rejects(repository.run(["rev-parse", "--verify", "MERGE_HEAD"]));
});

test("object-only three-way merges identify binary conflicts as unsupported", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const file = path.join(fixture.root, "conflict.bin");
  await fs.writeFile(file, Buffer.from([0, 1, 2]));
  await repository.run(["add", "conflict.bin"]);
  await repository.run(["commit", "--quiet", "-m", "add binary conflict base"]);
  const base = await repository.currentHead();
  await fs.writeFile(file, Buffer.from([0, 1, 3]));
  const stashed = await repository.writeScopedWorktreeTree(["conflict.bin"], base);
  await repository.restorePaths(base, ["conflict.bin"]);
  await fs.writeFile(file, Buffer.from([0, 1, 4]));
  await repository.run(["add", "conflict.bin"]);
  await repository.run(["commit", "--quiet", "-m", "change binary conflict target"]);

  const result = await repository.mergeWorktreeTrees(base, await repository.currentHead(), stashed);
  assert.deepEqual(result.conflictedPaths, ["conflict.bin"]);
  assert.deepEqual(result.unsupportedConflictTypes, ["CONFLICT (binary)"]);
});

test("unborn snapshots preserve staged and untracked files without creating branch history", async (context) => {
  const fixture = await fixtureCache.copy(UNBORN_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  await fs.writeFile(path.join(fixture.root, "staged.txt"), "staged\n");
  await repository.run(["add", "staged.txt"]);
  await fs.writeFile(path.join(fixture.root, "staged.txt"), "working\n");
  await fs.writeFile(path.join(fixture.root, "untracked.txt"), "untracked\n");
  const index = await repository.writeIndexTree();
  const snapshot = await repository.writeWorktreeSnapshot();
  assert.equal(snapshot.head, null);
  assert.deepEqual(await repository.listTreePaths(snapshot.tree), ["staged.txt", "untracked.txt"]);
  assert.equal(await repository.run(["show", `${snapshot.tree}:staged.txt`]), "working\n");
  assert.equal(await repository.writeIndexTree(), index);
  assert.equal(await repository.readRef("HEAD"), null);
  const initial = await repository.createCommitFromTree(snapshot.tree, [], "external first\n");
  const branch = await repository.symbolicHead();
  assert.ok(branch);
  await repository.updateRef(branch, initial);
  const competing = await repository.createCommitFromTree(snapshot.tree, [], "competing first\n");
  await assert.rejects(repository.publishRefsAfterIndexNormalization({
    indexCommit: competing,
    paths: ["staged.txt"],
    updates: [{ ref: branch, newValue: competing, oldValue: null }],
  }), /reference|exists/u);
  assert.equal(await repository.currentHead(), initial);
  assert.equal(await repository.writeIndexTree(), index);
  await GitObjectReadSession.run(async () => {
    const ref = "refs/worktree/object-reader-freshness";
    assert.equal(await repository.readBlobAtRef(ref), null);
    const first = await repository.writeBlob("first\n");
    await repository.updateRef(ref, first);
    assert.deepEqual(await repository.readBlobAtRef(ref), { blob: first, contents: "first\n" });
    await repository.run(["pack-refs", "--all"]);
    const second = await repository.writeBlob("second\n");
    await repository.updateRef(ref, second);
    await GitObjectReadSession.run(async () => {
      assert.deepEqual(await repository.readBlobAtRef(ref), { blob: second, contents: "second\n" });
      assert.equal(await repository.resolveCommit(initial.slice(0, 12)), initial);
      assert.equal(await repository.resolveTree(initial), snapshot.tree);
    });
    await repository.deleteRef(ref, second);
    assert.equal(await repository.readBlobAtRef(ref), null);
    await repository.updateRef(ref, first);
    assert.deepEqual(await repository.readBlobAtRef(ref), { blob: first, contents: "first\n" });
  });
  assert.equal(await repository.currentHead(), initial);
  const failure = new Error("operation failed");
  await assert.rejects(GitObjectReadSession.run(async () => {
    assert.equal(await repository.resolveCommit(initial), initial);
    throw failure;
  }), (error) => error === failure);
  await GitObjectReadSession.run(async () => assert.equal(await repository.resolveTree(initial), snapshot.tree));
});

test("large ref pattern sets preserve filtering, overlap deduplication, and object types", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const commit = await repository.currentHead();
  const blob = await repository.writeBlob("ref pattern fixture\n");
  const prefix = "refs/worktree/ref-pattern-test";
  const selectedCommit = `${prefix}/selected/commit`;
  const selectedBlob = `${prefix}/selected/blob`;
  const unrelated = `${prefix}/unrelated`;
  await repository.updateRefs([
    { ref: selectedCommit, newValue: commit },
    { ref: selectedBlob, newValue: blob },
    { ref: unrelated, newValue: commit },
  ]);
  const patterns = Array.from({ length: 2_000 }, (_, index) => `${prefix}/missing-${index}`);
  patterns.push(`${prefix}/selected`, selectedCommit, `${prefix}/selected`);
  const selected = await repository.listRefsWithValues(...patterns);
  assert.deepEqual(selected, [
    { objectType: "blob", ref: selectedBlob, value: blob },
    { objectType: "commit", ref: selectedCommit, value: commit },
  ]);
  const all = await repository.listRefsWithValues();
  assert.deepEqual(all.filter(({ ref }) => ref.startsWith(`${prefix}/`)), [
    ...selected,
    { objectType: "commit", ref: unrelated, value: commit },
  ]);
});

test("repository containment preserves Windows aliases but rejects differently cased Linux siblings", () => {
  const root = path.resolve("case-parent", "Repo");
  const sibling = path.resolve("case-parent", "repo", "file.md");
  const windows = new WorkbenchGitRepository(root, "win32");
  const linux = new WorkbenchGitRepository(root, "linux");
  assert.equal(windows.resolvePath(sibling), sibling);
  assert.throws(() => linux.resolvePath(sibling), /inside the repository/u);
  assert.throws(() => linux.normalizePaths([sibling]), /inside the Git repository/u);
  for (const repository of [windows, linux]) {
    assert.equal(repository.resolvePath("file.md"), path.join(root, "file.md"));
    assert.throws(() => repository.resolvePath("../Repository/file.md"), /inside the repository/u);
    assert.throws(() => repository.resolvePath("../other/file.md"), /inside the repository/u);
  }
});

test("batch object decoding isolates missing and wrong-type objects", async (context) => {
  const repository = new WorkbenchGitRepository(process.cwd());
  const contents = Buffer.from("nul\0 and multibyte \u03bb\n");
  const blobId = "a".repeat(40);
  const commitId = "b".repeat(40);
  const rawCommit = Buffer.from(`tree ${"c".repeat(40)}\nauthor Test <test@example.invalid> 0 +0000\ncommitter Test <test@example.invalid> 0 +0000\n\nmessage\n`);
  context.mock.method(GitObjectReadSession, "read", async () => [
    { objectId: blobId, type: "blob", size: contents.length, contents },
    null,
    { objectId: commitId, type: "commit", size: rawCommit.length, contents: rawCommit },
    { objectId: blobId, type: "blob", size: 5, contents: Buffer.from("last\n") },
  ]);
  const expressions = ["refs/test/blob", "refs/test/missing", "refs/test/commit", "refs/test/last"];
  const blobs = await repository.readBlobs(expressions);
  assert.deepEqual(blobs.blobs.get(expressions[0]!), { blob: blobId, contents: contents.toString("utf8") });
  assert.equal(blobs.blobs.get(expressions[1]!), null);
  assert.equal(blobs.errors.has(expressions[2]!), true);
  assert.deepEqual(blobs.blobs.get(expressions[3]!), { blob: blobId, contents: "last\n" });
  const commits = await repository.readCommits(expressions);
  assert.equal(commits.commits.get(expressions[2]!)?.message, "message\n");
  for (const expression of [expressions[0]!, expressions[1]!, expressions[3]!]) {
    assert.equal(commits.errors.has(expression), true);
  }
});

test("combined diffs keep unusual paths and patch bytes without treating content as headers", () => {
  const filePath = "odd\tname\nwith spaces.txt";
  const patch = "diff --git \"a/odd\" \"b/odd\"\n--- a/odd\n+++ b/odd\n@@ -1 +1 @@\n-old\r\n+diff --git is content\r\n";
  const output = `:100644 100644 aaaaaaa bbbbbbb M\0${filePath}\0`
    + `1\t1\t${filePath}\0\0${patch}`;
  assert.deepEqual(parseGitFileChangeOutput(output), {
    kind: "changes",
    changes: [{ additions: 1, deletions: 1, diff: patch, kind: { type: "update", move_path: null }, path: filePath }],
  });
  assert.throws(() => parseGitFileChangeOutput(output.replace(`1\t1\t${filePath}`, "1\t1\twrong.txt")), /counts.*paths/u);
  assert.throws(() => parseGitFileChangeOutput(output.replace("\0\0diff", "\0bad\0diff")), /separator/u);
  assert.throws(() => parseGitFileChangeOutput(output.slice(0, output.indexOf("diff --git"))), /patches/u);
});

test("combined diffs preserve per-file colour output and isolate nested submodule headers", () => {
  const first = "diff --git a/one b/one\u001b[m\n\u001b[32m+one\u001b[m\n";
  const second = "diff --git a/two b/two\u001b[m\n\u001b[32m+two\u001b[m\n";
  const metadata = ":100644 100644 aaaaaaa bbbbbbb M\0one\0:100644 100644 aaaaaaa bbbbbbb M\0two\0"
    + "1\t0\tone\x001\t0\ttwo\0\0";
  const parsed = parseGitFileChangeOutput(`${metadata}\u001b[1m${first}\u001b[1m${second}`);
  assert.equal(parsed.kind, "changes");
  if (parsed.kind === "changes") assert.deepEqual(parsed.changes.map(({ diff }) => diff), [first, second]);
  assert.deepEqual(parseGitFileChangeOutput(
    ":160000 160000 aaaaaaa bbbbbbb M\0module\x001\t1\tmodule\0\0"
    + "Submodule module\ndiff --git a/one b/one\n+one\ndiff --git a/two b/two\n+two\n",
  ), { kind: "gitlinks", paths: ["module"] });
});

test("scoped diff batching excludes unrelated patches before collecting output", async (context) => {
  const repository = new WorkbenchGitRepository(process.cwd());
  context.mock.method(repository, "listChangedPaths", async () => ["selected[1]"]);
  const patch = "diff --git a/selected[1] b/selected[1]\n+selected\n";
  context.mock.method(repository, "run", async (args: string[]) => {
    if (!args.includes(":(top,literal)selected[1]")) throw new Error("Unrelated patches exceeded output capacity.");
    return ":100644 100644 aaaaaaa bbbbbbb M\0selected[1]\0"
      + `1\t0\tselected[1]\0\0${patch}`;
  });
  const changes = await repository.buildFileChanges("a".repeat(40), "b".repeat(40), ["selected[1]"]);
  assert.deepEqual(changes.map(({ path: filePath, diff }) => [filePath, diff]), [["selected[1]", patch]]);
});

const patchOf = (filePath: string) => `diff --git a/${filePath} b/${filePath}\n+${filePath}\n`;
const stdoutOverflow = () => Object.assign(new RangeError("stdout maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" });

test("diff batches split only when output overflows and preserve per-file failures", async (context) => {
  const repository = new WorkbenchGitRepository(process.cwd());
  context.mock.method(repository, "listChangedPaths", async () => ["first", "second"]);
  const batches: string[][] = [];
  let singleFailure: Error | undefined;
  context.mock.method(repository, "run", async (args: string[]) => {
    const selected = args.slice(args.indexOf("--") + 1).map(value => value.replace(":(top,literal)", ""));
    if (!args.includes("-z")) {
      if (singleFailure) throw singleFailure;
      return `:100644 100644 aaaaaaa bbbbbbb M\tsecond\n1\t0\tsecond\n${patchOf("second")}`;
    }
    batches.push(selected);
    if (selected.length > 1 || selected[0] === "second") throw stdoutOverflow();
    return `:100644 100644 aaaaaaa bbbbbbb M\0first\0` + `1\t0\tfirst\0\0${patchOf("first")}`;
  });
  const changes = await repository.buildFileChanges("a".repeat(40), "b".repeat(40), ["first", "second"]);
  assert.deepEqual(changes.map(({ diff, path: filePath }) => [filePath, diff]), [["first", patchOf("first")], ["second", patchOf("second")]]);
  assert.deepEqual(batches, [["first", "second"], ["first"], ["second"]]);
  singleFailure = new Error("single-file failure");
  await assert.rejects(repository.buildFileChanges("a".repeat(40), "b".repeat(40), ["first", "second"]), (error) => error === singleFailure);

  for (const failure of [
    new Error("repository inaccessible"),
    Object.assign(new RangeError("stderr maxBuffer length exceeded"), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" }),
  ]) {
    const failing = new WorkbenchGitRepository(process.cwd());
    context.mock.method(failing, "listChangedPaths", async () => ["selected"]);
    const calls = context.mock.method(failing, "run", async () => { throw failure; });
    await assert.rejects(failing.buildFileChanges("a".repeat(40), "b".repeat(40), ["selected"]), (error) => error === failure);
    assert.equal(calls.mock.callCount(), 1);
  }
});

test("file-change construction passes cancellation through listing, batch and single-file Git reads", async (context) => {
  const signal = new AbortController().signal;
  const repository = new WorkbenchGitRepository(process.cwd());
  const signals: Array<AbortSignal | undefined> = [];
  context.mock.method(repository, "listChangedPaths", async (...[, , , receivedSignal]: Parameters<typeof repository.listChangedPaths>) => {
    signals.push(receivedSignal);
    return ["selected"];
  });
  context.mock.method(repository, "run", async (...[args, , receivedSignal]: Parameters<typeof repository.run>) => {
    signals.push(receivedSignal);
    if (args.includes("-z")) throw stdoutOverflow();
    return `:100644 100644 aaaaaaa bbbbbbb M\tselected\n1\t0\tselected\n${patchOf("selected")}`;
  });
  await repository.buildFileChanges("a".repeat(40), "b".repeat(40), ["selected"], signal);
  assert.deepEqual(signals, [signal, signal, signal]);
});

test("ignored worktree listing sees inside ignored folders, stops past its limit and honours cancellation", async (context) => {
  const root = await initialiseRepository(context, "sha1", "files");
  if (!root) return;
  const write = async (relative: string, content = "x\n") => {
    await fs.mkdir(path.dirname(path.join(root, relative)), { recursive: true });
    await fs.writeFile(path.join(root, relative), content, "utf8");
  };
  await write(".gitignore", "deps/\n*.log\n");
  for (const file of ["deps/a/1.js", "deps/a/2.js", "deps/b/3.js", "deps/forced.txt", "notes/keep.md", "notes/debug.log"]) await write(file);
  await git(root, ["add", "-f", "deps/forced.txt"]);
  const repository = new WorkbenchGitRepository(root);

  assert.deepEqual(await repository.listIgnoredWorktreePaths(["."]), ["deps/a/1.js", "deps/a/2.js", "deps/b/3.js", "notes/debug.log"]);
  assert.deepEqual(await repository.listIgnoredWorktreePaths(["deps/a", "notes"]), ["deps/a/1.js", "deps/a/2.js", "notes/debug.log"]);
  await assert.rejects(repository.listIgnoredWorktreePaths(["deps"], { limit: 2 }), /more than 2 ignored files.*Narrow roots/u);
  const cancelled = new AbortController();
  cancelled.abort(new Error("caller left"));
  await assert.rejects(repository.listIgnoredWorktreePaths(["."], { signal: cancelled.signal }));
});

test("normalizes the index before atomic ref publication and keeps retries idempotent", async () => {
  const repository = new WorkbenchGitRepository("C:/Git/Project");
  const events: string[] = [];
  const mutable = repository as unknown as {
    resetMixedPaths(commit: string, paths: string[]): Promise<void>;
    updateRefs(updates: Array<{ newValue: string; oldValue?: string; ref: string }>): Promise<void>;
    writeIndexTree(): Promise<string>;
  };
  const previousIndexTree = "c".repeat(40);
  let normalizationFails = true;
  mutable.writeIndexTree = async () => {
    events.push("snapshot");
    return previousIndexTree;
  };
  mutable.resetMixedPaths = async (commit) => {
    events.push(commit === previousIndexTree ? "rollback" : "normalize");
    if (normalizationFails) throw new Error("index locked");
  };
  mutable.updateRefs = async () => { events.push("publish"); };
  const request = {
    indexCommit: "a".repeat(40),
    paths: ["new-file.ts"],
    updates: [{ newValue: "a".repeat(40), oldValue: "b".repeat(40), ref: "refs/heads/main" }],
  };

  await assert.rejects(repository.publishRefsAfterIndexNormalization(request), /index locked/u);
  assert.deepEqual(events, ["snapshot", "normalize"]);
  normalizationFails = false;
  await repository.publishRefsAfterIndexNormalization(request);
  assert.deepEqual(events, ["snapshot", "normalize", "snapshot", "normalize", "publish"]);

  events.length = 0;
  let publicationFails = true;
  mutable.updateRefs = async () => {
    events.push("publish");
    if (publicationFails) throw new Error("ref changed");
  };
  await assert.rejects(repository.publishRefsAfterIndexNormalization(request), /ref changed/u);
  assert.deepEqual(events, ["snapshot", "normalize", "publish", "rollback"]);
  publicationFails = false;
  await repository.publishRefsAfterIndexNormalization(request);
  assert.deepEqual(events, [
    "snapshot", "normalize", "publish", "rollback",
    "snapshot", "normalize", "publish",
  ]);
});

test("live index locks block ref publication; once their writer dies, the same operation recovers", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const oldHead = await repository.currentHead();
  const headRef = await repository.symbolicHead();
  assert.ok(headRef);
  await fs.writeFile(path.join(fixture.root, "new-file.ts"), "new file\n", "utf8");
  await fs.writeFile(path.join(fixture.root, "unrelated.ts"), "staged elsewhere\n", "utf8");
  await repository.run(["add", "--", "unrelated.ts"]);
  const tree = await repository.writeScopedWorktreeTree(["new-file.ts"]);
  const commit = await repository.createCommitFromTree(tree, oldHead, "add new file");
  const request = {
    indexCommit: commit,
    paths: ["new-file.ts"],
    updates: [{ newValue: commit, oldValue: oldHead, ref: headRef }],
  };
  const lockPath = path.resolve(fixture.root, (await repository.run(["rev-parse", "--git-path", "index.lock"])).trim());
  // A writer that created the lock and has not written yet, like the killed Git that strands a zero-byte lock.
  const writer = await fs.open(lockPath, "wx");
  context.after(async () => { await fs.rm(lockPath, { force: true }); });
  context.mock.method(GitIndexLock, "pause", async () => {});

  try {
    await assert.rejects(repository.publishRefsAfterIndexNormalization(request), /index\.lock/u);
  } finally {
    await writer.close();
  }
  assert.equal(await repository.currentHead(), oldHead);
  assert.match(await repository.run(["status", "--short", "--", "new-file.ts"]), /^\?\? new-file\.ts/mu);

  if (process.platform !== "win32") await fs.rm(lockPath, { force: true });
  context.mock.method(console, "warn", () => {});
  await repository.publishRefsAfterIndexNormalization(request);
  assert.equal(await repository.currentHead(), commit);
  assert.equal(await repository.run(["status", "--short", "--", "new-file.ts"]), "");
  assert.equal((await repository.run(["diff", "--cached", "--name-only"])).trim(), "unrelated.ts");
});

test("every ref transaction advances generation even when ref values repeat", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const head = await repository.currentHead();
  const firstRef = "refs/worktree/workbench/generation-first";
  const secondRef = "refs/worktree/workbench/generation-second";
  const blockedRef = "refs/worktree/workbench/generation-blocked";

  await repository.updateRefs([{ newValue: head, oldValue: null, ref: firstRef }]);
  const firstGeneration = await repository.readRef(GIT_STATE_GENERATION_REF);
  assert.ok(firstGeneration);
  await repository.updateRefs([{ newValue: head, oldValue: null, ref: secondRef }]);
  const secondGeneration = await repository.readRef(GIT_STATE_GENERATION_REF);
  assert.ok(secondGeneration);
  assert.notEqual(secondGeneration, firstGeneration);

  await assert.rejects(repository.updateRefs(
    [{ newValue: head, oldValue: null, ref: blockedRef }],
    [],
    { expectedStateGeneration: firstGeneration },
  ), /state-generation/u);
  assert.equal(await repository.readRef(blockedRef), null);
  assert.equal(await repository.readRef(GIT_STATE_GENERATION_REF), secondGeneration);
});

test("direct worktree dirt uses final file content across staged, deleted, untracked, ignored, and unusual paths", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const head = await repository.currentHead();
  const unusualPath = "odd [name].txt";
  await fs.writeFile(path.join(fixture.root, "selected.txt"), "staged intermediate\n", "utf8");
  await repository.run(["add", "--", "selected.txt"]);
  await fs.writeFile(path.join(fixture.root, "selected.txt"), "final worktree content\n", "utf8");
  await fs.rm(path.join(fixture.root, "ordinary.txt"));
  await fs.writeFile(path.join(fixture.root, unusualPath), "untracked content\n", "utf8");
  // An ignored `.workbench/` holding Workbench's own runtime files is every Workbench project's real shape.
  await fs.writeFile(path.join(fixture.root, ".gitignore"), "ignored/\n.workbench/\n", "utf8");
  await fs.mkdir(path.join(fixture.root, "ignored"));
  await fs.writeFile(path.join(fixture.root, "ignored", "output.txt"), "ignored content\n", "utf8");
  await fs.mkdir(path.join(fixture.root, ".workbench", "runtime"), { recursive: true });
  await fs.writeFile(path.join(fixture.root, ".workbench", "runtime", "state.json"), "{}\n", "utf8");
  // Fully staged: the real index's stat matches the worktree while its blob differs from HEAD.
  await fs.writeFile(path.join(fixture.root, "staged.txt"), "fully staged content\n", "utf8");
  await repository.run(["add", "--", "staged.txt"]);
  const snapshot = await repository.writeWorktreeSnapshot();
  const show = async (file: string) => await repository.run(["show", `${snapshot.tree}:${file}`]);
  assert.deepEqual(
    [await show("selected.txt"), await show("staged.txt"), await show(unusualPath)],
    ["final worktree content\n", "fully staged content\n", "untracked content\n"],
  );
  assert.deepEqual(await repository.listChangedPaths(snapshot.tree, null, ["ordinary.txt", "ignored", ".workbench"]), [], "deleted and ignored files stay out");
  await repository.run(["rm", "--cached", "--quiet", "--", "staged.txt"]);
  await fs.rm(path.join(fixture.root, "staged.txt"));
  const indexBefore = await repository.run(["diff", "--cached", "--binary"]);
  const expected = [".gitignore", "ordinary.txt", "selected.txt", unusualPath]
    .sort((left, right) => left.localeCompare(right));
  const scopes = [...expected, "ignored"];

  assert.deepEqual(await repository.listWorktreeChangedPaths(head, scopes), expected);
  const worktreeTree = await repository.writeScopedWorktreeTree(expected, head);
  assert.deepEqual(await repository.listWorktreeChangedPaths(worktreeTree, scopes), []);
  await fs.writeFile(path.join(fixture.root, unusualPath), "newer untracked content\n", "utf8");
  assert.deepEqual(await repository.listWorktreeChangedPaths(worktreeTree, scopes), [unusualPath]);
  assert.equal(await repository.run(["diff", "--cached", "--binary"]), indexBefore);
});

test("reads objects and preserves exact changes across literal, binary, and large pathsets with real Git", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const cancellation = new AbortController();
  cancellation.abort(new Error("cancel scoped snapshot"));
  await assert.rejects(
    repository.writeScopedWorktreeTree(["ordinary.txt"], "HEAD", cancellation.signal),
    (error: unknown) => error instanceof Error && error.name === "AbortError",
  );

  const head = await repository.currentHead();
  const commit = await repository.readCommitAt("HEAD");
  assert.equal(commit?.commit, head);
  assert.equal(commit?.identity.message, "base\n");
  assert.equal(commit?.identity.parents.length, 0);
  assert.match(commit?.identity.tree ?? "", /^[a-f0-9]{40}$/u);
  const branch = await repository.symbolicHead();
  assert.ok(branch);
  assert.deepEqual(await repository.readCommitRef(head, "refs/heads"), { ...commit, ref: branch });
  assert.equal(await repository.readCommitRef(head, "refs/worktree/absent"), null);

  const blob = await repository.writeBlob("registry contents\n");
  await repository.updateRef("refs/worktree/workbench/test-object", blob);
  assert.deepEqual(await repository.readBlobAtRef("refs/worktree/workbench/test-object"), {
    blob,
    contents: "registry contents\n",
  });
  assert.equal(await repository.readBlobAtRef("refs/worktree/workbench/missing-object"), null);
  assert.equal(await repository.readCommitAt("refs/worktree/workbench/missing-object"), null);
  // A crash can leave a state ref zero-filled or naming an object that never reached disk; neither may read as empty state.
  const refFile = async (ref: string) => path.resolve(fixture.root, (await repository.run(["rev-parse", "--git-path", ref])).trim());
  await fs.writeFile(await refFile("refs/worktree/workbench/torn-ref"), Buffer.alloc(41));
  await assert.rejects(repository.readBlobAtRef("refs/worktree/workbench/torn-ref"), /unreadable/u);
  await fs.writeFile(await refFile("refs/worktree/workbench/lost-object"), `${"d".repeat(40)}\n`);
  await assert.rejects(repository.readBlobAtRef("refs/worktree/workbench/lost-object"), /unreadable/u);
  await fs.rm(await refFile("refs/worktree/workbench/torn-ref"));
  await fs.rm(await refFile("refs/worktree/workbench/lost-object"));
  await assert.rejects(repository.readBlobAtRef("HEAD"), /does not resolve to a blob/u);
  await assert.rejects(repository.readCommitAt("refs/worktree/workbench/test-object"), /is not a commit/u);
  await assert.rejects(repository.readCommitRef(blob, "refs/worktree/workbench/test-object"), /is not a commit/u);

  await fs.writeFile(path.join(fixture.root, "selected.txt"), "selected changed\nsecond line\n", "utf8");
  await fs.rm(path.join(fixture.root, "ordinary.txt"));
  await fs.writeFile(path.join(fixture.root, "literal[1].txt"), "literal addition\n", "utf8");
  await fs.writeFile(path.join(fixture.root, "binary.bin"), Buffer.from([0, 1, 2, 3, 0, 255]));
  const paths = ["binary.bin", "literal[1].txt", "ordinary.txt", "selected.txt"];
  const tree = await repository.writeScopedWorktreeTree(paths);
  assert.deepEqual(await repository.listAllChangedPaths("HEAD", tree), paths);
  const commands = context.mock.method(repository, "run", repository.run.bind(repository));
  const changes = await repository.buildFileChanges("HEAD", tree, paths);

  assert.deepEqual(changes.map(({ additions, deletions, kind, path: filePath }) => ({
    additions,
    deletions,
    kind: kind.type,
    path: filePath,
  })), [
    { additions: 0, deletions: 0, kind: "add", path: "binary.bin" },
    { additions: 1, deletions: 0, kind: "add", path: "literal[1].txt" },
    { additions: 0, deletions: 1, kind: "delete", path: "ordinary.txt" },
    { additions: 2, deletions: 1, kind: "update", path: "selected.txt" },
  ]);
  assert(changes.every(({ diff }) => diff.startsWith("diff --git ")));
  const binaryDiff = changes.find(({ path: filePath }) => filePath === "binary.bin")?.diff ?? "";
  assert.match(binaryDiff, /^Binary files .* differ$/mu);
  assert.doesNotMatch(binaryDiff, /GIT binary patch|literal \d/u);
  assert.match(changes.find(({ path: filePath }) => filePath === "literal[1].txt")?.diff ?? "", /literal addition/u);
  const diffReads = commands.mock.calls.filter(({ arguments: [args] }) => args[0] === "diff").length;
  commands.mock.restore();
  assert.ok(diffReads <= 1, `multi-file inspection needed ${diffReads} diff queries`);
  assert.deepEqual(await repository.buildFileChanges(head, tree, ["literal[1].txt"]), [
    changes.find(({ path: filePath }) => filePath === "literal[1].txt"),
  ]);
  const selectedTree = await repository.writeTreeWithPathsFromSource(head, tree, ["literal[1].txt"]);
  assert.deepEqual(await repository.listAllChangedPaths(head, selectedTree), ["literal[1].txt"]);
  assert.notEqual(selectedTree, tree);
  assert.equal(await repository.writeTreeWithPathsFromSource(selectedTree, tree, ["literal[1].txt"]), selectedTree);
  const gitlinkTree = (await repository.runWithInput(["mktree"], `160000 commit ${head}\tmodule\n`)).trim();
  const linkChanges = await repository.buildFileChanges(head, gitlinkTree, ["module"]);
  assert.deepEqual(linkChanges.map(({ path: filePath, kind }) => ({ path: filePath, kind })), [
    { path: "module", kind: { type: "add" } },
  ]);
  assert.match(linkChanges[0]?.diff ?? "", /Subproject commit/u);

  const bulkDirectory = path.join(fixture.root, "bulk");
  await fs.mkdir(bulkDirectory);
  const bulkPaths = Array.from({ length: 250 }, (_value, index) => (
    `bulk/${String(index).padStart(4, "0")}-${"x".repeat(125)}.txt`
  ));
  assert.ok(Buffer.byteLength(bulkPaths.map((candidate) => `:(top,literal)${candidate}`).join("\0")) > 32 * 1024);
  await Promise.all(bulkPaths.map(async (filePath, index) => {
    await fs.writeFile(path.join(fixture.root, filePath), `${index}\n`, "utf8");
  }));

  const bulkTree = await repository.writeScopedWorktreeTree(bulkPaths);
  assert.deepEqual(await repository.listChangedPaths(head, bulkTree, bulkPaths), bulkPaths);
  assert.deepEqual(await repository.listTreePaths(bulkTree, bulkPaths), bulkPaths);
  assert.equal(await repository.writeTreeWithPathsFromSource(head, bulkTree, bulkPaths), bulkTree);

  const bulkCommit = await repository.createCommitFromTree(bulkTree, head, "large pathset");
  await repository.resetMixedPaths(bulkCommit, bulkPaths);
  await Promise.all(bulkPaths.map(async (filePath) => {
    await fs.writeFile(path.join(fixture.root, filePath), "dirty\n", "utf8");
  }));
  await repository.restorePaths(bulkCommit, bulkPaths);
  assert.equal(await fs.readFile(path.join(fixture.root, bulkPaths[0]!), "utf8"), "0\n");
  assert.equal(await fs.readFile(path.join(fixture.root, bulkPaths.at(-1)!), "utf8"), "249\n");
  const replacement = await repository.createCommitFromTree(commit!.identity.tree, null, "replacement metadata\n");
  await repository.run(["replace", head, replacement]);
  assert.deepEqual(await repository.readCommitRef(head, "refs/heads"), {
    ...await repository.readCommitAt(head), ref: branch,
  });
  const missingCommit = "f".repeat(40);
  await fs.writeFile(path.join(fixture.root, ".git", "refs", "worktree", "workbench", "dangling"), `${missingCommit}\n`);
  assert.equal(await repository.readCommitRef(missingCommit, "refs/worktree/workbench/dangling"), null);
});

test("huge changed pathsets diff within the command-line budget through a few Git processes at a time", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const head = await repository.currentHead();
  await fs.mkdir(path.join(fixture.root, "huge"));
  const paths = Array.from({ length: 300 }, (_value, index) => `huge/${String(index).padStart(4, "0")}-${"y".repeat(140)}.txt`);
  await Promise.all(paths.map(async (filePath, index) => {
    await fs.writeFile(path.join(fixture.root, filePath), `line ${index}\n`, "utf8");
  }));
  const tree = await repository.writeScopedWorktreeTree(paths);
  const run = repository.run.bind(repository);
  let inFlight = 0;
  let peak = 0;
  let longestArguments = 0;
  let totalsDiffs = 0;
  context.mock.method(repository, "run", async (...args: Parameters<typeof repository.run>) => {
    longestArguments = Math.max(longestArguments, args[0].reduce((total, value) => total + value.length + 1, 0));
    if (args[0].includes("--numstat")) totalsDiffs += 1;
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    try { return await run(...args); } finally { inFlight -= 1; }
  });

  const changes = await repository.buildFileChanges(head, tree, paths);
  assert.deepEqual(changes.map(({ additions, deletions, kind, path: filePath }) => [filePath, kind.type, additions, deletions]),
    paths.map(filePath => [filePath, "add", 1, 0]));
  assert.ok(changes.every(({ diff, path: filePath }) => diff.startsWith(`diff --git a/${filePath}`)));
  // Windows rejects command lines near 32k characters; one process per file stalls the daemon while spawning.
  assert.ok(longestArguments < 32 * 1024, `a Git invocation carried ${longestArguments} argument characters`);
  assert.ok(peak <= 4, `${peak} Git processes ran at once`);
  const totals = await repository.buildChangeTotals(head, tree, paths);
  assert.deepEqual(totals, paths.map(filePath => ({ additions: 1, deletions: 0, kind: "add", path: filePath })));
  const countedOnce = totalsDiffs;
  assert.deepEqual(await repository.buildChangeTotals(head, tree, paths), totals);
  assert.equal(totalsDiffs, countedOnce, "the same two trees are counted once");
  const summaries = await repository.buildFileChangeSummaries(head, tree, ["huge"]);
  assert.deepEqual(summaries.map(({ diff, path: filePath }) => [filePath, diff]), paths.map(filePath => [filePath, ""]));
  assert.ok(longestArguments < 32 * 1024, `a Git invocation carried ${longestArguments} argument characters`);
  assert.ok(peak <= 4, `${peak} Git processes ran at once`);
});

test("machine worktrees snapshot tracked files only and list untracked files only inside scopes", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-machine-scan-");
  context.after(async () => await temporary.dispose());
  const drive = path.join(temporary.path, "drive");
  await fs.mkdir(path.join(drive, "scoped"), { recursive: true });
  await fs.mkdir(path.join(drive, "elsewhere"), { recursive: true });
  await fs.writeFile(path.join(drive, "tracked.txt"), "base\n", "utf8");
  await ensureMachineGitWorktree(drive, path.join(temporary.path, "machine-git"));
  const repository = new WorkbenchGitRepository(drive);
  const root = await repository.headOrNull();
  const baseline = await repository.createCommitFromTree(await repository.writeScopedWorktreeTree(["tracked.txt"], root), root, "baseline\n");
  await repository.updateRefs([{ ref: await repository.symbolicHead() ?? "HEAD", newValue: baseline, oldValue: root }]);

  await fs.writeFile(path.join(drive, "tracked.txt"), "changed\n", "utf8");
  await fs.writeFile(path.join(drive, "scoped", "new.txt"), "new\n", "utf8");
  await fs.writeFile(path.join(drive, "elsewhere", "stray.txt"), "stray\n", "utf8");
  const run = repository.run.bind(repository);
  const walks: string[][] = [];
  context.mock.method(repository, "run", async (...args: Parameters<typeof repository.run>) => {
    if (args[0].includes("--others")) walks.push(args[0]);
    return await run(...args);
  });

  const snapshot = await repository.writeWorktreeTree(baseline);
  assert.deepEqual(await repository.listTreePaths(snapshot), ["tracked.txt"]);
  assert.deepEqual(await repository.listWorktreeChangedPaths(baseline), ["tracked.txt"]);
  assert.deepEqual(await repository.listWorktreeChangedPaths(baseline, ["scoped"]), ["scoped/new.txt"]);
  const oversized = ["scoped", ...Array.from({ length: 300 }, (_value, index) => `missing/${String(index).padStart(4, "0")}-${"z".repeat(140)}`)];
  assert.deepEqual(await repository.listWorktreeChangedPaths(baseline, oversized), ["scoped/new.txt"]);
  assert.deepEqual(await repository.listWorktreePaths(oversized), ["scoped/new.txt"]);
  // An unscoped `--others` walk on a real machine would cross every drive folder.
  const scoped = (args: string[]) => args.includes("--") && args.length > args.indexOf("--") + 1;
  assert.ok(walks.length > 0 && walks.every(scoped), `unscoped untracked walk: ${JSON.stringify(walks.find(args => !scoped(args)))}`);
});

test("a fresh machine worktree with nothing tracked snapshots its empty baseline", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-machine-empty-");
  context.after(async () => await temporary.dispose());
  const drive = path.join(temporary.path, "drive");
  await fs.mkdir(drive, { recursive: true });
  await fs.writeFile(path.join(drive, "untracked.txt"), "loose\n", "utf8");
  await ensureMachineGitWorktree(drive, path.join(temporary.path, "machine-git"));
  const repository = new WorkbenchGitRepository(drive);
  const snapshot = await repository.writeWorktreeSnapshot();
  assert.deepEqual(await repository.listTreePaths(snapshot.tree), []);
});

test("machine snapshots include untracked files at paths arcs reference, and no other untracked files", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-machine-known-");
  context.after(async () => await temporary.dispose());
  const drive = path.join(temporary.path, "drive");
  await fs.mkdir(path.join(drive, "notes"), { recursive: true });
  await ensureMachineGitWorktree(drive, path.join(temporary.path, "machine-git"));
  await replaceMachineKnownPaths(drive, ["notes/fresh.txt", "made"]);
  await fs.mkdir(path.join(drive, "made"), { recursive: true });
  await fs.writeFile(path.join(drive, "notes", "fresh.txt"), "new\n", "utf8");
  await fs.writeFile(path.join(drive, "made", "inner.txt"), "inner\n", "utf8");
  await fs.writeFile(path.join(drive, "notes", "stray.txt"), "stray\n", "utf8");
  const repository = new WorkbenchGitRepository(drive);
  const snapshot = await repository.writeWorktreeSnapshot();
  assert.deepEqual(await repository.listTreePaths(snapshot.tree), ["made/inner.txt", "notes/fresh.txt"]);
});

test("machine worktrees list links and junctions as leaves, never walking, diffing or staging them", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-machine-links-");
  context.after(async () => await temporary.dispose());
  const drive = path.join(temporary.path, "drive");
  const target = path.join(temporary.path, "target");
  await fs.mkdir(target, { recursive: true });
  await fs.writeFile(path.join(target, "precious.txt"), "elsewhere\n", "utf8");
  await fs.mkdir(path.join(drive, "folder"), { recursive: true });
  await fs.writeFile(path.join(drive, "folder", "own.txt"), "own\n", "utf8");
  await fs.mkdir(path.join(drive, "repo", "node_modules"), { recursive: true });
  await git(temporary.path, ["init", "-q", path.join(drive, "repo")]);
  await fs.writeFile(path.join(drive, "repo", "node_modules", "real.txt"), "real\n", "utf8");
  // Git for Windows walks junctions as plain directories.
  const linkType = process.platform === "win32" ? "junction" : "dir";
  await fs.symlink(target, path.join(drive, "linked"), linkType);
  await fs.symlink(target, path.join(drive, "folder", "inner-link"), linkType);
  await fs.symlink(target, path.join(drive, "repo", "node_modules", "pkg"), linkType);
  await ensureMachineGitWorktree(drive, path.join(temporary.path, "machine-git"));
  const scopes = ["linked", "folder", "repo/node_modules"];
  await replaceMachineKnownPaths(drive, scopes);
  const repository = new WorkbenchGitRepository(drive);
  const run = repository.run.bind(repository);
  const pathspecs: string[] = [];
  context.mock.method(repository, "run", async (...args: Parameters<typeof repository.run>) => {
    pathspecs.push(...args[0].slice(args[0].indexOf("--") + 1));
    return await run(...args);
  });
  const root = await repository.headOrNull();
  const real = ["folder/own.txt", "repo/node_modules/real.txt"];

  assert.deepEqual(await repository.listWorktreePaths(scopes), ["folder/inner-link", "folder/own.txt", "linked", "repo/node_modules/pkg", "repo/node_modules/real.txt"]);
  assert.deepEqual(await repository.listWorktreeChangedPaths(root, scopes), real);
  assert.deepEqual(await repository.listTreePaths(await repository.writeScopedWorktreeTree(scopes, root)), real);
  assert.deepEqual(await repository.listTreePaths((await repository.writeWorktreeSnapshot()).tree), real);
  assert.ok(!pathspecs.some(pathspec => pathspec.endsWith("linked")), "a link scope reached Git");
});

test("a repository rooted at a filesystem root accepts the paths beneath it", () => {
  const root = path.parse(process.cwd()).root;
  const repository = new WorkbenchGitRepository(root);
  const nested = path.join(root, "users", "someone", "notes.txt");
  assert.deepEqual(repository.normalizePaths([nested]), ["users/someone/notes.txt"]);
  assert.equal(repository.resolvePath("users/someone/notes.txt"), nested);
});

test("machine worktrees discover and stage files inside nested repositories, where Git stops walking", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-machine-boundary-");
  context.after(async () => await temporary.dispose());
  const drive = path.join(temporary.path, "drive");
  const modules = path.join(drive, "repo", "node_modules");
  await fs.mkdir(modules, { recursive: true });
  await git(temporary.path, ["init", "-q", path.join(drive, "repo")]);
  await fs.writeFile(path.join(modules, "keep.txt"), "v1\n", "utf8");
  await fs.writeFile(path.join(modules, "gone.txt"), "v1\n", "utf8");
  await ensureMachineGitWorktree(drive, path.join(temporary.path, "machine-git"));
  const repository = new WorkbenchGitRepository(drive);
  const root = await repository.headOrNull();
  const scope = ["repo/node_modules"];

  assert.deepEqual(await repository.listWorktreeChangedPaths(root, scope), ["repo/node_modules/gone.txt", "repo/node_modules/keep.txt"]);
  const baseline = await repository.createCommitFromTree(await repository.writeScopedWorktreeTree(scope, root), root, "baseline\n");
  assert.deepEqual(await repository.listTreePaths(baseline), ["repo/node_modules/gone.txt", "repo/node_modules/keep.txt"]);

  await fs.writeFile(path.join(modules, "keep.txt"), "v2\n", "utf8");
  await fs.rm(path.join(modules, "gone.txt"));
  await fs.writeFile(path.join(modules, "new.txt"), "new\n", "utf8");
  assert.deepEqual(await repository.listWorktreeChangedPaths(baseline, scope),
    ["repo/node_modules/gone.txt", "repo/node_modules/keep.txt", "repo/node_modules/new.txt"]);
  const tree = await repository.writeScopedWorktreeTree(scope, baseline);
  assert.deepEqual(await repository.listTreePaths(tree), ["repo/node_modules/keep.txt", "repo/node_modules/new.txt"]);
  assert.equal((await repository.readTreeFiles(tree, ["repo/node_modules/keep.txt"])).get("repo/node_modules/keep.txt")?.bytes.toString("utf8"), "v2\n");
});
