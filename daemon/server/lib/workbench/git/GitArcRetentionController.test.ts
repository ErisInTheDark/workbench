/*
 * No production exports. Protect guarded, thread-scoped Git arc retention cleanup.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { checkpointNamespace, proposalMessage, proposalNamespace, type ProposalMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import GitArcRegistry from "./GitArcRegistry";
import GitArcRetentionController from "./GitArcRetentionController";
import GitArcClaimLossStore from "./GitArcClaimLossStore";
import GitTestFixtureCache from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { CONTROLLER_PARTIAL_READY_FIXTURE } from "./WorkbenchGitTestFixtures";
import { GIT_ARC_STATE_REF } from "./arc-state/git-arc-state-paths";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import type { GitArcThreadIdentityResolver } from "./git-arc-thread-identity";

const fixtureCache = new GitTestFixtureCache();

// Only the state tree stores proposals per node, so only it prunes landed ones.
test("landed proposals leave a live arc's state once durable, unless its lifecycle still names them", { skip: !gitArcStateEnabled() }, async (context) => {
  const fixture = await fixtureCache.copy(CONTROLLER_PARTIAL_READY_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const threadId = "partial-thread";
  const resolve: GitArcThreadIdentityResolver = async (input) => (input.threadId === threadId ? { threadId } : null);
  const registry = new GitArcRegistry(repository);
  const active = await registry.find({ threadId });
  assert.ok(active);
  const base = await repository.currentHead();
  const write = async (proposalId: string, status: ProposalMetadata["status"]) => {
    const commit = await repository.createCommitFromTree(await repository.resolveTree(base), base, proposalMessage({
      amendTargetSha: null, baseCommit: base, committedSha: status === "committed" ? base : null, description: "",
      liveBaseCommit: base, livePaths: ["one.txt"], mode: "commit", paths: ["one.txt"], proposalId,
      sourceCheckpoint: active.checkpointCommit, status, supersededByProposalId: null, supersededBySha: null,
      title: proposalId, unavailableReason: null, version: 2,
    }));
    await repository.updateRef(`${proposalNamespace(threadId)}/${proposalId}`, commit);
  };
  await write("landed", "committed");
  await write("named", "committed");
  await write("pending", "proposed");
  await registry.set({ ...active, proposalIds: [...active.proposalIds ?? [], "named"] }, active.checkpointCommit);

  const pruned = await new GitArcRetentionController(resolve).pruneLandedProposals({
    cwd: fixture.root, durableProposalIds: ["landed", "named", "pending"], threadId,
  });

  assert.equal(pruned, 1);
  const remaining = (await repository.listRefsWithValues(proposalNamespace(threadId))).map(({ ref }) => ref.split("/").at(-1));
  assert.deepEqual(remaining.filter(id => ["landed", "named", "pending"].includes(id!)).sort(), ["named", "pending"]);
});

test("expired plan-only thread cleanup removes its refs without touching another owner", async (context) => {
  const fixture = await fixtureCache.copy(CONTROLLER_PARTIAL_READY_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const threadId = "partial-thread";
  const resolve: GitArcThreadIdentityResolver = async (input) => (input.threadId === threadId ? { threadId } : null);
  const controller = new WorkbenchGitCheckpointController(undefined, resolve);
  const registry = new GitArcRegistry(repository);
  const active = await registry.find({ threadId });
  assert.ok(active);
  assert.equal(await controller.canPruneThreadHistory({
    cwd: fixture.root, threadId,
  }), false);
  const proposalId = "pending-retention";
  const baseCommit = await repository.currentHead();
  const metadata: ProposalMetadata = {
    amendTargetSha: null,
    baseCommit,
    committedSha: null,
    description: "",
    liveBaseCommit: baseCommit,
    livePaths: ["one.txt"],
    mode: "commit",
    paths: ["one.txt"],
    proposalId,
    sourceCheckpoint: active.checkpointCommit,
    status: "proposed",
    supersededByProposalId: null,
    supersededBySha: null,
    title: "Pending proposal",
    unavailableReason: null,
    version: 2,
  };
  const proposalCommit = await repository.createCommitFromTree(
    await repository.resolveTree(baseCommit),
    baseCommit,
    proposalMessage(metadata),
  );
  await repository.updateRef(`${proposalNamespace(threadId)}/${proposalId}`, proposalCommit);
  await registry.set({
    ...active,
    claimedPaths: [],
    phase: "plan",
    proposalId,
    proposalIds: [...active.proposalIds ?? [], proposalId],
    retainedArc: null,
  }, active.checkpointCommit);
  const planOnly = await registry.find({ threadId });
  assert.ok(planOnly);
  const savedStash = {
    checkpointCommit: active.checkpointCommit, paths: ["one.txt"], intentName: "saved",
    intentDescription: "", proposalIds: [],
  };
  await registry.set({ ...planOnly, savedStash }, planOnly.checkpointCommit);
  assert.equal(await controller.canPruneThreadHistory({
    cwd: fixture.root, threadId,
  }), false, "saved work blocks pruning even beneath a plan with no live claims");
  await assert.rejects(controller.pruneThreadHistory({
    cwd: fixture.root, threadId,
  }), /actionable work/i);
  await registry.set({ ...planOnly, savedStash: null }, planOnly.checkpointCommit);
  assert.equal(await controller.canPruneThreadHistory({
    cwd: fixture.root, threadId,
  }), false, "a pending proposal remains actionable without live claims");
  await assert.rejects(controller.pruneThreadHistory({
    cwd: fixture.root, threadId,
  }), /actionable work/i);
  const rescindedCommit = await repository.createCommitFromTree(
    await repository.resolveTree(baseCommit),
    baseCommit,
    proposalMessage({ ...metadata, status: "rescinded" }),
  );
  await repository.updateRef(
    `${proposalNamespace(threadId)}/${proposalId}`,
    rescindedCommit,
    proposalCommit,
  );
  assert.equal(await controller.canPruneThreadHistory({
    cwd: fixture.root, threadId,
  }), true);

  const ownerRefsBefore = await repository.listRefs(`refs/worktree/workbench/threads/${threadId}`);
  assert.ok(ownerRefsBefore.length > 0);
  const recovery = await new GitArcClaimLossStore(repository).read({ threadId });
  assert.ok(recovery);
  assert.ok(ownerRefsBefore.includes(recovery.ref));
  // A provider-keyed leftover the storage conversion shadowed under this thread's own id expires with it.
  const leftoverRef = `refs/worktree/agents/codex/${threadId}/checkpoints/preserved`;
  await repository.updateRef(leftoverRef, active.checkpointCommit);
  const unrelatedRef = `${checkpointNamespace("other-thread")}/${active.checkpointCommit}`;
  await repository.updateRef(unrelatedRef, active.checkpointCommit);
  const unrelatedLeftoverRef = "refs/worktree/agents/codex/partial-thread-two/checkpoints/preserved";
  await repository.updateRef(unrelatedLeftoverRef, active.checkpointCommit);
  const committedProposalId = "committed-retention";
  const committedProposalRef = `${proposalNamespace(threadId)}/${committedProposalId}`;
  const committedProposalCommit = await repository.createCommitFromTree(
    await repository.resolveTree(baseCommit),
    baseCommit,
    proposalMessage({
      ...metadata,
      committedSha: baseCommit,
      proposalId: committedProposalId,
      status: "committed",
    }),
  );
  await repository.updateRef(committedProposalRef, committedProposalCommit);

  assert.equal(await controller.canPruneThreadHistory({
    cwd: fixture.root, threadId,
  }), false);
  await assert.rejects(controller.pruneThreadHistory({
    cwd: fixture.root, threadId,
  }), /durable thread ownership/i);

  const result = await controller.pruneThreadHistory({
    cwd: fixture.root, durableProposalIds: [committedProposalId], threadId,
  });

  assert.equal(result.prunedRefCount, ownerRefsBefore.length + 2);
  assert.equal(result.registryEntryRemoved, true);
  assert.deepEqual(await repository.listRefs(`refs/worktree/workbench/threads/${threadId}`), []);
  assert.equal(await repository.readRef(leftoverRef), null);
  assert.equal(await repository.readRef(unrelatedRef), active.checkpointCommit);
  assert.equal(await repository.readRef(unrelatedLeftoverRef), active.checkpointCommit);
  assert.equal(await registry.find({ threadId }), null);
  assert.equal(await repository.readRef(recovery.ref), null);
  if (gitArcStateEnabled()) {
    // Expiry starts the state's history afresh, so earlier states become collectable.
    const state = await repository.readRef(GIT_ARC_STATE_REF);
    assert.ok(state);
    assert.deepEqual((await repository.readCommit(state)).parents, []);
  }
});
