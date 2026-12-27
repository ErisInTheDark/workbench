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
import GitCheckpointStore from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import GitTestFixtureCache, { type GitTestFixtureSpec } from "./GitTestFixtureCache";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";
import { assertGitArcConsistent } from "./WorkbenchGitTestFixtures";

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
/** `parent` claims both files and has sealed one proposal of one.txt as "sealed work\n". */
const SEALED_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "claim-transfer-sealed",
  prepare: async ({ repositoryRoot: cwd }) => {
    const controller = new WorkbenchGitCheckpointController();
    await start(controller, cwd, "parent", ["one.txt", "two.txt"]);
    await fs.writeFile(path.join(cwd, "one.txt"), "sealed work\n");
    await controller.createProposal({ cwd, threadId: "parent", paths: ["one.txt"], description: "", title: "sealed work" });
    await controller.stackArc({ cwd, threadId: "parent", title: "layer" });
    return {};
  },
} satisfies GitTestFixtureSpec;
/** `parent` claims both files and has sealed "lower" (one.txt) then "upper" (two.txt) as separate layers. */
const TWO_LAYERS_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "claim-transfer-two-layers",
  prepare: async ({ repositoryRoot: cwd }) => {
    const controller = new WorkbenchGitCheckpointController();
    const parent = { cwd, threadId: "parent" };
    await start(controller, cwd, parent.threadId, ["one.txt", "two.txt"]);
    await fs.writeFile(path.join(cwd, "one.txt"), "lower\n");
    const lower = await controller.createProposal({ ...parent, paths: ["one.txt"], description: "", title: "lower" });
    const { stackTip: lowerTip } = await controller.stackArc({ ...parent, title: "lower layer" });
    await fs.writeFile(path.join(cwd, "two.txt"), "upper\n");
    const upper = await controller.createProposal({ ...parent, paths: ["two.txt"], description: "", title: "upper" });
    await controller.stackArc({ ...parent, title: "upper layer" });
    return { lower: lower.proposalId, lowerTip, upper: upper.proposalId };
  },
} satisfies GitTestFixtureSpec<{ lower: string; lowerTip: string | null; upper: string }>;
/** `child` saved one.txt as "child saved\n" in its stash. */
const CHILD_STASHED_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "claim-transfer-child-stashed",
  prepare: async ({ repositoryRoot: cwd }) => {
    await stashChildWork(new WorkbenchGitCheckpointController(), cwd);
    return {};
  },
} satisfies GitTestFixtureSpec;
/** As CHILD_STASHED_FIXTURE, and `child` then adopted `donor`'s clean claim on two.txt. */
const CHILD_STASHED_WITH_DONOR_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "claim-transfer-child-stashed-with-donor",
  prepare: async ({ repositoryRoot: cwd }) => {
    const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
    await stashChildWork(controller, cwd);
    await start(controller, cwd, "donor", ["two.txt"]);
    await controller.adoptArc({ cwd, threadId: "child", source: { threadId: "donor" } });
    return {};
  },
} satisfies GitTestFixtureSpec;
/** `parent` sealed README.md as "parent stacked\n" in "parent layer", then CHILD_STASHED_FIXTURE's stash. */
const PARENT_SEALED_CHILD_STASHED_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "claim-transfer-parent-sealed-child-stashed",
  prepare: async ({ repositoryRoot: cwd }) => {
    const controller = new WorkbenchGitCheckpointController();
    await start(controller, cwd, "parent", ["README.md"]);
    await fs.writeFile(path.join(cwd, "README.md"), "parent stacked\n");
    await controller.createProposal({ cwd, description: "", threadId: "parent", title: "parent work" });
    await controller.stackArc({ cwd, threadId: "parent", title: "parent layer" });
    await stashChildWork(controller, cwd);
    return {};
  },
} satisfies GitTestFixtureSpec;
/** `child` resolved after releasing one.txt; `parent` then proposed dirty one.txt ("moved") and two.txt ("kept") apart. */
const RESOLVED_CHILD_PARENT_PROPOSED_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "claim-transfer-resolved-child-parent-proposed",
  prepare: async ({ repositoryRoot: cwd }) => {
    const controller = new WorkbenchGitCheckpointController();
    await start(controller, cwd, "child", ["one.txt"]);
    await controller.releaseArc({ cwd, threadId: "child", disown: false });
    await start(controller, cwd, "parent", ["one.txt", "two.txt"]);
    await fs.writeFile(path.join(cwd, "one.txt"), "child receives this dirty work\n");
    await fs.writeFile(path.join(cwd, "two.txt"), "parent keeps this dirty work\n");
    const moved = await controller.createProposal({ cwd, description: "", paths: ["one.txt"], threadId: "parent", title: "moved" });
    const kept = await controller.createProposal({ cwd, description: "", paths: ["two.txt"], threadId: "parent", title: "kept" });
    return { kept: { proposalId: kept.proposalId }, moved: { proposalId: moved.proposalId } };
  },
} satisfies GitTestFixtureSpec<{ kept: { proposalId: string }; moved: { proposalId: string } }>;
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

