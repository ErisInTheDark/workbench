/*
 * Exports: none. Protect build views holding other owners at the caller's own baseline, views including the caller's
 * proposed or sealed work, the base view holding every
 * owner at HEAD (or at what an include shows in each owner's own view) with its owner listing, ref views holding the worktree's differences from a commit, and mirrors as
 * checkout-byte projections of synthetic Git trees, carrying submodule views at their own paths.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { GitArcViewInclude } from "workbench-shared/workbench/git/checkpoint-contracts";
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
    const { tree } = await controller.readClaimView({ cwd, threadId, include: "live" });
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

test("a view including proposed work holds the caller's claims at its sealed layers plus its pending proposals", async context => {
  const fixture = await fixtures.copyFresh(STACK_OPERATIONS_FIXTURE);
  context.after(() => fixture.dispose());
  const controller = new WorkbenchGitCheckpointController();
  const viewOf = async (root: string, include: GitArcViewInclude) => {
    const cwd = path.join(fixture.bundleRoot, root);
    const repository = await WorkbenchGitRepository.open(cwd);
    const built = await controller.readClaimView({ cwd, threadId: "owner", include });
    const listing = await controller.readHeldPaths({ cwd, threadId: "owner", include });
    const files = built.held.flatMap(({ paths }) => paths);
    // Held-path reads must name the same paths and read the composed view's bytes from their one baseline.
    const contents = await controller.readHeldContents({ baseline: listing.baseline, paths: files, repoRoot: listing.repoRoot });
    assert.deepEqual(listing.held, built.held);
    for (const file of files) assert.equal(contents.get(file)?.toString() ?? null, await repository.run(["show", `${built.tree}:${file}`]).catch(() => null));
    return async (file: string) => await repository.run(["show", `${built.tree}:${file}`]);
  };

  // reworded: one.txt "first" is committed with a pending reword; two.txt "pending two" is a pending proposal.
  const { reworded, sealed } = fixture.state;
  const rewordedRoot = path.join(fixture.bundleRoot, reworded.root);
  const committedTwo = await (await WorkbenchGitRepository.open(rewordedRoot)).run(["show", "HEAD:two.txt"]);
  await fs.writeFile(path.join(rewordedRoot, "one.txt"), "unproposed dirt\n");
  await fs.writeFile(path.join(rewordedRoot, "two.txt"), "edited after proposing\n");
  const proposed = await viewOf(reworded.root, "proposed");
  assert.deepEqual([await proposed("one.txt"), await proposed("two.txt")], ["first\n", "pending two\n"]);
  const sealedOnly = await viewOf(reworded.root, "sealed");
  assert.deepEqual([await sealedOnly("one.txt"), await sealedOnly("two.txt")], ["first\n", committedTwo]);
  const live = await viewOf(reworded.root, "live");
  assert.deepEqual([await live("one.txt"), await live("two.txt")], ["unproposed dirt\n", "edited after proposing\n"]);

  // sealed: the owner's layer holds one.txt "first"; a pending proposal on top keeps it beneath its own file.
  const sealedRoot = path.join(fixture.bundleRoot, sealed.root);
  await controller.editArcClaims({ cwd: sealedRoot, threadId: "owner", inherit: true, addPaths: ["three.txt", "four.txt"] });
  await fs.writeFile(path.join(sealedRoot, "three.txt"), "proposed three\n");
  await controller.createProposal({ cwd: sealedRoot, threadId: "owner", paths: ["three.txt"], title: "three", description: "" });
  await fs.writeFile(path.join(sealedRoot, "three.txt"), "edited three\n");
  await fs.writeFile(path.join(sealedRoot, "four.txt"), "unproposed four\n");
  const stacked = await viewOf(sealed.root, "proposed");
  assert.equal(await stacked("one.txt"), "first\n");
  assert.equal(await stacked("three.txt"), "proposed three\n");
  await assert.rejects(stacked("four.txt"), "an unproposed new file stays out of the view");
});

test("the base view holds every live owner at plain HEAD; the listing names every arc, claimless ones holding nothing", async context => {
  const fixture = await fixtures.copyFresh(STACK_OPERATIONS_FIXTURE);
  context.after(() => fixture.dispose());
  const controller = new WorkbenchGitCheckpointController();
  // owner sealed "first" into one.txt; other claims two.txt; a plan-only thread owns nothing yet.
  const cwd = path.join(fixture.bundleRoot, fixture.state.sealed.root);
  await controller.createPlan({ cwd, threadId: "planner", intentName: "later work", paths: ["one.txt"] });
  const repository = await WorkbenchGitRepository.open(cwd);
  const show = async (treeish: string, file: string) => await repository.run(["show", `${treeish}:${file}`]);

  const { tree, held } = await controller.readClaimView({ cwd, threadId: null, include: "live" });
  assert.equal(await show(tree, "one.txt"), "one\n");
  assert.equal(await show(tree, "two.txt"), "two\n");
  assert.deepEqual(held.map(({ threadId }) => threadId).sort(), ["other", "owner"]);

  const listing = await controller.readHeldPaths({ cwd, threadId: null, include: "live" });
  assert.equal(listing.baseline, await repository.resolveTree(await repository.currentHead()));
  assert.deepEqual(listing.held, held);

  const views = await controller.listViews({ cwd });
  assert.deepEqual(views.sort((left, right) => left.threadId.localeCompare(right.threadId)), [
    { heldPaths: 1, intent: "other work", threadId: "other" },
    { heldPaths: 1, intent: "stacked work", threadId: "owner" },
    { heldPaths: 0, intent: "later work", threadId: "planner" },
  ]);
});

test("the base view including proposed or sealed work holds each owner at what that include shows in its own view", async context => {
  const fixture = await fixtures.copyFresh(STACK_OPERATIONS_FIXTURE);
  context.after(() => fixture.dispose());
  const controller = new WorkbenchGitCheckpointController();
  // owner sealed "first" into one.txt; other claims two.txt. Both propose, then leave unproposed dirt.
  const cwd = path.join(fixture.bundleRoot, fixture.state.sealed.root);
  const repository = await WorkbenchGitRepository.open(cwd);
  const [headTwo, headThree] = await Promise.all(["two.txt", "three.txt"].map(async file => await repository.run(["show", `HEAD:${file}`]).catch(() => null)));
  await controller.editArcClaims({ cwd, threadId: "owner", inherit: true, addPaths: ["three.txt"] });
  await fs.writeFile(path.join(cwd, "three.txt"), "proposed three\n");
  await controller.createProposal({ cwd, threadId: "owner", paths: ["three.txt"], title: "three", description: "" });
  await fs.writeFile(path.join(cwd, "two.txt"), "other proposed\n");
  await controller.createProposal({ cwd, threadId: "other", paths: ["two.txt"], title: "two", description: "" });
  for (const file of ["one.txt", "two.txt", "three.txt"]) await fs.writeFile(path.join(cwd, file), "unproposed dirt\n");

  const viewOf = async (include: GitArcViewInclude) => {
    const built = await controller.readClaimView({ cwd, threadId: null, include });
    const listing = await controller.readHeldPaths({ cwd, threadId: null, include });
    assert.deepEqual(listing.held, built.held);
    const files = built.held.flatMap(({ paths }) => paths);
    const contents = await controller.readHeldContents({ baseline: listing.baseline, paths: files, repoRoot: listing.repoRoot });
    const show = async (file: string) => await repository.run(["show", `${built.tree}:${file}`]).catch(() => null);
    for (const file of files) assert.equal(contents.get(file)?.toString() ?? null, await show(file));
    return await Promise.all(["one.txt", "two.txt", "three.txt"].map(show));
  };

  assert.deepEqual(await viewOf("sealed"), ["first\n", headTwo, headThree]);
  assert.deepEqual(await viewOf("proposed"), ["first\n", "other proposed\n", "proposed three\n"]);
  assert.deepEqual((await viewOf("live"))[0], "one\n");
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
  const views = [{ repoRoot: cwd, tree }] as const;
  await controller.mirrorClaimViews({ into: output, paths: ["line-endings.txt"], views });

  assert.deepEqual(await fs.readFile(path.join(output, "line-endings.txt")), Buffer.from("one\r\ntwo\r\n"));
  assert.deepEqual(await controller.mirrorClaimViews({ into: output, paths: ["line-endings.txt"], views }), [{ deleted: 0, written: 0 }]);
  assert.deepEqual(await fs.readFile(path.join(output, "line-endings.txt")), Buffer.from("one\r\ntwo\r\n"));
});

test("a mirror carries submodule views at their own paths, holding only the scoped paths inside them", async context => {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const repository = await WorkbenchGitRepository.open(cwd);
  const inner = path.join(cwd, "public");
  await repository.run(["init", "--quiet", inner]);
  await repository.run(["-C", inner, "config", "core.autocrlf", "false"]);
  await fs.mkdir(path.join(inner, "src"));
  await fs.writeFile(path.join(cwd, "top.txt"), "top\n");
  await fs.writeFile(path.join(inner, "src", "api.ts"), "api\n");
  await fs.writeFile(path.join(inner, "src", "other.ts"), "other\n");
  const submodule = await WorkbenchGitRepository.open(inner);
  const outer = { repoRoot: cwd, tree: await repository.writeScopedWorktreeTree(["top.txt"]) };
  const views = [outer, { repoRoot: inner, tree: await submodule.writeScopedWorktreeTree(["src/api.ts", "src/other.ts"], null) }] as const;
  await fs.appendFile(path.resolve(cwd, (await repository.run(["rev-parse", "--git-path", "info/exclude"])).trim()), "\nbuild-out/\n");
  const output = path.join(cwd, "build-out");
  const mirrored = async (file: string) => await fs.readFile(path.join(output, file), "utf8").catch(() => null);
  const controller = new WorkbenchGitCheckpointController();

  // A path naming the submodule's folder takes all of it.
  assert.deepEqual(await controller.mirrorClaimViews({ into: output, paths: ["top.txt", "public"], views }), [
    { deleted: 0, written: 1 }, { deleted: 0, written: 2 },
  ]);
  assert.deepEqual(await Promise.all(["top.txt", "public/src/api.ts", "public/src/other.ts"].map(mirrored)), ["top\n", "api\n", "other\n"]);
  // Its view drops other.ts, which leaves only once a path reaches it.
  const narrowed = [outer, { repoRoot: inner, tree: await submodule.writeScopedWorktreeTree(["src/api.ts"], null) }] as const;
  for (const paths of [["top.txt"], ["public/src/api.ts"]]) {
    assert.deepEqual(await controller.mirrorClaimViews({ into: output, paths, views: narrowed }), [
      { deleted: 0, written: 0 }, { deleted: 0, written: 0 },
    ]);
    assert.equal(await mirrored("public/src/other.ts"), "other\n");
  }
  assert.deepEqual(await controller.mirrorClaimViews({ into: output, paths: ["public/src"], views: narrowed }), [
    { deleted: 0, written: 0 }, { deleted: 1, written: 0 },
  ]);
  assert.deepEqual(await Promise.all(["top.txt", "public/src/api.ts", "public/src/other.ts"].map(mirrored)), ["top\n", "api\n", null]);
});
