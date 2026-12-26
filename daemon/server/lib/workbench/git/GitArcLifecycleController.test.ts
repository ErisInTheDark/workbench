/*
 * No production exports. Tests protect strict-add query cost, combined-claim semantics, rejected-mutation preservation
 * and claim edits staying off the whole checkpoint timeline.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";

import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import GitArcLifecycleController from "./GitArcLifecycleController";
import { GitCheckpointDirtyPathsError } from "./GitArcPlanController";
import GitArcRegistry from "./GitArcRegistry";
import GitCheckpointStore from "./GitCheckpointStore";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { SRC_ARC_READY_FIXTURE, SRC_BASE_FIXTURE } from "./WorkbenchGitTestFixtures";

/** `long-lineage` claims src/one.test.ts, then added a.txt, b.txt, c.txt and d.txt in four separate claim edits. */
const LONG_LINEAGE_FIXTURE = {
  commits: SRC_BASE_FIXTURE.commits,
  name: "lifecycle-long-lineage",
  prepare: async ({ repositoryRoot: cwd }) => {
    const controller = new WorkbenchGitCheckpointController();
    const owner = { cwd, threadId: "long-lineage" };
    await controller.createAndStartPlan({ ...owner, intentName: "long lineage", paths: ["src/one.test.ts"] });
    for (const name of ["a", "b", "c", "d"]) await controller.editArcClaims({ ...owner, inherit: true, addPaths: [`${name}.txt`] });
    return {};
  },
} satisfies GitTestFixtureSpec;
/**
 * `stack-owner` sealed src/one.test.ts as "sealed source\n" in "source layer"; `stack-sibling` claims and edited
 * sibling.txt; loose.txt is unclaimed dirt.
 */
const SEALED_WITH_SIBLING_DIRT_FIXTURE = {
  commits: SRC_BASE_FIXTURE.commits,
  name: "lifecycle-sealed-with-sibling-dirt",
  prepare: async ({ repositoryRoot: cwd }) => {
    const controller = new WorkbenchGitCheckpointController();
    const owner = { cwd, threadId: "stack-owner" };
    await controller.createAndStartPlan({ ...owner, intentName: "seal source", paths: ["src/one.test.ts"] });
    await fs.writeFile(path.join(cwd, "src/one.test.ts"), "sealed source\n");
    await controller.createProposal({ ...owner, title: "seal source", description: "" });
    await controller.stackArc({ ...owner, title: "source layer" });
    await controller.createAndStartPlan({ cwd, threadId: "stack-sibling", intentName: "sibling source", paths: ["sibling.txt"] });
    await fs.writeFile(path.join(cwd, "sibling.txt"), "sibling work\n");
    await fs.writeFile(path.join(cwd, "loose.txt"), "unclaimed work\n");
    return {};
  },
} satisfies GitTestFixtureSpec;

test("a started folder claims only its current files, leaving new files and folder removal to the owner", async (context) => {
  const fixture = await new GitTestFixtureCache().copy(SRC_BASE_FIXTURE);
  context.after(fixture.dispose);
  const controller = new WorkbenchGitCheckpointController();
  const registry = new GitArcRegistry(await WorkbenchGitRepository.open(fixture.root));
  const owner = { cwd: fixture.root, threadId: "folder-owner" };
  const sibling = { cwd: fixture.root, threadId: "folder-sibling" };

  const started = await controller.createAndStartPlan({ ...owner, intentName: "own src", paths: ["src"] });
  assert.deepEqual(started.scopePaths, ["src/one.test.ts"]);
  assert.deepEqual((await registry.find(owner))?.claimedPaths, ["src/one.test.ts"]);

  await controller.createAndStartPlan({ ...sibling, intentName: "add beside", paths: ["src/new.ts"] });
  assert.deepEqual((await registry.find(sibling))?.claimedPaths, ["src/new.ts"]);
  await assert.rejects(
    controller.editArcClaims({ ...sibling, inherit: true, addPaths: ["src/one.test.ts"] }),
    /overlap active sibling work/u,
    "files the folder held at activation stay exclusive",
  );

  const removed = await controller.editArcClaims({ ...owner, inherit: true, removePaths: ["src"] });
  assert.deepEqual(removed.scopePaths, []);
});