/** A thread's clean and stashed claims from one status read. */
async function claimsOf(controller: WorkbenchGitCheckpointController, cwd: string, threadId: string) {
  const { cleanClaims, stashedClaims } = await controller.readStatus({ cwd, threadId });
  return { cleanClaims, stashedClaims };
}

async function stashChildWork(controller: WorkbenchGitCheckpointController, cwd: string) {
  await start(controller, cwd, "child", ["one.txt"]);
  await fs.writeFile(path.join(cwd, "one.txt"), "child saved\n");
  await controller.stashArc({ cwd, threadId: "child" });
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

test("selected adoption cannot bring sealed content into an unrelated thread's build", async context => {
  const fixture = await fixtures.copyFresh(SEALED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  const repo = await WorkbenchGitRepository.open(cwd);
  const source = { cwd, threadId: "parent" };
  const recipient = { cwd, threadId: "recipient" };
  const head = await repo.headOrNull();
  assert.ok(head);
  const original = (await repo.readTreeFiles(head, ["one.txt"])).get("one.txt");
  await fs.writeFile(path.join(cwd, "two.txt"), "independent work\n");

  const registry = new GitArcRegistry(repo);
  const adopt = async (selectedPaths: string[]) => await controller.adoptArc({ ...recipient, source, selectedPaths });
  await assert.rejects(adopt(["one.txt", "two.txt"]), (error: GitArcRejectionError) =>
    error.rejection.reason === "sealedPathsRequireWholeAdoption" && error.rejection.paths.includes("one.txt"));
  assert.deepEqual((await registry.find(source))?.claimedPaths, ["one.txt", "two.txt"]);
  assert.equal(await registry.find(recipient), null);

  await adopt(["two.txt"]);
  const view = await controller.readClaimView({ ...recipient, include: "live" });
  const files = await repo.readTreeFiles(view.tree, ["one.txt", "two.txt"]);
  assert.deepEqual(files.get("one.txt"), original, "the sealed file stays at HEAD in the recipient's build");
  assert.equal(files.get("two.txt")?.bytes.toString(), "independent work\n");
  assert.equal((await controller.readStatus(source)).stacked?.[0]?.pending.length, 1);
  await controller.adoptArc({ ...recipient, source });
  assert.equal((await controller.readStatus(recipient)).stacked?.[0]?.pending.length, 1);
});

test("whole adoption hands over sealed proposals in order without landing them", async context => {
  const fixture = await fixtures.copyFresh(TWO_LAYERS_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  const repo = await WorkbenchGitRepository.open(cwd);
  const source = { cwd, threadId: "parent" };
  const recipient = { cwd, threadId: "recipient" };
  const head = await repo.headOrNull();
  const { lower, upper } = fixture.state;
  await controller.createAndStartPlan({
    ...recipient, paths: ["recipient.txt"], intentName: "existing takeover", stackParentThreadId: source.threadId,
  });
  const observer = { cwd, threadId: "observer" };
  await controller.createAndStartPlan({
    ...observer, paths: ["observer.txt"], intentName: "build on source work", stackParentThreadId: source.threadId,
  });
  const before = await repo.run(["diff", "--cached", "--binary"]);

  const operation = await controller.prepareAdoption({ ...recipient, source });
  const adopted = await operation.apply();
  assert.deepEqual(adopted.invalidatedProposals.map(({ proposalId }) => proposalId).sort(), [lower, upper].sort());
  assert.equal(await repo.headOrNull(), head);
  assert.equal(await repo.run(["diff", "--cached", "--binary"]), before);
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "lower\n");
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "upper\n");
  const registry = new GitArcRegistry(repo);
  assert.deepEqual((await registry.find(source))?.claimedPaths, []);
  assert.deepEqual((await registry.find(recipient))?.claimedPaths, ["one.txt", "recipient.txt", "two.txt"]);
  assert.deepEqual((await controller.readStatus(source)).stacked ?? [], []);
  assert.deepEqual((await controller.readScope(recipient))?.claimedPaths, ["recipient.txt"]);
  const transferred = (await controller.readStatus(recipient)).stacked?.flatMap(({ pending }) => pending) ?? [];
  assert.deepEqual(transferred.map(({ title }) => title), ["lower", "upper"]);
  await assertGitArcConsistent(repo);
  const observerView = await controller.readClaimView({ ...observer, include: "live" });
  assert.equal((await repo.readTreeFiles(observerView.tree, ["two.txt"])).get("two.txt")?.bytes.toString(), "upper\n",
    "a dependent arc still builds on the same layers after ownership moves");
  const landed = await controller.commitProposals({
    ...recipient, entries: transferred.map(({ proposalId, title }) => ({ proposalId, title, description: "", includeNewer: false })),
  });
  assert.deepEqual(landed.landed.map(({ status, title }) => [status, title]), [["committed", "lower"], ["committed", "upper"]]);
});

test("whole disown releases an inherited guard only when its pending layer has lost its registration", async context => {
  const fixture = await fixtures.copyFresh(TWO_LAYERS_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  const owner = { cwd, threadId: "parent" };
  const holder = { cwd, threadId: "holder" };
  const { lowerTip, upper: proposalId } = fixture.state;
  await (await controller.prepareReleaseToChild({ ...holder, source: owner, selectedPaths: ["one.txt", "two.txt"] })).apply();
  const repo = await WorkbenchGitRepository.open(cwd);
  const registry = new GitArcRegistry(repo);
  const store = new GitCheckpointStore(repo);

  await controller.releaseArc({ ...holder, disown: true });
  assert.deepEqual((await registry.find(holder))?.claimedPaths, ["one.txt", "two.txt"]);

  const registerTip = async (stackTip: string | null) => await GitObjectReadSession.run(async () => {
    const registered = await registry.find(owner);
    assert.ok(registered?.stackTip);
    const { updates } = await registry.prepareSet({ ...registered, stackTip }, registered.checkpointCommit);
    await repo.updateRefs(updates);
  });
  const originalProposal = await store.readProposal(owner.threadId, proposalId);
  const before = await repo.run(["diff", "--cached", "--binary"]);

  await registerTip(lowerTip);
  assert.deepEqual((await controller.releaseArc({ ...holder, disown: true })).releasedClaims, ["two.txt"]);
  assert.deepEqual((await registry.find(holder))?.claimedPaths, ["one.txt"]);
  await controller.continueArc(holder);

  await registerTip(null);
  assert.deepEqual((await controller.releaseArc({ ...holder, disown: true })).releasedClaims, ["one.txt"]);
  const released = await registry.find(holder);
  assert.deepEqual(released?.claimedPaths, []);
  assert.equal(released?.stackTip, null);
  assert.equal((await store.readProposal(owner.threadId, proposalId)).proposalCommit, originalProposal.proposalCommit);
  assert.equal(await repo.run(["diff", "--cached", "--binary"]), before);
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "lower\n");
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "upper\n");
});

