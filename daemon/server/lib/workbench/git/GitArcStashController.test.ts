/*
 * Exports: none. Protect independent saved work across new live arcs, sealed layers beside it, and stash disposal.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import GitTestFixtureCache from "./GitTestFixtureCache";
import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";
import GitArcRegistry from "./GitArcRegistry";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const fixtures = new GitTestFixtureCache();

test("discarding an adopted stash preserves the caller's live claims and changes", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await controller.createAndStartPlan({ cwd, threadId: "child", intentName: "saved", paths: ["one.txt"] });
  await fs.writeFile(path.join(cwd, "one.txt"), "saved change\n");
  await controller.stashArc({ cwd, threadId: "child" });
  await controller.createAndStartPlan({ cwd, threadId: "owner", intentName: "live", paths: ["two.txt"] });
  await fs.writeFile(path.join(cwd, "two.txt"), "live change\n");
  await controller.adoptArc({
    cwd, threadId: "owner", source: { threadId: "child" }, transferStash: true,
  });
  assert.deepEqual((await controller.readStatus({ cwd, threadId: "owner" })).stashedClaims, ["one.txt"]);
  await assert.rejects(controller.stashArc({ cwd, threadId: "owner" }), /stash/i);
  await controller.discardStashedArc({ cwd, threadId: "owner" });
  const status = await controller.readStatus({ cwd, threadId: "owner" });
  assert.deepEqual(status.stashedClaims, []);
  assert.deepEqual(status.dirtyClaims, ["two.txt"]);
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "live change\n");
});

test("successor work seals beside saved work, which then unstashes onto the sealed layer", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const owner = { cwd, threadId: "owner" };
  const controller = new WorkbenchGitCheckpointController();
  await controller.createAndStartPlan({ ...owner, intentName: "saved", paths: ["one.txt"] });
  await fs.writeFile(path.join(cwd, "one.txt"), "saved one\n");
  await controller.stashArc(owner);
  await controller.createAndStartPlan({ ...owner, intentName: "successor", paths: ["one.txt", "two.txt"] });
  await fs.writeFile(path.join(cwd, "one.txt"), "sealed one\n");
  await fs.writeFile(path.join(cwd, "two.txt"), "sealed two\n");
  await controller.createProposal({ ...owner, title: "sealed work", description: "" });
  await controller.stackArc({ ...owner, title: "layer" });

  const restored = await controller.unstashArc(owner);
  assert.deepEqual(restored.conflictedPaths, ["one.txt"]);
  const one = await fs.readFile(path.join(cwd, "one.txt"), "utf8");
  assert.ok(one.includes("<<<<<<<") && one.includes("sealed one") && one.includes("saved one"),
    "saved changes merge onto the sealed layer, not onto HEAD");
  assert.equal(await fs.readFile(path.join(cwd, "two.txt"), "utf8"), "sealed two\n");
  const status = await controller.readStatus(owner);
  assert.deepEqual(status.stashedClaims, []);
  assert.deepEqual(status.stacked?.map(({ title }) => title), ["layer"]);
  assert.deepEqual(status.baselineClaims, ["one.txt", "two.txt"], "unstash keeps the sealed layer's guards");
  assert.ok(status.dirtyClaims.includes("one.txt") && !status.dirtyClaims.includes("two.txt"),
    "only the conflicted file reads as edited beyond the layer");
});

test("repeated stash cycles survive claim paths whose code-unit and locale orders disagree", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const owner = { cwd, threadId: "owner" };
  const controller = new WorkbenchGitCheckpointController();
  await controller.createAndStartPlan({ ...owner, intentName: "mixed case", paths: ["a.txt", "B.txt"] });
  await fs.writeFile(path.join(cwd, "a.txt"), "lower\n");
  await fs.writeFile(path.join(cwd, "B.txt"), "upper\n");
  const sorted = (paths: readonly string[]) => [...paths].sort();
  for (const cycle of [1, 2]) {
    await controller.stashArc(owner);
    assert.deepEqual(sorted((await controller.readStatus(owner)).stashedClaims), ["B.txt", "a.txt"], `cycle ${cycle} stash`);
    await controller.unstashArc(owner);
    assert.equal(await fs.readFile(path.join(cwd, "a.txt"), "utf8"), "lower\n", `cycle ${cycle} unstash`);
    assert.equal(await fs.readFile(path.join(cwd, "B.txt"), "utf8"), "upper\n", `cycle ${cycle} unstash`);
  }
  // Stashes saved before writers agreed on one order keep registry and snapshot paths in different orders.
  await controller.stashArc(owner);
  const repository = await WorkbenchGitRepository.open(cwd);
  const registry = new GitArcRegistry(repository);
  const entry = await registry.find({ threadId: "owner" });
  assert.ok(entry);
  const reordered = [...entry.claimedPaths].reverse();
  await repository.updateRefs((await registry.prepareSet(
    { ...entry, claimedPaths: reordered, activeClaimedPaths: reordered }, entry.checkpointCommit,
  )).updates);
  await controller.createPlan({ ...owner, intentName: "successor", paths: ["two.txt"] });
  assert.deepEqual(sorted((await controller.readStatus(owner)).stashedClaims), ["B.txt", "a.txt"]);
});

test("stashed pending proposals can be reworded without changing frozen work", async context => {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const controller = new WorkbenchGitCheckpointController();
  await controller.createAndStartPlan({ cwd, threadId: "owner", intentName: "saved", paths: ["one.txt"] });
  await fs.writeFile(path.join(cwd, "one.txt"), "saved change\n");
  const proposal = await controller.createProposal({
    cwd, threadId: "owner", title: "saved title", description: "",
  });
  await controller.stashArc({ cwd, threadId: "owner" });
  const repository = await WorkbenchGitRepository.open(cwd);
  const stashRef = "refs/worktree/workbench/threads/owner/arc-stash";
  const frozenBefore = await repository.readRef(stashRef);

  const reworded = await controller.createProposal({
    cwd, threadId: "owner", amendProposalId: proposal.proposalId,
    title: "clear saved title", description: "Keep the frozen content.",
  });
  assert.equal((await controller.getProposal({
    cwd, threadId: "owner", proposalId: proposal.proposalId, includeNewer: false,
  })).status, "superseded");
  assert.equal((await controller.getProposal({
    cwd, threadId: "owner", proposalId: reworded.proposalId, includeNewer: false,
  })).title, "clear saved title");
  // The observed lifecycle carries the revision's message and the frozen content's recorded totals.
  assert.deepEqual((await controller.findLifecycleState({ cwd, threadId: "owner" }))?.proposals, [{
    paths: ["one.txt"],
    proposalId: reworded.proposalId,
    status: "proposed",
    summary: {
      committedSha: null,
      description: "Keep the frozen content.",
      mode: "commit",
      title: "clear saved title",
      totals: { files: 1, premise: { additions: 1, deletions: 1 }, tests: { additions: 0, deletions: 0 } },
    },
  }]);
  assert.equal(await repository.readRef(stashRef), frozenBefore);
  await assert.rejects(controller.createProposal({
    cwd, threadId: "owner", amend: true, amendProposalId: reworded.proposalId,
    paths: ["one.txt"], title: "content cannot move", description: "",
  }), /active|stashed/iu);
});