test("continuing an arc stored with a folder claim converts it to file claims", async (context) => {
  const fixture = await new GitTestFixtureCache().copy(SRC_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const head = await repository.currentHead();
  const legacyCommit = await repository.createCommitFromTree(await repository.resolveTree(head), head, [
    "workbench-git-checkpoint-v1",
    JSON.stringify({ amendedFrom: null, intentName: "legacy folder", kind: "arc", scopePaths: ["src"], version: 2 }),
    "",
  ].join("\n"));
  await repository.updateRef(`refs/worktree/workbench/threads/legacy-thread/checkpoints/legacy-${legacyCommit.slice(0, 7)}`, legacyCommit);
  const identity = { cwd: fixture.root, threadId: "legacy-thread" };
  const controller = new WorkbenchGitCheckpointController();
  await controller.startArc({ ...identity, checkpointCommit: legacyCommit });
  const registry = new GitArcRegistry(repository);
  assert.deepEqual((await registry.find(identity))?.claimedPaths, ["src"], "precondition: a stored folder claim");

  const continued = await controller.continueArc(identity);
  assert.deepEqual(continued.scopePaths, ["src/one.test.ts"]);
  assert.deepEqual((await registry.find(identity))?.claimedPaths, ["src/one.test.ts"]);
  assert.deepEqual((await controller.continueArc(identity)).scopePaths, ["src/one.test.ts"], "the converted arc stays consistent");
});

test("compare names claim drift between registry and checkpoint, and continuation repairs it", async (context) => {
  const fixture = await new GitTestFixtureCache().copyFresh(SRC_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const controller = new WorkbenchGitCheckpointController();
  const lifecycle = new GitArcLifecycleController();
  const registry = new GitArcRegistry(repository);
  const identity = { cwd: fixture.root, threadId: "mismatch-owner" };
  await controller.createAndStartPlan({ ...identity, intentName: "own source", paths: ["src/one.test.ts"] });
  const current = await registry.find(identity);
  assert.ok(current);
  await registry.set({
    ...current,
    activeClaimedPaths: ["other.ts"],
    claimedPaths: ["other.ts"],
  }, current.checkpointCommit);

  await assert.rejects(controller.compare(identity), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.match(error.message, /registry-only: other\.ts/u);
    assert.match(error.message, /checkpoint-only: src\/one\.test\.ts/u);
    assert.match(error.message, /git_arc_continue/u);
    return true;
  });

  await lifecycle.continue(identity);
  const repaired = await registry.find(identity);
  assert.deepEqual(repaired?.claimedPaths, ["other.ts", "src/one.test.ts"], "the checkpoint's lost claim comes back beside the live one");
  assert.ok(await controller.compare(identity));
});

test("strict addition reads only ownership before rejecting overlap and preserves claim mutation safeguards", async (context) => {
  const fixture = await new GitTestFixtureCache().copy(SRC_ARC_READY_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const controller = new WorkbenchGitCheckpointController();
  const lifecycle = new GitArcLifecycleController();
  const registry = new GitArcRegistry(repository);
  const identity = { cwd: fixture.root, threadId: "move-thread" };
  const before = await registry.read();
  const indexBefore = await repository.writeIndexTree();
  const selected = path.join(fixture.root, "src/one.test.ts");
  const selectedBefore = await fs.readFile(selected, "utf8");

  // Root resolution is outside this ownership-query budget; the Git reads remain real.
  context.mock.method(WorkbenchGitRepository, "open", async () => repository);
  let gitCalls = 0;
  const run = repository.run.bind(repository);
  const runWithInput = repository.runWithInput.bind(repository);
  const runBufferWithInput = repository.runBufferWithInput.bind(repository);
  context.mock.method(repository, "run", (...args: Parameters<typeof run>) => {
    gitCalls++;
    return run(...args);
  });
  context.mock.method(repository, "runWithInput", (...args: Parameters<typeof runWithInput>) => {
    gitCalls++;
    return runWithInput(...args);
  });
  context.mock.method(repository, "runBufferWithInput", (...args: Parameters<typeof runBufferWithInput>) => {
    gitCalls++;
    return runBufferWithInput(...args);
  });

  await assert.rejects(controller.addToArc({ ...identity, paths: ["src/one.test.ts"] }), /already covered/u);
  assert.ok(gitCalls <= 1, `rejecting an owned path needed ${gitCalls} Git queries after root resolution`);
  assert.equal((await registry.read()).blob, before.blob);

  const added = await controller.addToArc({ ...identity, paths: ["other"] });
  assert.deepEqual(added.scopePaths, ["other", "src/one.test.ts"]);
  assert.deepEqual((await registry.find(identity))?.claimedPaths, ["other", "src/one.test.ts"]);
  const unchanged = await lifecycle.claims({ ...identity, inherit: true, addPaths: ["src"] });
  assert.equal(unchanged.unchanged, true);
  assert.deepEqual(unchanged.scopePaths, ["other", "src/one.test.ts"]);

  const dirty = path.join(fixture.root, "dirty.txt");
  await fs.writeFile(dirty, "unclaimed work\n", "utf8");
  const beforeDirty = await registry.read();
  await assert.rejects(controller.addToArc({ ...identity, paths: ["dirty.txt"] }), GitCheckpointDirtyPathsError);
  assert.equal((await registry.read()).blob, beforeDirty.blob);
  assert.equal(await repository.writeIndexTree(), indexBefore);
  assert.equal(await fs.readFile(selected, "utf8"), selectedBefore);
  assert.equal(await fs.readFile(dirty, "utf8"), "unclaimed work\n");
});

test("claim edits answer accepted proposals from the outcome the previous edit left, not by walking the lineage", async (context) => {
  const fixture = await new GitTestFixtureCache().copyFresh(LONG_LINEAGE_FIXTURE);
  context.after(fixture.dispose);
  const controller = new WorkbenchGitCheckpointController();
  const owner = { cwd: fixture.root, threadId: "long-lineage" };
  const outcomeReads = context.mock.method(GitCheckpointStore.prototype, "readOutcome");
  const edited = await controller.editArcClaims({ ...owner, inherit: true, addPaths: ["e.txt"] });
  assert.deepEqual(edited.addedClaims, ["e.txt"]);
  // The current checkpoint, then the one whose outcome the previous edit left; walking further means the marker failed.
  assert.ok(outcomeReads.mock.callCount() <= 2, `the edit read ${outcomeReads.mock.callCount()} lineage outcomes`);
});

test("a selected ref behind a pruned lineage step is rejected as not leading to the lifecycle", async (context) => {
  const fixture = await new GitTestFixtureCache().copyFresh(LONG_LINEAGE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const owner = { cwd: fixture.root, threadId: "long-lineage" };
  const store = new GitCheckpointStore(repository);
  const current = await new GitArcRegistry(repository).find(owner);
  assert.ok(current);
  const lineage = [await store.readCheckpoint(owner.threadId, current.checkpointCommit)];
  while (lineage.at(-1)!.metadata?.amendedFrom) lineage.push(await store.readCheckpoint(owner.threadId, lineage.at(-1)!.metadata!.amendedFrom!));
  const pruned = lineage[2]!;
  await repository.updateRefs([], [{ ref: pruned.checkpointRef, oldValue: pruned.checkpointCommit }]);

  await assert.rejects(
    new GitArcLifecycleController().continue({ ...owner, checkpointCommit: lineage.at(-1)!.checkpointCommit }),
    (error: unknown) => error instanceof GitArcRejectionError && error.rejection.reason === "wrongLifecycleRef",
  );
});

test("ordinary additions reactivate owned baseline guards without admitting unrelated or sibling dirt", async (context) => {
  const fixture = await new GitTestFixtureCache().copyFresh(SEALED_WITH_SIBLING_DIRT_FIXTURE);
  context.after(fixture.dispose);
  const controller = new WorkbenchGitCheckpointController();
  const owner = { cwd: fixture.root, threadId: "stack-owner" };
  assert.deepEqual((await controller.readScope(owner))?.claimedPaths, []);

  const registry = new GitArcRegistry(await WorkbenchGitRepository.open(fixture.root));
  const before = await registry.read();
  await assert.rejects(
    controller.editArcClaims({ ...owner, inherit: true, addPaths: ["src/one.test.ts", "loose.txt"] }),
    GitCheckpointDirtyPathsError,
  );
  await assert.rejects(
    controller.editArcClaims({ ...owner, inherit: true, addPaths: ["src/one.test.ts", "sibling.txt"] }),
    /overlap active sibling work/u,
  );
  assert.deepEqual(await registry.read(), before);
  const added = await controller.editArcClaims({ ...owner, inherit: true, addPaths: ["src/one.test.ts"] });
  assert.deepEqual(added.addedClaims, ["src/one.test.ts"]);
  assert.deepEqual((await controller.readScope(owner))?.claimedPaths, ["src/one.test.ts"]);
  assert.deepEqual((await controller.compare(owner)).changes, []);
  assert.equal(await fs.readFile(path.join(fixture.root, "src/one.test.ts"), "utf8"), "sealed source\n");
});