test("whole disown hands inherited sealed guards back to their layer's live owner", async context => {
  const fixture = await fixtures.copyFresh(SEALED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  const repo = await WorkbenchGitRepository.open(cwd);
  const registry = new GitArcRegistry(repo);
  const owner = { cwd, threadId: "parent" };
  const holder = { cwd, threadId: "holder" };
  await (await controller.prepareReleaseToChild({ ...holder, source: owner, selectedPaths: ["one.txt"] })).apply();
  assert.deepEqual((await registry.find(holder))?.claimedPaths, ["one.txt"]);

  assert.deepEqual((await controller.releaseArc({ ...holder, disown: true })).releasedClaims, ["one.txt"]);

  assert.deepEqual((await registry.find(holder))?.claimedPaths ?? [], [], "unclaim actually lets go");
  assert.deepEqual((await registry.find(owner))?.claimedPaths, ["one.txt", "two.txt"]);
  assert.deepEqual((await controller.readStatus(owner)).baselineClaims, ["one.txt"]);
  await assertGitArcConsistent(repo);
  await assert.rejects(start(controller, cwd, "other", ["one.txt"]), (error: Error) => error.name === "GitArcCollisionError");
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "sealed work\n");
  assert.equal((await controller.continueArc(owner)).unchanged, true, "the owner's widened arc stays continuable");
});

