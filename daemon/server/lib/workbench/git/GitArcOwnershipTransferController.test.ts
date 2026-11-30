/*
 * Exports: none. Protect whole adoption and selected release across live and saved work.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import type { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import GitArcClaimLossStore from "./GitArcClaimLossStore";
import GitArcRegistry, { type GitArcCollisionError } from "./GitArcRegistry";
import GitTestFixtureCache from "./GitTestFixtureCache";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";

const fixtures = new GitTestFixtureCache();
const ORDERING_FIXTURE = {
  commits: [{
    files: {
      "README.md": "read me\n",
      "one.txt": "one\n",
      "two.txt": "two\n",
    },
    message: "base",
  }],
  name: "claim-transfer-ordering",
};
type AdoptionOwner = WorkbenchGitCheckpointController & {
  adoptArc(input: {
    cwd: string;
    selectedPaths?: string[];
    threadId: string;
    source: { harness: "codex"; threadId: string };
    transferStash?: boolean;
    discardStash?: boolean;
  }): Promise<object>;
};

async function start(controller: WorkbenchGitCheckpointController, cwd: string, threadId: string, paths: string[]) {
  return await controller.createAndStartPlan({ cwd, threadId, paths, intentName: "change files" });
}

test("whole-source adoption keeps caller claims, pending proposals and source dirty work without changing files", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  await start(controller, cwd, "parent", ["one.txt"]);
  await start(controller, cwd, "child", ["two.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "parent proposed\n");
  await fs.writeFile(path.join(cwd, "two.txt"), "child change\n");
  const proposal = await controller.createProposal({ cwd, description: "", threadId: "parent", title: "parent work" });
  const childProposal = await controller.createProposal({ cwd, description: "", threadId: "child", title: "child work" });
  assert.equal(typeof controller.adoptArc, "function", "the Git owner must support whole-source adoption");
  await assert.rejects(controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" }, transferStash: true,
  }), /stash|saved work|nothing/i);
  const adopted = await controller.adoptArc({ cwd, threadId: "parent", source: { threadId: "child" } }) as {
    invalidatedProposals: Array<{ proposalId: string }>;
  };
  assert.deepEqual(adopted.invalidatedProposals.map(({ proposalId }) => proposalId), [childProposal.proposalId],
    "a source that may be stopped can't rescind, so whole-source adoption reports its proposals instead of rejecting");
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).pending.map(({ proposalId }) => proposalId),
    [proposal.proposalId], "adoption leaves the caller's proposed snapshot committable");
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths, ["one.txt", "two.txt"]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "child" }))?.claimedPaths ?? [], []);
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "child change\n");
  assert.ok((await controller.compare({ cwd, threadId: "parent" })).changes.some(change => change.path === "two.txt"));
});

test("adoption followed by continuation ignores claim serialisation order", async context => {
  const fixture = await fixtures.copyFresh(ORDERING_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  await start(controller, cwd, "parent", ["one.txt"]);
  await start(controller, cwd, "child", ["README.md"]);

  await controller.adoptArc({
    cwd,
    selectedPaths: ["README.md"],
    source: { threadId: "child" },
    threadId: "parent",
  });

  assert.equal((await controller.continueArc({ cwd, threadId: "parent" })).unchanged, true);
  const extended = await controller.editArcClaims({
    addPaths: ["two.txt"],
    cwd,
    inherit: true,
    threadId: "parent",
  });
  assert.deepEqual(extended.addedClaims, ["two.txt"]);
});

test("adopted stash coexists with caller claims and restores without losing caller changes", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  await start(controller, cwd, "parent", ["one.txt"]);
  await start(controller, cwd, "child", ["two.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "parent change\n");
  const parentLoss = new GitArcClaimLossStore(await WorkbenchGitRepository.open(cwd));
  const boundary = await parentLoss.prepare({ threadId: "parent" }, ["one.txt"]);
  await (await WorkbenchGitRepository.open(cwd)).updateRefs([boundary]);
  await fs.writeFile(path.join(cwd, "two.txt"), "saved child change\n");
  await controller.stashArc({ cwd, threadId: "child" });
  const repository = await WorkbenchGitRepository.open(cwd);
  const registry = new GitArcRegistry(repository);
  const losses = new GitArcClaimLossStore(repository);
  const frozen = await losses.read({ threadId: "child" });
  assert.equal((await registry.find({ threadId: "child" }))?.phase, "stashed",
    "ordinary stash ownership must retain its existing registry phase");
  assert.ok(frozen?.frozen, "ordinary stash work must keep its frozen claim-loss snapshot");
  assert.equal(typeof controller.adoptArc, "function", "the Git owner must support stash adoption");
  await controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" }, transferStash: true,
  });
  assert.equal((await parentLoss.read({ threadId: "parent" }))?.commit, boundary.newValue,
    "the caller's earlier recovery boundary stays intact during adoption");
  assert.equal(await repository.readRef("refs/worktree/workbench/threads/parent/arc-stash"), frozen!.commit,
    "adoption must reuse the frozen Git object under the caller's separate stash address");
  assert.equal(await losses.read({ threadId: "child" }), null,
    "the transferred source no longer owns its frozen snapshot");
  const status = await controller.readStatus({ cwd, threadId: "parent" });
  assert.deepEqual(status.dirtyClaims, ["one.txt"]);
  assert.deepEqual(status.stashedClaims, ["two.txt"]);
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "two\n");
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, []);
  await controller.unstashArc({ cwd, threadId: "parent" });
  assert.equal((await parentLoss.read({ threadId: "parent" }))?.commit, boundary.newValue,
    "restoring adopted work must not overwrite an earlier recovery boundary");
  // The restored checkpoint carries its own evidence, so the unrelated earlier boundary cannot break status.
  const restored = await controller.readStatus({ cwd, threadId: "parent" });
  assert.deepEqual(restored.dirtyClaims, ["one.txt", "two.txt"]);
  assert.deepEqual([restored.recovery, restored.unavailableRecovery], [[], []]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths, ["one.txt", "two.txt"]);
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "parent change\n");
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "saved child change\n");
});

test("stash ownership can be declined, adopted alone, and returned onto inherited stack layers", async context => {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;

  await start(controller, cwd, "child", ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "child saved\n");
  await controller.stashArc({ cwd, threadId: "child" });
  await start(controller, cwd, "donor", ["two.txt"]);
  await controller.adoptArc({
    cwd, threadId: "child", source: { threadId: "donor" },
  });

  await assert.rejects(controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" },
  }), /transferStash|saved stash|stash.*explicit/i);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, ["one.txt"]);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).cleanClaims, ["two.txt"]);
  await controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" }, transferStash: false,
  });

  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).cleanClaims, ["two.txt"]);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, []);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, ["one.txt"]);
  await controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" }, transferStash: true,
  });
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, ["one.txt"]);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, []);

  await (await controller.prepareReleaseToChild({
    cwd,
    threadId: "stacker",
    source: { threadId: "parent" },
    selectedPaths: ["two.txt"],
    transferStash: false,
  })).apply();
  await fs.writeFile(path.join(cwd, "two.txt"), "stacked work\n");
  await controller.createProposal({ cwd, description: "", threadId: "stacker", title: "stacked work" });
  await controller.stackArc({ cwd, threadId: "stacker", title: "stacked layer" });
  await (await controller.prepareReleaseToChild({
    cwd,
    threadId: "child",
    source: { threadId: "stacker" },
    selectedPaths: ["two.txt"],
  })).apply();
  const registry = new GitArcRegistry(await WorkbenchGitRepository.open(cwd));
  const inheritedTip = (await registry.find({ threadId: "child" }))?.stackTip;
  assert.ok(inheritedTip);

  await (await controller.prepareReleaseToChild({
    cwd,
    threadId: "child",
    source: { threadId: "parent" },
    selectedPaths: [],
    transferStash: true,
  })).apply();

  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).cleanClaims, []);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, []);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, ["one.txt"]);
  assert.equal((await registry.find({ threadId: "child" }))?.stackTip, inheritedTip);
});

test("discarding adoption deletes only the source stash, even beside the caller's pending stack layers", async context => {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  const child = { threadId: "child" };
  await start(controller, cwd, "parent", ["README.md"]);
  await fs.writeFile(path.join(cwd, "README.md"), "parent stacked\n");
  await controller.createProposal({ cwd, description: "", threadId: "parent", title: "parent work" });
  await controller.stackArc({ cwd, threadId: "parent", title: "parent layer" });
  await start(controller, cwd, "child", ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "child saved\n");
  await controller.stashArc({ cwd, threadId: "child" });
  const repository = await WorkbenchGitRepository.open(cwd);
  const registry = new GitArcRegistry(repository);
  const parentTip = (await registry.find({ threadId: "parent" }))?.stackTip;
  assert.ok(parentTip);

  await assert.rejects(controller.adoptArc({ cwd, threadId: "parent", source: child, transferStash: true }), /pending stack/i);
  await assert.rejects(controller.adoptArc({ cwd, threadId: "parent", source: child, discardStash: true, transferStash: false }), /either/i);
  await controller.adoptArc({ cwd, threadId: "parent", source: child, discardStash: true });

  assert.equal(await new GitArcClaimLossStore(repository).read(child), null, "the frozen source stash is deleted");
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, []);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, []);
  assert.equal((await registry.find({ threadId: "parent" }))?.stackTip, parentTip, "the caller's layers are untouched");
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "one\n", "discard never rewrites the worktree");
  await assert.rejects(controller.adoptArc({ cwd, threadId: "parent", source: child, discardStash: true }), /no saved stash|owns no/i);
});

test("discarding adoption moves live source claims and deletes its saved stash slot together", async context => {
  const fixture = await fixtures.copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  await start(controller, cwd, "child", ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "child saved\n");
  await controller.stashArc({ cwd, threadId: "child" });
  await start(controller, cwd, "donor", ["two.txt"]);
  await controller.adoptArc({ cwd, threadId: "child", source: { threadId: "donor" } });
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, ["one.txt"]);

  await controller.adoptArc({ cwd, threadId: "parent", source: { threadId: "child" }, discardStash: true });

  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).cleanClaims, ["two.txt"]);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, []);
  const childStatus = await controller.readStatus({ cwd, threadId: "child" });
  assert.deepEqual([childStatus.stashedClaims, childStatus.cleanClaims], [[], []]);
  const childEntry = await new GitArcRegistry(await WorkbenchGitRepository.open(cwd)).find({ threadId: "child" });
  assert.equal(childEntry?.savedStash ?? null, null);
});

test("an existing caller stash rejects adoption without transferring source claims or saved work", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  for (const [threadId, file] of [["parent", "one.txt"], ["child", "two.txt"]]) {
    await start(controller, cwd, threadId!, [file!]);
    await fs.writeFile(path.join(cwd, file!), `${threadId} saved\n`);
    await controller.stashArc({ cwd, threadId: threadId! });
  }
  assert.equal(typeof controller.adoptArc, "function", "the Git owner must reject unsafe stash adoption");
  await assert.rejects(controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" }, transferStash: true,
  }), /stash/i);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, ["one.txt"]);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, ["two.txt"]);
});

test("a caller's ordinary stash survives adoption of live child claims", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const repository = await WorkbenchGitRepository.open(cwd);
  const losses = new GitArcClaimLossStore(repository);
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  await start(controller, cwd, "parent", ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "parent saved\n");
  await controller.stashArc({ cwd, threadId: "parent" });
  const frozen = await losses.read({ threadId: "parent" });
  assert.ok(frozen?.frozen);
  await start(controller, cwd, "child", ["two.txt"]);
  await fs.writeFile(path.join(cwd, "two.txt"), "child live\n");
  const adopted = await controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" },
  }) as { stashedPaths: string[] };
  assert.deepEqual(adopted.stashedPaths, ["one.txt"]);
  assert.equal(await repository.readRef("refs/worktree/workbench/threads/parent/arc-stash"), frozen.commit);
  assert.equal(await losses.read({ threadId: "parent" }), null);
  const saved = await controller.readStatus({ cwd, threadId: "parent" });
  assert.deepEqual(saved.dirtyClaims, ["two.txt"]);
  assert.deepEqual(saved.stashedClaims, ["one.txt"]);
  const proposal = await controller.createProposal({ cwd, description: "", threadId: "parent", title: "live work" });
  await controller.unstashArc({ cwd, threadId: "parent" });
  // Unstash only writes disjoint saved paths, so the live proposal's snapshot stays committable.
  assert.equal((await controller.getProposal({
    cwd, includeNewer: false, proposalId: proposal.proposalId, threadId: "parent",
  })).status, "proposed");
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths, ["one.txt", "two.txt"]);
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "parent saved\n");
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "child live\n");
});

test("selected release returns dirty claims to a resolved child without exposing the parent's remainder", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "child", ["one.txt"]);
  await controller.releaseArc({ cwd, threadId: "child", disown: false });
  await start(controller, cwd, "parent", ["one.txt", "two.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "child receives this dirty work\n");
  await fs.writeFile(path.join(cwd, "two.txt"), "parent keeps this dirty work\n");
  const moved = await controller.createProposal({ cwd, description: "", paths: ["one.txt"], threadId: "parent", title: "moved" });
  const kept = await controller.createProposal({ cwd, description: "", paths: ["two.txt"], threadId: "parent", title: "kept" });
  const repository = await WorkbenchGitRepository.open(cwd);
  const index = await repository.writeIndexTree();
  const selection = { cwd, threadId: "child", source: { threadId: "parent" }, selectedPaths: ["one.txt"] };
  await assert.rejects(controller.prepareReleaseToChild(selection), (error: GitArcRejectionError) => {
    assert.deepEqual(error.rejection, { reason: "pathsInPendingProposal", paths: ["one.txt"] });
    assert.ok(error.message.includes(moved.proposalId), "the diagnostic names the proposal to stack or rescind");
    return true;
  });
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).pending.map(({ proposalId }) => proposalId),
    [moved.proposalId, kept.proposalId], "a rejected transfer leaves every proposal pending");
  await controller.rescindProposal({ cwd, proposalId: moved.proposalId, threadId: "parent" });
  await assert.rejects(controller.prepareReleaseToChild(selection), (error: GitArcRejectionError) => {
    assert.deepEqual(error.rejection, { reason: "dirtyTransfer", paths: ["one.txt"] }, "changed files never move without an explicit choice");
    return true;
  });
  const released = await (await controller.prepareReleaseToChild({ ...selection, transferDirty: true })).apply();
  assert.deepEqual(released.releasedClaims, ["one.txt"]);
  assert.deepEqual(released.invalidatedProposals, [], "a rescinded proposal no longer guards its files");
  const parentStatus = await controller.readStatus({ cwd, threadId: "parent" });
  assert.deepEqual(parentStatus.pending.map(({ proposalId }) => proposalId), [kept.proposalId]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths, ["two.txt"]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "child" }))?.claimedPaths, ["one.txt"]);
  assert.deepEqual((await controller.compare({ cwd, threadId: "parent" })).changes.map(change => change.path), ["two.txt"]);
  assert.deepEqual((await controller.compare({ cwd, threadId: "child" })).changes.map(change => change.path), ["one.txt"]);
  assert.equal(await repository.writeIndexTree(), index);
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "child receives this dirty work\n");
  await controller.stackArc({ cwd, threadId: "parent", title: "parent layer" });
  await controller.stashArc({ cwd, threadId: "child" });
  await assert.rejects((controller as AdoptionOwner).adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" }, transferStash: true,
  }), /pending stack|stack/i);
  assert.equal((await controller.listLifecycleStates({ cwd }))
    .find(state => state.threadId === "parent")?.stackLayers?.length, 1);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, ["one.txt"]);
});

test("selected release preserves the child's ordinary stash under its side address", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "child", ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "child saved\n");
  await controller.stashArc({ cwd, threadId: "child" });
  const repository = await WorkbenchGitRepository.open(cwd);
  const losses = new GitArcClaimLossStore(repository);
  const frozen = await losses.read({ threadId: "child" });
  await start(controller, cwd, "parent", ["two.txt"]);
  await fs.writeFile(path.join(cwd, "two.txt"), "parent gives this\n");
  await (await controller.prepareReleaseToChild({
    cwd, threadId: "child", source: { threadId: "parent" },
    selectedPaths: ["two.txt"], transferStash: false, transferDirty: true,
  })).apply();
  assert.equal(await repository.readRef("refs/worktree/workbench/threads/child/arc-stash"), frozen?.commit);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, ["one.txt"]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "child" }))?.claimedPaths, ["two.txt"]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths ?? [], []);
});

test("returning adopted live claims leaves the parent's saved stash with the parent", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "parent", ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "parent saved\n");
  await controller.stashArc({ cwd, threadId: "parent" });
  await start(controller, cwd, "child", ["two.txt"]);
  await controller.adoptArc({ cwd, threadId: "parent", source: { threadId: "child" } });
  const repository = await WorkbenchGitRepository.open(cwd);
  const savedRef = "refs/worktree/workbench/threads/parent/arc-stash";
  const savedCommit = await repository.readRef(savedRef);
  await fs.writeFile(path.join(cwd, "two.txt"), "returned dirty work\n");
  await (await controller.prepareReleaseToChild({
    cwd, threadId: "child", source: { threadId: "parent" },
    selectedPaths: ["two.txt"], transferStash: false, transferDirty: true,
  })).apply();
  assert.equal(await repository.readRef(savedRef), savedCommit);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, ["one.txt"]);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).dirtyClaims, ["two.txt"]);
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "returned dirty work\n");
});

test("selected release keeps a parent's inactive plan while narrowing its retained claims", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "parent", ["one.txt", "two.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "one retained\n");
  await fs.writeFile(path.join(cwd, "two.txt"), "two retained\n");
  await controller.editPlanClaims({
    cwd, threadId: "parent", inherit: true,
    addPaths: [], removePaths: [], adoptPaths: [],
  });
  const result = await (await controller.prepareReleaseToChild({
    cwd, threadId: "child", source: { threadId: "parent" }, selectedPaths: ["one.txt"], transferDirty: true,
  })).apply();
  assert.deepEqual(result.plannedPaths, ["one.txt", "two.txt"]);
  const parent = await controller.readScope({ cwd, threadId: "parent" });
  assert.equal(parent?.phase, "plan");
  assert.deepEqual(parent?.plannedPaths, ["one.txt", "two.txt"]);
  assert.deepEqual(parent?.claimedPaths, ["two.txt"]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "child" }))?.claimedPaths, ["one.txt"]);
});

test("selected release rejects unowned paths and widens a child plan that lacks the incoming claims", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "parent", ["two.txt"]);
  const input = {
    cwd, threadId: "child", source: { threadId: "parent" }, selectedPaths: ["one.txt", "two.txt"],
  };
  await assert.rejects(controller.prepareReleaseToChild(input), (error: GitArcRejectionError) => {
    assert.deepEqual(error.rejection, { reason: "unclaimedRemoval", paths: ["one.txt"] });
    assert.match(error.message, /one\.txt/u);
    assert.doesNotMatch(error.message, /two\.txt/u);
    return true;
  });
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths, ["two.txt"]);
  await controller.editPlanClaims({
    cwd, threadId: "child", inherit: false, intentName: "other work",
    addPaths: ["one.txt"], removePaths: [], adoptPaths: [],
  });
  await (await controller.prepareReleaseToChild({ ...input, selectedPaths: ["two.txt"] })).apply();
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths ?? [], []);
  const child = await controller.readScope({ cwd, threadId: "child" });
  assert.deepEqual([child?.phase, child?.plannedPaths, child?.claimedPaths], ["plan", ["one.txt", "two.txt"], ["two.txt"]]);
  await controller.startArc({ cwd, threadId: "child" });
  assert.deepEqual((await controller.readScope({ cwd, threadId: "child" }))?.claimedPaths, ["one.txt", "two.txt"]);
});

test("a child's inherited baseline guard outside its republished plan does not block later releases", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "parent", ["one.txt", "two.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "parent sealed\n");
  await controller.createProposal({ cwd, description: "", threadId: "parent", title: "parent work", paths: ["one.txt"] });
  await controller.stackArc({ cwd, threadId: "parent", title: "parent layer" });
  await planChild(controller, cwd, ["one.txt"]);
  await releaseFromPlan(controller, cwd);
  await planChild(controller, cwd, ["two.txt"]);

  const released = await (await controller.prepareReleaseToChild({
    cwd, threadId: "child", source: PLAN_SOURCE, selectedPaths: ["two.txt"], transferDirty: true,
  })).apply();

  assert.deepEqual(released.releasedClaims, ["two.txt"]);
  await controller.startArc({ cwd, threadId: "child" });
  const child = await controller.readStatus({ cwd, threadId: "child" });
  assert.deepEqual([child.cleanClaims, child.baselineClaims], [["two.txt"], ["one.txt"]]);
  await assert.rejects(start(controller, cwd, "other", ["one.txt"]), (error: Error) => {
    assert.equal(error.name, "GitArcCollisionError", `the inherited guard still protects unlanded sealed content: ${error.message}`);
    return true;
  });
});

const PLAN_SOURCE = { threadId: "parent" };

async function planChild(controller: WorkbenchGitCheckpointController, cwd: string, addPaths: string[]) {
  await controller.editPlanClaims({ cwd, threadId: "child", inherit: false, intentName: "child work", addPaths, removePaths: [], adoptPaths: [] });
}

async function releaseFromPlan(controller: WorkbenchGitCheckpointController, cwd: string, planEdit = { addPaths: [] as string[], removePaths: [] as string[] }) {
  const resolved = await controller.resolvePlanTransfer({ cwd, threadId: "child", source: PLAN_SOURCE, ...planEdit });
  assert.ok(resolved, "the child has an inactive plan");
  return await (await controller.prepareReleaseToChild({
    cwd, threadId: "child", source: PLAN_SOURCE, selectedPaths: resolved.selectedPaths, planEdit, transferDirty: true,
  })).apply();
}

test("a plan-selected release keeps the releaser's changed files when told to, moving only clean claims", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "parent", ["one.txt", "two.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "adopted half-done work\n");
  await planChild(controller, cwd, ["one.txt", "two.txt"]);
  const resolved = await controller.resolvePlanTransfer({ cwd, threadId: "child", source: PLAN_SOURCE, addPaths: [], removePaths: [] });
  assert.ok(resolved);
  const release = { cwd, threadId: "child", source: PLAN_SOURCE, selectedPaths: resolved.selectedPaths };

  await assert.rejects(controller.prepareReleaseToChild(release), (error: GitArcRejectionError) => {
    assert.deepEqual(error.rejection, { reason: "dirtyTransfer", paths: ["one.txt"] });
    return true;
  });
  const released = await (await controller.prepareReleaseToChild({ ...release, transferDirty: false })).apply();

  assert.deepEqual(released.releasedClaims, ["two.txt"]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths, ["one.txt"]);
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "adopted half-done work\n");
});

test("plan-selected release widens the plan without refreshing the baselines of paths already in it", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "parent", ["one.txt", "two.txt"]);
  await planChild(controller, cwd, ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "edited after the child planned\n");
  await fs.writeFile(path.join(cwd, "two.txt"), "handed over dirty\n");

  const released = await releaseFromPlan(controller, cwd, { addPaths: ["two.txt"], removePaths: [] });

  assert.deepEqual(released.releasedClaims, ["one.txt", "two.txt"]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths ?? [], []);
  const child = await controller.readScope({ cwd, threadId: "child" });
  assert.deepEqual([child?.phase, child?.plannedPaths, child?.claimedPaths], ["plan", ["one.txt", "two.txt"], ["one.txt", "two.txt"]]);
  await assert.rejects(controller.startArc({ cwd, threadId: "child" }), (error: { details?: { snapshotDrift?: string[] } }) => {
    assert.deepEqual(error.details?.snapshotDrift, ["one.txt"], "old paths keep reporting drift while the added path snapshots current content");
    return true;
  });
});

test("plan-selected release narrows the plan so the child starts, carving files from planned folders and rejecting bad edits", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "parent", ["nested/keep.txt", "nested/move.txt", "one.txt", "two.txt"]);
  await fs.mkdir(path.join(cwd, "nested"));
  await fs.writeFile(path.join(cwd, "nested/keep.txt"), "parent keeps\n");
  await fs.writeFile(path.join(cwd, "nested/move.txt"), "child takes\n");
  await planChild(controller, cwd, ["nested", "two.txt"]);

  const edit = { cwd, threadId: "child", source: PLAN_SOURCE };
  assert.deepEqual(await controller.resolvePlanTransfer({ ...edit, threadId: "no-plan", addPaths: [], removePaths: [] }), null);
  await assert.rejects(controller.resolvePlanTransfer({ ...edit, threadId: "no-plan", addPaths: ["one.txt"], removePaths: [] }), /inactive/i);
  await assert.rejects(controller.resolvePlanTransfer({ ...edit, addPaths: ["missing.txt"], removePaths: [] }), /own/i);
  await assert.rejects(controller.resolvePlanTransfer({ ...edit, addPaths: [], removePaths: ["missing.txt"] }), /Removed paths/);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "child" }))?.plannedPaths, ["nested", "two.txt"]);

  const released = await releaseFromPlan(controller, cwd, { addPaths: [], removePaths: ["nested/keep.txt"] });

  assert.deepEqual(released.releasedClaims, ["nested/move.txt", "two.txt"]);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths, ["nested/keep.txt", "one.txt"]);
  await controller.startArc({ cwd, threadId: "child" });
  const child = await controller.readScope({ cwd, threadId: "child" });
  assert.deepEqual([child?.phase, child?.claimedPaths], ["active", ["nested/move.txt", "two.txt"]]);
});

test("stacking keeps a parent's proposal committable through a plan-selected release its transfer would otherwise reject", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await start(controller, cwd, "parent", ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "parent proposed\n");
  const proposal = await controller.createProposal({ cwd, description: "", threadId: "parent", title: "parent work" });
  await planChild(controller, cwd, ["one.txt"]);

  await assert.rejects(releaseFromPlan(controller, cwd), /pending proposal/i);
  assert.deepEqual((await controller.readScope({ cwd, threadId: "parent" }))?.claimedPaths, ["one.txt"]);

  await controller.stackArc({ cwd, threadId: "parent", title: "parent layer" });
  const released = await releaseFromPlan(controller, cwd);
  assert.deepEqual([released.releasedClaims, released.invalidatedProposals], [["one.txt"], []]);
  const parent = await controller.readStatus({ cwd, threadId: "parent" });
  assert.equal(parent.unavailable, undefined);
  assert.ok(JSON.stringify(parent.stacked).includes(proposal.proposalId), "the sealed proposal survives on the parent");
  await controller.editPlanClaims({
    cwd, threadId: "child", inherit: true, addPaths: [], removePaths: [], adoptPaths: [], stackParentThreadId: "parent",
  });
  await assert.rejects(start(controller, cwd, "other", ["one.txt"]), (error: Error) => {
    assert.equal(error.name, "GitArcCollisionError", `republishing keeps the transferred claim guarding unlanded sealed content: ${error.message}`);
    assert.deepEqual((error as GitArcCollisionError).collisions.map(({ entry }) => entry.threadId), ["child"]);
    return true;
  });
  await controller.startArc({ cwd, threadId: "child" });
  assert.deepEqual((await controller.readScope({ cwd, threadId: "child" }))?.claimedPaths, ["one.txt"]);
  const inherited = await controller.readStatus({ cwd, threadId: "child" });
  assert.deepEqual([inherited.dirtyClaims, inherited.cleanClaims, inherited.stackedClaims], [[], [], ["one.txt"]],
    "sealed parent content the child inherits is its baseline, not its work, and its claim guards that unlanded content");
  await fs.writeFile(path.join(cwd, "one.txt"), "child edit\n");
  const edited = await controller.readStatus({ cwd, threadId: "child" });
  assert.deepEqual([edited.dirtyClaims, edited.cleanClaims], [["one.txt"], []]);
});
