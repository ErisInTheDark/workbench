/*
 * No production exports. Protect guarded, thread-scoped Git arc retention cleanup.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  checkpointMessage, checkpointNamespace, proposalMessage, proposalNamespace, type ProposalMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";
import GitArcRegistry from "./GitArcRegistry";
import GitArcRetentionController from "./GitArcRetentionController";
import GitArcClaimLossStore from "./GitArcClaimLossStore";
import GitCheckpointStore from "./GitCheckpointStore";
import GitTestFixtureCache from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { CONTROLLER_PARTIAL_READY_FIXTURE } from "./WorkbenchGitTestFixtures";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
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
    cwd: fixture.root, threads: [{ durableProposalIds: ["landed", "named", "pending"], threadId }],
  });

  assert.equal(pruned, 1);
  const remaining = (await repository.listRefsWithValues(proposalNamespace(threadId))).map(({ ref }) => ref.split("/").at(-1));
  assert.deepEqual(remaining.filter(id => ["landed", "named", "pending"].includes(id!)).sort(), ["named", "pending"]);
});

test("finished arcs leave with their outcomes and aliases, keeping only lineage that leads to a kept checkpoint or its plan", { skip: !gitArcStateEnabled() }, async (context) => {
  const fixture = await fixtureCache.copy(CONTROLLER_PARTIAL_READY_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  // The fixture's own checkpoints carry its build date, so trims judge a thread it never wrote.
  const threadId = "trim-thread";
  const resolve: GitArcThreadIdentityResolver = async (input) => (input.threadId === threadId ? { threadId } : null);
  const base = await repository.currentHead();
  const tree = await repository.resolveTree(base);
  const now = Date.now();
  const hours = (count: number) => count * 60 * 60 * 1_000;
  const refOf = (commit: string) => `${checkpointNamespace(threadId)}/test-${commit}`;
  const checkpoint = async (label: string, kind: "arc" | "plan", ageMs: number, amendedFrom: string | null) => {
    const date = `${Math.floor((now - ageMs) / 1_000)} +0000`;
    const commit = await repository.createCommitFromTree(tree, base, checkpointMessage({
      amendedFrom, kind, scopePaths: [label], version: 3,
    }), { authorDate: date, committerDate: date });
    await repository.updateRef(refOf(commit), commit);
    return commit;
  };
  // Every checkpoint amends the one before it, as real threads chain their whole life.
  const oldest = await checkpoint("a1", "arc", hours(200), null);
  const outcomeHolder = await checkpoint("a2", "arc", hours(199), oldest);
  const secondPlan = await checkpoint("plan-b", "plan", hours(150), outcomeHolder);
  const proposalSource = await checkpoint("b1", "arc", hours(149), secondPlan);
  const betweenKept = await checkpoint("b2", "arc", hours(148), proposalSource);
  const thirdPlan = await checkpoint("plan-c", "plan", hours(100), betweenKept);
  const lastFinished = await checkpoint("c1", "arc", hours(99), thirdPlan);
  const currentPlan = await checkpoint("plan-d", "plan", hours(12), lastFinished);
  const current = await checkpoint("d1", "arc", hours(1), currentPlan);
  const written = await checkpoint("plan-e", "plan", 0, current);
  const store = new GitCheckpointStore(repository);
  await repository.updateRefs([await store.prepareOutcome(threadId, {
    committedSha: null, proposalId: null, sourceCheckpoint: outcomeHolder, status: "continued",
    successorCheckpoint: secondPlan, version: 1,
  })]);
  const aliasFrom = "e".repeat(40);
  const aliases = await GitArcStateTransaction.forOperation(repository);
  await aliases.setAlias(aliasFrom, outcomeHolder);
  await repository.updateRefs([]);
  const proposal = await repository.createCommitFromTree(tree, base, proposalMessage({
    amendTargetSha: null, baseCommit: base, committedSha: null, description: "", liveBaseCommit: base,
    livePaths: ["one.txt"], mode: "commit", paths: ["one.txt"], proposalId: "older-arc", sourceCheckpoint: proposalSource,
    status: "proposed", supersededByProposalId: null, supersededBySha: null, title: "older arc", unavailableReason: null, version: 2,
  }));
  await repository.updateRef(`${proposalNamespace(threadId)}/older-arc`, proposal);

  const retention = new GitArcRetentionController(resolve);
  const trim = async () => await retention.trimFinishedArcs({ now, repository, threadId });

  assert.equal(await trim(), 2);
  for (const gone of [oldest, outcomeHolder]) assert.equal(await repository.readRef(refOf(gone)), null);
  // The kept source keeps its arc back to the plan, where accepted-outcome walks from it stop.
  for (const kept of [secondPlan, proposalSource, betweenKept, thirdPlan, lastFinished, currentPlan, current, written]) {
    assert.equal(await repository.readRef(refOf(kept)), kept);
  }
  assert.deepEqual(await store.readAcceptedOutcomes(threadId, proposalSource), [], "a kept checkpoint's arc walk still reads");
  assert.equal(await store.readOutcome(threadId, outcomeHolder), null);
  const { view } = await GitArcStateTransaction.forOperation(repository);
  assert.equal(await view.alias(aliasFrom), null);
  const lifecycle = await store.readCheckpoint(threadId, current);
  assert.equal(await store.lineageContains(threadId, lifecycle, proposalSource), true, "a kept older arc stays reachable");
  assert.equal(await store.lineageContains(threadId, lifecycle, oldest), false, "lineage ends where its arcs were pruned");
  assert.equal(await trim(), 0, "a repeat write finds nothing more to trim");
  await repository.updateRefs([], [{ ref: `${proposalNamespace(threadId)}/older-arc`, oldValue: proposal }]);
  assert.equal(await trim(), 3, "once nothing names the older arc it goes, with its plan");
  assert.equal(await repository.readRef(refOf(thirdPlan)), thirdPlan, "the newest day-old boundary stays");
});

test("a plan written within a day of the previous one trims nothing", { skip: !gitArcStateEnabled() }, async (context) => {
  const fixture = await fixtureCache.copy(CONTROLLER_PARTIAL_READY_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const threadId = "trim-thread";
  const resolve: GitArcThreadIdentityResolver = async (input) => (input.threadId === threadId ? { threadId } : null);
  const base = await repository.currentHead();
  const tree = await repository.resolveTree(base);
  const now = Date.now();
  const hours = (count: number) => count * 60 * 60 * 1_000;
  const checkpoint = async (label: string, kind: "arc" | "plan", ageMs: number, amendedFrom: string | null) => {
    const date = `${Math.floor((now - ageMs) / 1_000)} +0000`;
    const commit = await repository.createCommitFromTree(tree, base, checkpointMessage({
      amendedFrom, kind, scopePaths: [label], version: 3,
    }), { authorDate: date, committerDate: date });
    await repository.updateRef(`${checkpointNamespace(threadId)}/test-${commit}`, commit);
    return commit;
  };
  const old = await checkpoint("old", "arc", hours(300), null);
  const recentPlan = await checkpoint("recent-plan", "plan", hours(20), old);
  const written = await checkpoint("written", "plan", 0, recentPlan);

  assert.equal(await new GitArcRetentionController(resolve).trimFinishedArcs({ now, repository, threadId }), 0);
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