/** The shape a broken transfer leaves: the source's own sealed layer changes a file its registered claims lost. */
async function sealWithLostGuard(cwd: string, source: { cwd: string; threadId: string }) {
  const repo = await WorkbenchGitRepository.open(cwd);
  const registry = new GitArcRegistry(repo);
  await GitObjectReadSession.run(async () => {
    const entry = await registry.find(source);
    assert.ok(entry);
    const kept = (paths: string[] = []) => paths.filter(file => file !== "one.txt");
    const { updates } = await registry.prepareSet({
      ...entry, activeClaimedPaths: kept(entry.activeClaimedPaths), claimedPaths: kept(entry.claimedPaths),
    }, entry.checkpointCommit);
    await repo.updateRefs(updates);
  });
  return { registry, repo };
}

test("whole adoption takes sealed files its source no longer guards", async context => {
  const fixture = await fixtures.copyFresh(SEALED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  const source = { cwd, threadId: "parent" };
  const recipient = { cwd, threadId: "recipient" };
  const { registry, repo } = await sealWithLostGuard(cwd, source);

  await controller.adoptArc({ ...recipient, source });

  assert.deepEqual((await registry.find(recipient))?.claimedPaths, ["one.txt", "two.txt"]);
  assert.equal((await controller.readStatus(recipient)).stacked?.[0]?.pending.length, 1);
  await assertGitArcConsistent(repo);
});

test("a recipient already claiming a sealed file adopts the stack only when its copy matches", async context => {
  const fixture = await fixtures.copyFresh(SEALED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  const source = { cwd, threadId: "parent" };
  const recipient = { cwd, threadId: "recipient" };
  const { registry, repo } = await sealWithLostGuard(cwd, source);
  await controller.createAndStartPlan({ ...recipient, paths: ["one.txt"], adoptPaths: ["one.txt"], intentName: "take over" });

  await fs.writeFile(path.join(cwd, "one.txt"), "different edits\n");
  await assert.rejects(controller.adoptArc({ ...recipient, source }), (error: GitArcRejectionError) => {
    assert.deepEqual(error.rejection, { reason: "adoptedStackConflict", paths: ["one.txt"] });
    return true;
  });
  assert.equal((await controller.readStatus(source)).stacked?.[0]?.pending.length, 1, "a rejected adoption moves nothing");

  await fs.writeFile(path.join(cwd, "one.txt"), "sealed work\n");
  await controller.adoptArc({ ...recipient, source });
  assert.deepEqual((await registry.find(recipient))?.claimedPaths, ["one.txt", "two.txt"]);
  assert.equal((await controller.readStatus(recipient)).stacked?.[0]?.pending.length, 1);
  await assertGitArcConsistent(repo);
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
  const fixture = await fixtures.copyFresh(CHILD_STASHED_WITH_DONOR_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;

  await assert.rejects(controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" },
  }), /transferStash|saved stash|stash.*explicit/i);
  assert.deepEqual(await claimsOf(controller, cwd, "child"), { cleanClaims: ["two.txt"], stashedClaims: ["one.txt"] });
  await controller.adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" }, transferStash: false,
  });

  assert.deepEqual(await claimsOf(controller, cwd, "parent"), { cleanClaims: ["two.txt"], stashedClaims: [] });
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

  assert.deepEqual(await claimsOf(controller, cwd, "parent"), { cleanClaims: [], stashedClaims: [] });
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, ["one.txt"]);
  assert.equal((await registry.find({ threadId: "child" }))?.stackTip, inheritedTip);
});

