/*
 * Exports: none. Protect build views holding other owners at the caller's own baseline, the base view holding every
 * owner at HEAD with its owner listing, ref views holding the worktree's differences from a commit, and mirrors as
 * checkout-byte projections of synthetic Git trees.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import GitTestFixtureCache from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { CONTROLLER_BASE_FIXTURE, STACK_OPERATIONS_FIXTURE } from "./GitArcControllerTestFixtures";

const fixtures = new GitTestFixtureCache();

test("views hold other owners at the caller's own or inherited sealed layers, never theirs", async context => {
  const fixture = await fixtures.copyFresh(STACK_OPERATIONS_FIXTURE);
  context.after(() => fixture.dispose());
  const controller = new WorkbenchGitCheckpointController();
  const viewOf = async (root: string, threadId: string) => {
    const cwd = path.join(fixture.bundleRoot, root);
    const repository = await WorkbenchGitRepository.open(cwd);
    const { tree } = await controller.readClaimView({ cwd, threadId, holdOwn: false });
    return async (file: string, treeish = tree) => await repository.run(["show", `${treeish}:${file}`]);
  };

  // The owner sealed "first" into one.txt; unrelated "other" never built on it.
  const { sealed, transfer } = fixture.state;
  const other = await viewOf(sealed.root, "other");
  assert.equal(await other("one.txt"), await other("one.txt", "HEAD"));
  assert.equal(await (await viewOf(sealed.root, "owner"))("one.txt"), "first\n");

  // The child sits on parent layer one; the parent sealed two.txt in layer two after the handoff.
  const child = await viewOf(transfer.root, "child");
  assert.equal(await child("one.txt"), "parent one\n");
  assert.equal(await child("two.txt"), await child("two.txt", "HEAD"));
  assert.equal(await child("three.txt"), "child start\n");
});

test("the base view holds every live owner at plain HEAD and lists exactly those owners", async context => {
  const fixture = await fixtures.copyFresh(STACK_OPERATIONS_FIXTURE);
  context.after(() => fixture.dispose());
  const controller = new WorkbenchGitCheckpointController();
  // owner sealed "first" into one.txt; other claims two.txt; a plan-only thread owns nothing yet.
  const cwd = path.join(fixture.bundleRoot, fixture.state.sealed.root);
  await controller.createPlan({ cwd, threadId: "planner", intentName: "later work", paths: ["one.txt"] });
  const repository = await WorkbenchGitRepository.open(cwd);
  const show = async (treeish: string, file: string) => await repository.run(["show", `${treeish}:${file}`]);

  const { tree, held } = await controller.readClaimView({ cwd, threadId: null, holdOwn: false });
  assert.equal(await show(tree, "one.txt"), "one\n");
  assert.equal(await show(tree, "two.txt"), "two\n");
  assert.deepEqual(held.map(({ threadId }) => threadId).sort(), ["other", "owner"]);

  const listing = await controller.readHeldPaths({ cwd, threadId: null, holdOwn: false });
  assert.equal(listing.baseline, await repository.resolveTree(await repository.currentHead()));
  assert.deepEqual(listing.held, held);

  const views = await controller.listViews({ cwd });
  assert.deepEqual(views.sort((left, right) => left.threadId.localeCompare(right.threadId)), [
    { heldPaths: 1, intent: "other work", threadId: "other" },
    { heldPaths: 1, intent: "stacked work", threadId: "owner" },
  ]);
});

test("a ref view holds exactly the paths where the worktree differs from that commit, at its bytes", async context => {
  const fixture = await fixtures.copyFresh(STACK_OPERATIONS_FIXTURE);
  context.after(() => fixture.dispose());
  const controller = new WorkbenchGitCheckpointController();
  // sibling: one.txt holds sealed "first" on disk; HEAD's "sibling" commit changed two.txt from its parent's "two".
  const cwd = path.join(fixture.bundleRoot, fixture.state.sibling.root);
  await fs.writeFile(path.join(cwd, "fresh.txt"), "new\n");
  await fs.rm(path.join(cwd, "two.txt"));
  const repository = await WorkbenchGitRepository.open(cwd);

  const view = await controller.readRefHeldPaths({ cwd, ref: "HEAD~1" });
  assert.equal(view.baseline, await repository.resolveTree("HEAD~1"));
  assert.deepEqual(view.held, [{ paths: ["fresh.txt", "one.txt", "two.txt"], threadId: null }]);
  const contents = await controller.readHeldContents({ baseline: view.baseline, paths: view.held[0]!.paths, repoRoot: view.repoRoot });
  assert.deepEqual(Object.fromEntries([...contents].map(([file, bytes]) => [file, bytes?.toString() ?? null])), {
    "fresh.txt": null, "one.txt": "one\n", "two.txt": "two\n",
  });
  // An ignored file is the build's, not the commit's.
  await fs.appendFile(path.resolve(cwd, (await repository.run(["rev-parse", "--git-path", "info/exclude"])).trim()), "\nbuild-out.txt\n");
  await fs.writeFile(path.join(cwd, "build-out.txt"), "output\n");
  assert.deepEqual((await controller.readRefHeldPaths({ cwd, ref: "HEAD~1" })).held, view.held);

  await assert.rejects(controller.readRefHeldPaths({ cwd, ref: "--not-a-ref" }), /does not name a commit/u);
});

test("mirror applies Git checkout filters to canonical tree blobs", async context => {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const repository = await WorkbenchGitRepository.open(cwd);
  await repository.run(["config", "core.autocrlf", "true"]);
  await fs.writeFile(path.join(cwd, "line-endings.txt"), Buffer.from("one\r\ntwo\r\n"));
  const tree = await repository.writeScopedWorktreeTree(["line-endings.txt"]);
  assert.deepEqual(
    await repository.runBufferWithInput(["cat-file", "blob", `${tree}:line-endings.txt`], ""),
    Buffer.from("one\ntwo\n"),
  );

  const exclude = path.resolve(cwd, (await repository.run(["rev-parse", "--git-path", "info/exclude"])).trim());
  await fs.appendFile(exclude, "\nbuild-out/\n");
  const output = path.join(cwd, "build-out");
  const controller = new WorkbenchGitCheckpointController();
  await controller.mirrorClaimView({
    into: output,
    paths: ["line-endings.txt"],
    repoRoot: cwd,
    tree,
  });

  assert.deepEqual(await fs.readFile(path.join(output, "line-endings.txt")), Buffer.from("one\r\ntwo\r\n"));
  assert.deepEqual(await controller.mirrorClaimView({
    into: output,
    paths: ["line-endings.txt"],
    repoRoot: cwd,
    tree,
  }), { deleted: 0, written: 0 });
  assert.deepEqual(await fs.readFile(path.join(output, "line-endings.txt")), Buffer.from("one\r\ntwo\r\n"));
});