test("discarding adoption deletes only the source stash, even beside the caller's pending stack layers", async context => {
  const fixture = await fixtures.copyFresh(PARENT_SEALED_CHILD_STASHED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  const child = { threadId: "child" };
  const repository = await WorkbenchGitRepository.open(cwd);
  const registry = new GitArcRegistry(repository);
  const parentTip = (await registry.find({ threadId: "parent" }))?.stackTip;
  assert.ok(parentTip);

  await assert.rejects(controller.adoptArc({ cwd, threadId: "parent", source: child, discardStash: true, transferStash: false }), /either/i);
  await controller.adoptArc({ cwd, threadId: "parent", source: child, discardStash: true });

  assert.equal(await new GitArcClaimLossStore(repository).read(child), null, "the frozen source stash is deleted");
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, []);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, []);
  assert.equal((await registry.find({ threadId: "parent" }))?.stackTip, parentTip, "the caller's layers are untouched");
  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "one\n", "discard never rewrites the worktree");
  await assert.rejects(controller.adoptArc({ cwd, threadId: "parent", source: child, discardStash: true }), /no saved stash|owns no/i);
});

test("a stash adopted onto the caller's pending stack layers unstashes onto them", async context => {
  const fixture = await fixtures.copyFresh(PARENT_SEALED_CHILD_STASHED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;
  const parent = { cwd, threadId: "parent" };
  const registry = new GitArcRegistry(await WorkbenchGitRepository.open(cwd));
  const parentTip = (await registry.find(parent))?.stackTip;
  assert.ok(parentTip);

  await controller.adoptArc({ ...parent, source: { threadId: "child" }, transferStash: true });
  assert.deepEqual((await controller.readStatus(parent)).stashedClaims, ["one.txt"]);
  await controller.unstashArc(parent);

  assert.equal(await fs.readFile(path.join(cwd, "one.txt"), "utf8"), "child saved\n");
  assert.equal(await fs.readFile(path.join(cwd, "README.md"), "utf8"), "parent stacked\n");
  assert.equal((await registry.find(parent))?.stackTip, parentTip, "the caller's layers are untouched");
  assert.deepEqual((await controller.readStatus(parent)).baselineClaims, ["README.md"]);
});

test("discarding adoption moves live source claims and deletes its saved stash slot together", async context => {
  const fixture = await fixtures.copyFresh(CHILD_STASHED_WITH_DONOR_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController() as AdoptionOwner;

  await controller.adoptArc({ cwd, threadId: "parent", source: { threadId: "child" }, discardStash: true });

  assert.deepEqual(await claimsOf(controller, cwd, "parent"), { cleanClaims: ["two.txt"], stashedClaims: [] });
  assert.deepEqual(await claimsOf(controller, cwd, "child"), { cleanClaims: [], stashedClaims: [] });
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
  const fixture = await fixtures.copyFresh(RESOLVED_CHILD_PARENT_PROPOSED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  const { moved, kept } = fixture.state;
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
  await (controller as AdoptionOwner).adoptArc({
    cwd, threadId: "parent", source: { threadId: "child" }, transferStash: true,
  });
  assert.equal((await controller.listLifecycleStates({ cwd }))
    .find(state => state.threadId === "parent")?.stackLayers?.length, 1, "saved work moves beside the parent's layer");
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "parent" })).stashedClaims, ["one.txt"]);
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "child" })).stashedClaims, []);
});

test("selected release preserves the child's ordinary stash under its side address", async context => {
  const fixture = await fixtures.copyFresh(CHILD_STASHED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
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
  const fixture = await fixtures.copyFresh(SEALED_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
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
