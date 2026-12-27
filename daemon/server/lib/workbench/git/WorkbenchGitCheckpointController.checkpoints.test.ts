/*
 * Exports:
 * - No production exports; tests protect Git checkpoint, proposal, stash, and restore lifecycles.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { GitArcStashResultSchema } from "workbench-shared/workbench/git/checkpoint-contracts";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { summarizeGitArcChanges } from "workbench-shared/workbench/git/git-arc-change-totals";

import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import GitArcClaimLossStore from "./GitArcClaimLossStore";
import GitTestFixtureCache, { type GitTestFixtureCopy } from "./GitTestFixtureCache";
import { ensureMachineGitWorktree } from "./machine-git-worktrees";
import WorkbenchTemporaryDirectory from "../WorkbenchTemporaryDirectory";
import {
  CHECKPOINT_OPERATIONS_FIXTURE,
  type CheckpointFixtureState,
} from "./GitCheckpointTestFixtures";

const execFileAsync = promisify(execFile);
type CheckpointFixture = GitTestFixtureCopy<CheckpointFixtureState>;
const checkpointCases: Array<{ name: string; priority: number; run: (fixture: CheckpointFixture, context: TestContext) => Promise<void> }> = [];
const controller = new WorkbenchGitCheckpointController();
const fixtureCache = new GitTestFixtureCache();
const createGitPlan = controller.createPlan.bind(controller);
const addToGitPlan = controller.addToPlan.bind(controller);
const startGitArc = controller.startArc.bind(controller);
const continueGitArc = controller.continueArc.bind(controller);
const addToGitArc = controller.addToArc.bind(controller);
const removeFromGitArc = controller.removeFromArc.bind(controller);
const releaseGitArc = controller.releaseArc.bind(controller);
const compareGitCheckpoint = controller.compare.bind(controller);
const diffGitCheckpoint = controller.diff.bind(controller);
const createGitCheckpointProposal = controller.createProposal.bind(controller);
const readGitCheckpointProposal = controller.getProposal.bind(controller);
const commitGitCheckpointProposal = controller.commitProposal.bind(controller);
const restoreGitCheckpoint = async ({
  checkpointCommit,
  confirmRestore,
  cwd,
  threadId,
}: {
  checkpointCommit: string;
  confirmRestore: boolean;
  cwd: string;
  threadId: string;
}) => await controller.restore({ checkpointCommit, confirmRestore, cwd, threadId });
const restoreGitCheckpointPaths = async ({
  checkpointCommit,
  cwd,
  filePaths,
  threadId,
}: {
  checkpointCommit: string;
  cwd: string;
  filePaths: string[];
  threadId: string;
}) => await controller.restore({ checkpointCommit, cwd, paths: filePaths, threadId });
function checkpointTest(name: string, priority: number, run: (fixture: CheckpointFixture, context: TestContext) => Promise<void>) {
  checkpointCases.push({ name, priority, run });
}

function branchFixture<Key extends keyof CheckpointFixtureState>(fixture: CheckpointFixture, key: Key) {
  const state = fixture.state[key];
  return { root: path.join(fixture.bundleRoot, state.root), state };
}

async function git(cwd: string, args: string[]) {
  return (await execFileAsync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_EMAIL: "workbench@example.invalid",
      GIT_AUTHOR_NAME: "Workbench Test",
      GIT_COMMITTER_EMAIL: "workbench@example.invalid",
      GIT_COMMITTER_NAME: "Workbench Test",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "core.autocrlf",
      GIT_CONFIG_VALUE_0: "false",
    },
    windowsHide: true,
  })).stdout;
}

async function write(repoRoot: string, relativePath: string, contents: string) {
  const filePath = path.join(repoRoot, relativePath);
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  await fs.writeFile(filePath, contents, "utf8");
}

checkpointTest("rejects dirty unclaimed plans then restores selected paths without disturbing unrelated work", 5, async (bundle) => {
  const fixture = branchFixture(bundle, "restore");
  const repoRoot = fixture.root;
  const checkpoint = fixture.state;
  await assert.rejects(createGitPlan({
    cwd: repoRoot, intentName: "reject mystery dirt", paths: ["selected.txt"], threadId: "mystery",
  }), /clean against HEAD|adopt/u);

  const result = await restoreGitCheckpointPaths({
    checkpointCommit: checkpoint.checkpointCommit,
    cwd: repoRoot,
    filePaths: ["selected.txt", "deleted.txt", "created.txt"],
    threadId: "thread-one",
  });

  assert.deepEqual(result.restoredPaths, ["created.txt", "deleted.txt", "selected.txt"]);
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), "selected checkpoint\n");
  assert.equal(await fs.readFile(path.join(repoRoot, "deleted.txt"), "utf8"), "deleted checkpoint\n");
  await assert.rejects(fs.stat(path.join(repoRoot, "created.txt")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(repoRoot, "unrelated.txt"), "utf8"), "unrelated worktree\n");
  assert.equal(await git(repoRoot, ["show", ":unrelated.txt"]), "unrelated staged\n");
  assert.equal((await git(repoRoot, ["status", "--short", "--", "selected.txt", "deleted.txt", "created.txt"])).trim(), "");

  const historical = await createGitPlan({
    cwd: repoRoot,
    intentName: "Historical full restore",
    paths: ["deleted.txt"],
    threadId: "thread-one",
  });
  await startGitArc({
    checkpointCommit: checkpoint.checkpointCommit,
    cwd: repoRoot,
    threadId: "thread-one",
  });
  await write(repoRoot, "selected.txt", "active claimed work\n");
  const restoredOnly = await restoreGitCheckpointPaths({
    checkpointCommit: checkpoint.checkpointCommit,
    cwd: repoRoot,
    filePaths: ["selected.txt"],
    threadId: "thread-one",
  });
  assert.deepEqual(restoredOnly.restoredPaths, ["selected.txt"]);
  assert.deepEqual(
    (await controller.findActiveClaim({ cwd: repoRoot, threadId: "thread-one" }))?.claimedPaths,
    ["selected.txt"],
  );
  await write(repoRoot, "selected.txt", "active claimed work\n");
  await assert.rejects(controller.restore({
    checkpointCommit: historical.checkpointCommit,
    confirmRestore: true,
    cwd: repoRoot,
    threadId: "thread-one",
  }), /owns a different active Git arc/u);
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), "active claimed work\n");
  const released = await controller.restore({
    checkpointCommit: checkpoint.checkpointCommit,
    confirmRestore: true,
    cwd: repoRoot,
    paths: ["selected.txt"],
    threadId: "thread-one",
  });
  assert.deepEqual(released.restoredPaths, ["selected.txt"]);
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), "selected checkpoint\n");
  assert.equal(await fs.readFile(path.join(repoRoot, "unrelated.txt"), "utf8"), "unrelated worktree\n");
  assert.equal(await git(repoRoot, ["show", ":unrelated.txt"]), "unrelated staged\n");
  assert.equal(await controller.findActiveClaim({ cwd: repoRoot, threadId: "thread-one" }), null);
  const resolved = await controller.continueArc({
    checkpointCommit: checkpoint.checkpointCommit,
    cwd: repoRoot,
    threadId: "thread-one",
  });
  assert.equal(resolved.phase, "resolved");
  assert.deepEqual(resolved.scopePaths, []);

  await write(repoRoot, "literal[1].txt", "literal changed\n");
  await write(repoRoot, "literal1.txt", "neighbor changed\n");
  const literalResult = await restoreGitCheckpointPaths({
    checkpointCommit: checkpoint.checkpointCommit,
    cwd: repoRoot,
    filePaths: ["literal[1].txt"],
    threadId: "thread-one",
  });
  assert.deepEqual(literalResult.restoredPaths, ["literal[1].txt"]);
  assert.equal(await fs.readFile(path.join(repoRoot, "literal[1].txt"), "utf8"), "literal checkpoint\n");
  assert.equal(await fs.readFile(path.join(repoRoot, "literal1.txt"), "utf8"), "neighbor changed\n");

  const restoreInput = {
    checkpointCommit: checkpoint.checkpointCommit,
    cwd: repoRoot,
    threadId: "thread-one",
  };
  await assert.rejects(
    restoreGitCheckpointPaths({ ...restoreInput, filePaths: ["."] }),
    /must identify content inside the Git repository/u,
  );
  await assert.rejects(
    restoreGitCheckpointPaths({ ...restoreInput, filePaths: ["../outside.txt"] }),
    /must stay inside the Git repository/u,
  );

  await write(repoRoot, "head-moved.txt", "new commit\n");
  await git(repoRoot, ["add", "--", "head-moved.txt"]);
  await git(repoRoot, ["commit", "-m", "move head"]);
  await write(repoRoot, "selected.txt", "lint after unrelated commit\n");
  const afterUnrelatedCommit = await restoreGitCheckpointPaths({
    checkpointCommit: checkpoint.checkpointCommit,
    cwd: repoRoot,
    filePaths: ["selected.txt"],
    threadId: "thread-one",
  });
  assert.deepEqual(afterUnrelatedCommit.restoredPaths, ["selected.txt"]);
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), "selected checkpoint\n");
  await assert.rejects(restoreGitCheckpoint({
    checkpointCommit: checkpoint.checkpointCommit,
    confirmRestore: true,
    cwd: repoRoot,
    threadId: "thread-one",
  }), /Checkpoint parent differs from current HEAD/u);

  await write(repoRoot, "selected.txt", "committed selected change\n");
  await git(repoRoot, ["add", "--", "selected.txt"]);
  await git(repoRoot, ["commit", "-m", "change selected path"]);
  await write(repoRoot, "selected.txt", "later lint change\n");
  await assert.rejects(restoreGitCheckpointPaths({
    checkpointCommit: checkpoint.checkpointCommit,
    cwd: repoRoot,
    filePaths: ["selected.txt"],
    threadId: "thread-one",
  }), /Selected restore paths no longer match the arc baseline.*selected\.txt/u);
});

checkpointTest("plans snapshot claimed work and their checked proposals feed continuation", 9, async (bundle) => {
  const fixture = branchFixture(bundle, "planning");
  const repoRoot = fixture.root;
  const threadId = "thread-planning";
  const future = await createGitPlan({
    cwd: repoRoot,
    intentName: "Update selected",
    paths: ["selected.txt"],
    threadId,
  });
  assert.deepEqual(future.scopePaths, ["selected.txt"]);

  await git(repoRoot, ["restore", "--", "selected.txt"]);
  await removeFromGitArc({ cwd: repoRoot, paths: ["selected.txt"], threadId: fixture.state.ownerThreadId });
  await write(repoRoot, "unrelated.txt", "unrelated dirty at checkpoint\n");
  await write(repoRoot, "untracked-at-checkpoint.txt", "untracked checkpoint content\n");
  const checkpoint = await createGitPlan({
    cwd: repoRoot,
    intentName: "Update selected",
    paths: ["selected.txt"],
    threadId,
  });
  assert.deepEqual(checkpoint.planningDrift?.paths, ["selected.txt"]);
  assert.equal(checkpoint.planningDrift?.previousRef, future.checkpointCommit);
  const refreshedCheckpoint = await addToGitPlan({
    cwd: repoRoot,
    paths: ["selected.txt"],
    threadId,
  });
  assert.deepEqual(refreshedCheckpoint.planningDrift?.paths, []);
  const started = await startGitArc({
    checkpointCommit: refreshedCheckpoint.checkpointCommit,
    cwd: repoRoot,
    threadId,
  });
  const [unrelatedCheckpoint, untrackedCheckpoint] = await Promise.all([
    git(repoRoot, ["show", `${refreshedCheckpoint.checkpointCommit}:unrelated.txt`]),
    git(repoRoot, ["show", `${refreshedCheckpoint.checkpointCommit}:untracked-at-checkpoint.txt`]),
  ]);
  assert.equal(unrelatedCheckpoint, "unrelated dirty at checkpoint\n");
  assert.equal(untrackedCheckpoint, "untracked checkpoint content\n");
  await write(repoRoot, "selected.txt", "implementation\n");
  await write(repoRoot, "unrelated.txt", "later unrelated change\n");
  const implementationSnapshot = await controller.createInspectionSnapshot(repoRoot);
  const [arcComparison, explicitPlanComparison, historicalArcComparison, comparison, implicitDiff] = await Promise.all([
    compareGitCheckpoint({ cwd: repoRoot, threadId }, implementationSnapshot),
    compareGitCheckpoint({
      cwd: repoRoot,
      ref: refreshedCheckpoint.checkpointCommit,
      threadId,
    }, implementationSnapshot),
    compareGitCheckpoint({
      cwd: repoRoot,
      ref: started.checkpointCommit,
      threadId,
    }, implementationSnapshot),
    compareGitCheckpoint({
      cwd: repoRoot,
      paths: ["selected.txt", "unrelated.txt"],
      threadId,
    }, implementationSnapshot),
    diffGitCheckpoint({ cwd: repoRoot, threadId }, implementationSnapshot),
  ]);
  assert.deepEqual(arcComparison.changes.map((change) => change.path), ["selected.txt"]);
  assert.equal(explicitPlanComparison.checkpointCommit, refreshedCheckpoint.checkpointCommit);
  assert.deepEqual(explicitPlanComparison.changes.map((change) => change.path), ["selected.txt"]);
  assert.deepEqual(historicalArcComparison.changes.map((change) => change.path), ["selected.txt"]);
  assert.deepEqual(comparison.changes.map((change) => change.path), ["selected.txt", "unrelated.txt"]);
  assert.match(implicitDiff.diff, /implementation/u);
  const proposal = await createGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    paths: ["selected.txt"],
    threadId,
    title: "Commit selected work",
  });
  assert.deepEqual(proposal.paths, ["selected.txt"]);
  assert.equal("changes" in proposal, false);
  await write(repoRoot, "selected.txt", "after proposal\n");
  const proposalSnapshot = await controller.createInspectionSnapshot(repoRoot);
  const [proposalComparison, proposalDiff] = await Promise.all([
    compareGitCheckpoint({
      cwd: repoRoot,
      ref: proposal.proposalId,
      threadId,
    }, proposalSnapshot),
    diffGitCheckpoint({
      cwd: repoRoot,
      ref: proposal.proposalId,
      threadId,
    }, proposalSnapshot),
  ]);
  assert.equal(proposalComparison.proposalId, proposal.proposalId);
  assert.deepEqual(proposalComparison.changes.map((change) => change.path), ["selected.txt"]);
  assert.equal(proposalDiff.proposalId, proposal.proposalId);
  assert.match(proposalDiff.diff, /\+implementation/u, "a proposal ref reads that proposal's own patch");
  assert.doesNotMatch(proposalDiff.diff, /after proposal/u, "edits made after proposing are not the proposal's");
  await write(repoRoot, "unrelated.txt", "unrelated checkpoint\n");
  await checkContinuation(repoRoot, threadId, refreshedCheckpoint.checkpointCommit, proposal.proposalId);
});

checkpointTest("restore discards proposed work while clean unclaim preserves its proposal snapshot", 2, async (bundle) => {
  const fixture = branchFixture(bundle, "releaseRestore");
  const repoRoot = fixture.root;
  const { restoreThreadId, unclaimThreadId } = fixture.state;
  await controller.restore({
    checkpointCommit: fixture.state.restorePlanCheckpoint,
    confirmRestore: true,
    cwd: repoRoot,
    paths: ["selected.txt"],
    threadId: restoreThreadId,
  });
  assert.equal(await controller.findActiveClaim({ cwd: repoRoot, threadId: restoreThreadId }), null);
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), "selected checkpoint\n");
  const unavailableAfterRestore = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: fixture.state.restoredProposalId,
    threadId: restoreThreadId,
  });
  assert.equal(unavailableAfterRestore.status, "unavailable");
  assert.match(unavailableAfterRestore.unavailableReason ?? "", /restored and unclaimed/u);

  const released = await removeFromGitArc({ cwd: repoRoot, paths: ["literal[1].txt"], threadId: unclaimThreadId });
  assert.deepEqual(released.scopePaths, []);
  assert.equal(await controller.findActiveClaim({ cwd: repoRoot, threadId: unclaimThreadId }), null);
  const proposalAfterCleanUnclaim = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: fixture.state.unclaimedProposalId,
    threadId: unclaimThreadId,
  });
  assert.equal(proposalAfterCleanUnclaim.status, "proposed");
  assert.equal(proposalAfterCleanUnclaim.unavailableReason, null);
  assert.equal(proposalAfterCleanUnclaim.includeNewerAvailable, true);
});

checkpointTest("clean release resolves its lifecycle and releases every claim", 1, async (bundle) => {
  const fixture = branchFixture(bundle, "cleanRelease");
  const repoRoot = fixture.root;
  const { threadId } = fixture.state;
  const cleanRelease = await releaseGitArc({ cwd: repoRoot, disown: false, threadId });
  assert.deepEqual(cleanRelease.releasedClaims, ["selected.txt"]);
  assert.deepEqual(cleanRelease.scopePaths, []);
  assert.equal((await controller.findLifecycleState({ cwd: repoRoot, threadId }))?.phase, "resolved");
});

checkpointTest("stash releases claims and conflict-safe unstash restores editable work without Git operation state", 9, async (bundle) => {
  const { root: repoRoot, state } = branchFixture(bundle, "stash");
  const proposal = { proposalId: state.proposalId };

  const stashed = await controller.stashArc({ cwd: repoRoot, threadId: state.threadId });
  assert.equal(stashed.phase, "stashed");
  assert.deepEqual(stashed.stashedPaths, ["selected.txt"]);
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), "selected checkpoint\n");
  assert.equal((await controller.findLifecycleState({ cwd: repoRoot, threadId: state.threadId }))?.phase, "stashed");
  assert.equal(await controller.hasLiveClaimsAtRepoRoot({ cwd: repoRoot, threadId: state.threadId }), false);
  const successorPlan = await controller.createPlan({
    cwd: repoRoot, intentName: "successor work", paths: ["unrelated.txt"], threadId: state.threadId,
  });
  assert.deepEqual(successorPlan.scopePaths, ["unrelated.txt"]);
  assert.deepEqual((await controller.readStatus({ cwd: repoRoot, threadId: state.threadId })).stashedClaims, ["selected.txt"]);
  const successor = await controller.startArc({
    checkpointCommit: successorPlan.checkpointCommit, cwd: repoRoot, threadId: state.threadId,
  });
  assert.deepEqual(successor.acquiredClaims, ["unrelated.txt"]);
  await write(repoRoot, "unrelated.txt", "successor work\n");
  const successorProposal = await controller.createProposal({
    cwd: repoRoot, description: "", threadId: state.threadId, title: "propose successor work",
  });
  assert.deepEqual(successorProposal.paths, ["unrelated.txt"]);

  await fs.writeFile(path.join(repoRoot, "selected.txt"), Buffer.from([0, 1, 2]));
  await git(repoRoot, ["add", "--", "selected.txt"]);
  await git(repoRoot, ["commit", "-m", "change selected to binary while stashed"]);
  await assert.rejects(controller.unstashArc({ cwd: repoRoot, threadId: state.threadId }), /binary/u);
  assert.equal((await controller.findLifecycleState({ cwd: repoRoot, threadId: state.threadId }))?.phase, "active");
  assert.equal(await controller.hasLiveClaimsAtRepoRoot({ cwd: repoRoot, threadId: state.threadId }), true);
  assert.deepEqual((await controller.readStatus({ cwd: repoRoot, threadId: state.threadId })).stashedClaims, ["selected.txt"]);

  await write(repoRoot, "selected.txt", "current line\n");
  await git(repoRoot, ["add", "--", "selected.txt"]);
  await git(repoRoot, ["commit", "-m", "change selected while stashed"]);
  const restoreHead = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();
  const unstashed = await controller.unstashArc({ cwd: repoRoot, threadId: state.threadId });

  assert.equal(unstashed.phase, "active");
  assert.notEqual(unstashed.checkpointCommit, stashed.checkpointCommit);
  assert.equal((await git(repoRoot, ["rev-parse", `${unstashed.checkpointCommit}^`])).trim(), restoreHead);
  assert.deepEqual(unstashed.conflictedPaths, ["selected.txt"]);
  assert.match(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), /<<<<<<<|=======|>>>>>>>/u);
  assert.equal((await git(repoRoot, ["write-tree"])).trim(), (await git(repoRoot, ["rev-parse", "HEAD^{tree}"])).trim());
  assert.equal(await git(repoRoot, ["ls-files", "--unmerged"]), "");
  await assert.rejects(git(repoRoot, ["rev-parse", "--verify", "MERGE_HEAD"]));
  const comparison = await controller.compare({ cwd: repoRoot, threadId: state.threadId });
  assert.deepEqual(comparison.changes.map(change => change.path), ["selected.txt", "unrelated.txt"]);
  const diff = await controller.diff({ cwd: repoRoot, threadId: state.threadId });
  assert.match(diff.diff, /^ current line$/mu);
  assert.doesNotMatch(diff.diff, /^-selected checkpoint$/mu);
  const status = await controller.readStatus({ cwd: repoRoot, threadId: state.threadId });
  assert.deepEqual(status.recovery.map(evidence => ({
    commits: evidence.commits.map(commit => commit.subject),
    kind: evidence.kind,
    paths: evidence.paths,
  })), [{
    commits: ["change selected to binary while stashed", "change selected while stashed"],
    kind: "restored",
    paths: ["selected.txt"],
  }]);
  const lifecycle = await controller.findLifecycleState({ cwd: repoRoot, threadId: state.threadId });
  assert.ok(lifecycle?.proposals.some(candidate => candidate.proposalId === proposal.proposalId));
  assert.ok(lifecycle?.proposals.some(candidate => candidate.proposalId === successorProposal.proposalId));
  assert.equal(lifecycle?.phase, "active");
  assert.equal(await controller.hasLiveClaimsAtRepoRoot({ cwd: repoRoot, threadId: state.threadId }), true);
});

checkpointTest("activating successor work keeps unsealed pending proposals reviewable and committable", 6, async (bundle) => {
  const { root: repoRoot, state } = branchFixture(bundle, "successor");
  const owner = { cwd: repoRoot, threadId: state.threadId };
  const pendingIds = async () => (await controller.readStatus(owner)).pending.map(item => item.proposalId);
  const proposal = { proposalId: state.proposalId };

  const plan = await controller.createPlan({ ...owner, intentName: "successor work", paths: ["selected.txt", "unrelated.txt"] });
  await controller.startArc({ ...owner, checkpointCommit: plan.checkpointCommit });
  assert.deepEqual(await pendingIds(), [proposal.proposalId], "starting a successor plan keeps the pending proposal");

  await controller.createAndStartPlan({ ...owner, intentName: "another successor", paths: ["selected.txt"] });
  assert.deepEqual(await pendingIds(), [proposal.proposalId], "plan start keeps the pending proposal");

  await controller.commitProposal({
    ...owner, proposalId: proposal.proposalId, title: "keep pending work", description: "", includeNewer: false,
  });
  const status = await controller.readStatus(owner);
  assert.deepEqual(status.pending, []);
  assert.deepEqual(status.accepted.map(item => item.proposalId), [proposal.proposalId]);
  assert.equal(await git(repoRoot, ["show", "HEAD:selected.txt"]), "pending before successor\n");
});

checkpointTest("stash preserves a pending plan while releasing its retained claims", 9, async (bundle) => {
  const { root: repoRoot, state } = branchFixture(bundle, "stashPlan");
  const proposal = { proposalId: state.proposalId };
  const plan = { checkpointCommit: state.planCheckpoint };
  assert.deepEqual((await controller.readScope({ cwd: repoRoot, threadId: state.threadId }))?.claimedPaths, ["selected.txt"]);

  const stashed = await controller.stashArc({ cwd: repoRoot, threadId: state.threadId });
  assert.equal(stashed.phase, "stashed");
  assert.deepEqual(stashed.stashedPaths, ["selected.txt"]);
  assert.equal(await controller.hasLiveClaimsAtRepoRoot({ cwd: repoRoot, threadId: state.threadId }), false);
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), "selected checkpoint\n");
  assert.deepEqual((await controller.readStatus({ cwd: repoRoot, threadId: state.threadId })).pending.map(item => item.proposalId), [proposal.proposalId]);
  const scopeWhileStashed = await controller.readScope({ cwd: repoRoot, threadId: state.threadId });
  assert.deepEqual(scopeWhileStashed?.plannedPaths, ["future.txt", "selected.txt"]);

  const other = "another-agent";
  await controller.createAndStartPlan({
    cwd: repoRoot,
    intentName: "temporary claim",
    paths: ["selected.txt"],
    threadId: other,
  });
  await assert.rejects(controller.unstashArc({ cwd: repoRoot, threadId: state.threadId }), /collis|claim/u);
  assert.equal((await controller.readScope({ cwd: repoRoot, threadId: state.threadId }))?.phase, "stashed");
  await controller.releaseArc({ cwd: repoRoot, disown: false, threadId: other });

  await write(repoRoot, "future.txt", "another agent's change\n");
  await write(repoRoot, "selected.txt", "other committed work\n");
  await git(repoRoot, ["add", "--", "future.txt", "selected.txt"]);
  await git(repoRoot, ["commit", "-m", "change future path while stashed"]);
  const unstashed = await controller.unstashArc({ cwd: repoRoot, threadId: state.threadId });
  assert.equal(unstashed.phase, "active");
  assert.equal(unstashed.kind, "plan");
  assert.equal(GitArcStashResultSchema.safeParse({
    conflictedPaths: unstashed.conflictedPaths, phase: unstashed.phase, stashedPaths: unstashed.stashedPaths,
  }).success, true);
  assert.deepEqual(unstashed.conflictedPaths, ["selected.txt"]);
  assert.match(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), /<<<<<<<[\s\S]*pending work[\s\S]*>>>>>>>/u);
  const scope = await controller.readScope({ cwd: repoRoot, threadId: state.threadId });
  assert.equal(scope?.phase, "plan");
  assert.equal(scope?.checkpointCommit, plan.checkpointCommit);
  assert.deepEqual(scope?.claimedPaths, ["selected.txt"]);
  assert.deepEqual(scope?.plannedPaths, ["future.txt", "selected.txt"]);
  await assert.rejects(controller.startArc({ cwd: repoRoot, threadId: state.threadId }), /drift|baseline|future\.txt/u);
});

checkpointTest("dirty disown preserves inactive plans and proposals remain committable after unclaim", 4, async (bundle, context) => {
  const fixture = branchFixture(bundle, "dirtyRelease");
  const repoRoot = fixture.root;
  const { threadId, dirtyArcCheckpoint, futurePlanCheckpoint, proposalId, commitThreadId, commitProposalId } = fixture.state;
  const statusBefore = await git(repoRoot, ["status", "--short", "--", "selected.txt"]);
  const indexBefore = await git(repoRoot, ["show", ":selected.txt"]);
  const worktreeBefore = await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8");

  assert.equal((await controller.findPlanState({ cwd: repoRoot, threadId }))?.checkpointCommit, futurePlanCheckpoint);

  const disowned = await releaseGitArc({ cwd: repoRoot, disown: true, threadId });
  assert.deepEqual(disowned.releasedClaims, ["selected.txt"]);
  assert.equal((await controller.findPlanState({ cwd: repoRoot, threadId }))?.checkpointCommit, futurePlanCheckpoint);
  const releasedLifecycle = await controller.findLifecycleState({ cwd: repoRoot, threadId });
  assert.equal(releasedLifecycle?.checkpointCommit, dirtyArcCheckpoint);
  assert.deepEqual(releasedLifecycle?.claimedPaths, []);
  assert.equal(releasedLifecycle?.phase, "resolved");
  assert.equal(await git(repoRoot, ["status", "--short", "--", "selected.txt"]), statusBefore);
  assert.equal(await git(repoRoot, ["show", ":selected.txt"]), indexBefore);
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), worktreeBefore);
  const preservedProposal = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId,
    threadId,
  });
  assert.equal(preservedProposal.status, "proposed");
  assert.equal(preservedProposal.unavailableReason, null);

  await releaseGitArc({ cwd: repoRoot, disown: true, threadId: commitThreadId });
  const stillProposed = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: commitProposalId,
    threadId: commitThreadId,
  });
  assert.equal(stillProposed.status, "proposed");
  // dxlint-ignore es-unbound-method -- wrapper rebinds via apply
  const snapshot = WorkbenchGitRepository.prototype.writeScopedWorktreeTree;
  let unscopedSnapshots = 0;
  context.mock.method(WorkbenchGitRepository.prototype, "writeScopedWorktreeTree", function (
    this: WorkbenchGitRepository,
    ...args: Parameters<typeof snapshot>
  ) {
    if (this.root === repoRoot && !args[0].length) unscopedSnapshots++;
    return snapshot.apply(this, args);
  });
  const committedAfterUnclaim = await commitGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    includeNewer: false,
    proposalId: commitProposalId,
    threadId: commitThreadId,
    title: "Commit preserved proposal",
  });
  assert.equal(committedAfterUnclaim.status, "committed");
  assert.equal(unscopedSnapshots, 0, "accepting a disowned proposal must not inspect the whole worktree");
  assert.equal(committedAfterUnclaim.amendability?.status, "available");
  assert.equal(await git(repoRoot, ["show", "HEAD:literal1.txt"]), "proposal preserved after unclaim\n");
});

test("retained claims can propose and commit beneath an inactive future plan", async (context) => {
  const bundle = await fixtureCache.copyFresh(CHECKPOINT_OPERATIONS_FIXTURE);
  context.after(bundle.dispose);
  const fixture = branchFixture(bundle, "dirtyRelease");
  const repoRoot = fixture.root;
  const { threadId, dirtyArcCheckpoint, proposalId: pendingProposalId } = fixture.state;
  const futurePlan = await addToGitPlan({
    cwd: repoRoot,
    paths: ["unrelated.txt"],
    threadId,
  });
  const before = await controller.readScope({ cwd: repoRoot, threadId });
  assert.equal(before?.phase, "plan");
  assert.deepEqual(before?.claimedPaths, ["selected.txt"]);
  assert.deepEqual(before?.plannedPaths, ["selected.txt", "unrelated.txt"]);

  const proposal = await createGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    amend: true, amendProposalId: pendingProposalId,
    threadId,
    title: "Commit retained work",
  });
  assert.deepEqual(proposal.paths, ["selected.txt"]);
  assert.equal(proposal.sourceCheckpoint, dirtyArcCheckpoint);
  assert.equal((await controller.findPlanState({ cwd: repoRoot, threadId }))?.checkpointCommit, futurePlan.checkpointCommit);

  const committed = await commitGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    includeNewer: false,
    proposalId: proposal.proposalId,
    threadId,
    title: "Commit retained work",
  });
  assert.equal(committed.status, "committed");
  assert.equal(await git(repoRoot, ["show", "HEAD:selected.txt"]), "worktree dirty release\n");
  assert.equal(await git(repoRoot, ["show", "HEAD:unrelated.txt"]), "unrelated checkpoint\n");
  const after = await controller.readScope({ cwd: repoRoot, threadId });
  assert.equal(after?.phase, "plan");
  assert.equal(after?.checkpointCommit, futurePlan.checkpointCommit);
  assert.deepEqual(after?.plannedPaths, ["selected.txt", "unrelated.txt"]);
});

checkpointTest("arc additions preserve claimed baselines while advancing unclaimed paths to current HEAD", 6, async (bundle) => {
  const fixture = branchFixture(bundle, "additions");
  const repoRoot = fixture.root;
  const { originalCheckpoint, originalParent, originalTree, releasedScopePaths } = fixture.state;
  assert.deepEqual(releasedScopePaths, []);
  await write(repoRoot, "selected.txt", "first implementation\n");
  await assert.rejects(addToGitArc({
    cwd: repoRoot,
    paths: [],
    threadId: "thread-one",
  }), /requires at least one additional clean path/u);
  const continuation = await continueGitArc({
    checkpointCommit: originalCheckpoint,
    cwd: repoRoot,
    threadId: "thread-one",
  });
  assert.deepEqual(continuation.scopePaths, ["selected.txt"]);
  assert.equal(
    await git(repoRoot, ["show", `${continuation.checkpointCommit}:selected.txt`]),
    await git(repoRoot, ["show", `${originalCheckpoint}:selected.txt`]),
  );
  assert.equal(
    (await git(repoRoot, ["ls-tree", "-r", "--name-only", continuation.checkpointCommit]))
      .split(/\r?\n/u)
      .includes("later-claim.txt"),
    false,
  );
  assert.equal((await git(repoRoot, ["rev-parse", `${continuation.checkpointCommit}^`])).trim(), originalParent);

  await write(repoRoot, "head-only.txt", "compatible committed change\n");
  await git(repoRoot, ["add", "--", "head-only.txt", "later-claim.txt"]);
  await git(repoRoot, ["commit", "-m", "advance unrelated head"]);
  const compatibleHead = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();
  const compatibleContinuation = await continueGitArc({
    checkpointCommit: continuation.checkpointCommit,
    cwd: repoRoot,
    threadId: "thread-one",
  });
  assert.equal(await git(repoRoot, ["show", `${compatibleContinuation.checkpointCommit}:head-only.txt`]), "compatible committed change\n");
  const amended = await addToGitArc({
    cwd: repoRoot,
    paths: ["literal[1].txt", "planned-new.tsx", "later-claim.txt", "unrelated.txt"],
    threadId: "thread-one",
  });
  assert.deepEqual(amended.scopePaths, ["later-claim.txt", "literal[1].txt", "planned-new.tsx", "selected.txt", "unrelated.txt"]);
  assert.notEqual((await git(repoRoot, ["rev-parse", `${amended.checkpointCommit}^{tree}`])).trim(), originalTree);
  assert.equal((await git(repoRoot, ["rev-parse", `${compatibleContinuation.checkpointCommit}^`])).trim(), compatibleHead);
  assert.equal((await git(repoRoot, ["rev-parse", `${amended.checkpointCommit}^`])).trim(), compatibleHead);
  await write(repoRoot, "planned-new.tsx", "export default function PlannedNew() {}\n");
  await write(repoRoot, "later-claim.txt", "implementation after claim\n");
  const comparison = await compareGitCheckpoint({
    cwd: repoRoot,
    paths: ["planned-new.tsx", "selected.txt", "unrelated.txt"],
    threadId: "thread-one",
  });
  assert.deepEqual(comparison.changes.map((change) => change.path), ["planned-new.tsx", "selected.txt"]);
  assert.equal(comparison.changes.find((change) => change.path === "planned-new.tsx")?.kind.type, "add");

  await write(repoRoot, "unrelated.txt", "dirty before remove\n");
  await assert.rejects(removeFromGitArc({
    cwd: repoRoot,
    paths: ["unrelated.txt"],
    threadId: "thread-one",
  }), /must be clean against HEAD: unrelated\.txt/u);
  await git(repoRoot, ["restore", "--", "unrelated.txt"]);
  const reduced = await removeFromGitArc({
    cwd: repoRoot,
    paths: ["unrelated.txt"],
    threadId: "thread-one",
  });
  assert.deepEqual(reduced.scopePaths, ["later-claim.txt", "literal[1].txt", "planned-new.tsx", "selected.txt"]);
  assert.equal(await git(repoRoot, ["show", `${reduced.checkpointCommit}:head-only.txt`]), "compatible committed change\n");
  assert.equal((await git(repoRoot, ["rev-parse", `${reduced.checkpointCommit}^`])).trim(), compatibleHead);
  assert.equal(await fs.readFile(path.join(repoRoot, "unrelated.txt"), "utf8"), "unrelated checkpoint\n");
  await assert.rejects(removeFromGitArc({
    cwd: repoRoot,
    paths: ["literal1.txt"],
    threadId: "thread-one",
  }), /must match inherited entries or folders containing them: literal1\.txt/u);

  await assert.rejects(addToGitArc({
    cwd: repoRoot,
    paths: ["selected.txt"],
    threadId: "thread-one",
  }), /already covered/u);

  await write(repoRoot, "deleted.txt", "dirty amendment path\n");
  await assert.rejects(addToGitArc({
    cwd: repoRoot,
    paths: ["deleted.txt"],
    threadId: "thread-one",
  }), /must be clean against HEAD: deleted\.txt/u);
  await git(repoRoot, ["restore", "--", "deleted.txt"]);

  await write(repoRoot, "literal1.txt", "committed after checkpoint\n");
  await git(repoRoot, ["add", "--", "literal1.txt"]);
  await git(repoRoot, ["commit", "-m", "change later planned path"]);
  const laterBaseline = await addToGitArc({
    cwd: repoRoot,
    paths: ["literal1.txt"],
    threadId: "thread-one",
  });
  assert.equal(await git(repoRoot, ["show", `${laterBaseline.checkpointCommit}:literal1.txt`]), "committed after checkpoint\n");

  await git(repoRoot, ["add", "--", "selected.txt"]);
  await git(repoRoot, ["commit", "-m", "commit claimed path"]);
  await assert.rejects(continueGitArc({
    checkpointCommit: laterBaseline.checkpointCommit,
    cwd: repoRoot,
    threadId: "thread-one",
  }), /paths no longer match the arc baseline.*selected\.txt/u);
  await assert.rejects(removeFromGitArc({
    cwd: repoRoot,
    paths: ["literal[1].txt"],
    threadId: "thread-one",
  }), /Retained paths no longer match the arc baseline.*selected\.txt/u);
});

async function checkContinuation(repoRoot: string, threadId: string, originalCheckpoint: string, firstProposalId: string) {
  const extended = await addToGitArc({ cwd: repoRoot, paths: ["unrelated.txt"], threadId });
  assert.deepEqual(extended.scopePaths, ["selected.txt", "unrelated.txt"]);
  assert.notEqual(extended.checkpointCommit, originalCheckpoint);
  // Ownership changes leave proposed snapshots untouched, so they stay committable.
  const readStatus = async (proposalId: string) => (await readGitCheckpointProposal({
    cwd: repoRoot, includeNewer: false, proposalId, threadId,
  })).status;
  assert.equal(await readStatus(firstProposalId), "proposed");
  assert.equal((await controller.findActiveClaim({ cwd: repoRoot, threadId }))?.proposalId, firstProposalId);
  const followed = await controller.continueArc({
    checkpointCommit: originalCheckpoint,
    cwd: repoRoot,
    threadId,
  });
  assert.equal(followed.checkpointCommit, extended.checkpointCommit);

  await write(repoRoot, "unrelated.txt", "follow-up implementation\n");
  // Proposing everything again would swallow the pending proposal's work, so it rejects loudly instead.
  await assert.rejects(createGitCheckpointProposal({
    cwd: repoRoot, description: "", threadId, title: "Everything again",
  }), /already in pending proposal.*selected\.txt.*Stack it/u);
  const secondProposal = await createGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    paths: ["unrelated.txt"],
    threadId,
    title: "Second proposal",
  });
  // Nothing changed ownership, so continuing keeps the same checkpoint instead of minting one.
  const revised = await continueGitArc({ checkpointCommit: extended.checkpointCommit, cwd: repoRoot, threadId });
  assert.deepEqual(revised.scopePaths, extended.scopePaths);
  assert.equal(revised.checkpointCommit, extended.checkpointCommit);
  assert.equal(await readStatus(firstProposalId), "proposed");
  assert.equal(await readStatus(secondProposal.proposalId), "proposed");
  const active = await controller.findActiveClaim({ cwd: repoRoot, threadId });
  assert.equal(active?.checkpointCommit, revised.checkpointCommit);
  assert.deepEqual(active?.proposalIds, [firstProposalId, secondProposal.proposalId]);
  assert.deepEqual((await controller.readStatus({ cwd: repoRoot, threadId })).pending.map(({ proposalId }) => proposalId),
    [firstProposalId, secondProposal.proposalId]);
}

checkpointTest("proposal file sets stay frozen while newer selected edits remain optional", 8, async (bundle) => {
  const fixture = branchFixture(bundle, "frozen");
  const repoRoot = fixture.root;
  const { threadId: frozenThreadId, newerThreadId, cleanThreadId } = fixture.state;
  await assert.rejects(createGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    paths: ["outside.txt"],
    threadId: frozenThreadId,
    title: "Reject outside path",
  }), /must stay within the arc's claimed set: outside\.txt/u);
  const superseded = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: fixture.state.originalProposalId,
    threadId: frozenThreadId,
  });
  assert.equal(superseded.status, "superseded");
  assert.equal(superseded.supersededByProposalId, fixture.state.currentProposalId);
  assert.equal(
    (await controller.findActiveClaim({ cwd: repoRoot, threadId: frozenThreadId }))?.proposalId,
    fixture.state.currentProposalId,
  );
  await write(repoRoot, "selected.txt", "newer version\n");
  await write(repoRoot, "deleted.txt", "newer selected version\n");
  await write(repoRoot, "unrelated.txt", "unrelated staged\n");
  await git(repoRoot, ["add", "--", "unrelated.txt"]);
  await write(repoRoot, "unrelated.txt", "unrelated worktree\n");
  const newerPreview = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: true,
    proposalId: fixture.state.currentProposalId,
    threadId: frozenThreadId,
  });
  assert.equal(newerPreview.includeNewerAvailable, true);
  assert.match(newerPreview.changes[0]?.diff ?? "", /newer version/u);
  assert.deepEqual(newerPreview.paths, ["selected.txt"]);

  const committed = await commitGitCheckpointProposal({
    cwd: repoRoot,
    description: "Frozen proposal",
    includeNewer: false,
    proposalId: fixture.state.currentProposalId,
    threadId: frozenThreadId,
    title: "Commit selected",
  });
  assert.equal(committed.status, "committed");
  assert.equal(await git(repoRoot, ["show", "HEAD:selected.txt"]), "proposed version\n");
  assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), "newer version\n");
  assert.equal(await git(repoRoot, ["show", "HEAD:unrelated.txt"]), "unrelated checkpoint\n");
  assert.equal(await git(repoRoot, ["show", ":unrelated.txt"]), "unrelated staged\n");
  assert.equal(await fs.readFile(path.join(repoRoot, "unrelated.txt"), "utf8"), "unrelated worktree\n");

  const committedNewer = await commitGitCheckpointProposal({
    cwd: repoRoot,
    description: "Includes the selected tweak",
    includeNewer: true,
    proposalId: fixture.state.newerProposalId,
    threadId: newerThreadId,
    title: "Commit newer selected",
  });
  assert.equal(committedNewer.status, "committed");
  assert.equal(await git(repoRoot, ["show", "HEAD:deleted.txt"]), "newer selected version\n");
  // Observed totals describe what landed, newer selected edits included, without hydrating the proposal.
  const newerSummary = (await controller.findLifecycleState({ cwd: repoRoot, threadId: newerThreadId }))
    ?.proposals.find(({ proposalId }) => proposalId === fixture.state.newerProposalId)?.summary;
  assert.deepEqual(newerSummary?.totals, summarizeGitArcChanges(committedNewer.changes));
  assert.equal(await git(repoRoot, ["show", "HEAD:unrelated.txt"]), "unrelated checkpoint\n");
  assert.equal(await git(repoRoot, ["show", ":unrelated.txt"]), "unrelated staged\n");
  assert.equal(await fs.readFile(path.join(repoRoot, "unrelated.txt"), "utf8"), "unrelated worktree\n");

  await git(repoRoot, ["restore", "--", "literal[1].txt"]);
  const reverted = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: fixture.state.cleanProposalId,
    threadId: cleanThreadId,
  });
  assert.equal(reverted.status, "proposed");
  assert.equal(reverted.unavailableReason, null);
  assert.equal(reverted.includeNewerAvailable, true);
});

checkpointTest("manual commits resolve exact proposals without treating committed history as worktree dirt", 7, async (bundle) => {
  const fixture = branchFixture(bundle, "manual");
  const repoRoot = fixture.root;
  const { threadId, proposalId } = fixture.state;

  await write(repoRoot, "unrelated.txt", "other committed work\n");
  await git(repoRoot, ["add", "--", "selected.txt", "unrelated.txt"]);
  await git(repoRoot, ["commit", "-m", "commit proposal with other work"]);

  const resolved = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId,
    threadId,
  });
  assert.equal(resolved.status, "unavailable");
  assert.equal(resolved.unavailableReasonCode, "committed-outside-proposal");

  const cleanComparison = await compareGitCheckpoint({ cwd: repoRoot, threadId });
  assert.deepEqual(cleanComparison.changes.map((change) => change.path), ["selected.txt"]);
  assert.equal(cleanComparison.hasUncommittedChanges, false);

  await write(repoRoot, "selected.txt", "later uncommitted work\n");
  const dirtyComparison = await compareGitCheckpoint({ cwd: repoRoot, threadId });
  assert.equal(dirtyComparison.hasUncommittedChanges, true);
});

checkpointTest("proposals follow selected content across fast-forward and replacement history", 7, async (bundle) => {
  const fixture = branchFixture(bundle, "rebase");
  const repoRoot = fixture.root;
  const {
    compatibleProposalId, conflictProposalId, incompatibleProposalId, replacementProposalId, rootCommit,
    compatibleThreadId, conflictThreadId, incompatibleThreadId, replacementThreadId,
  } = fixture.state;
  await write(repoRoot, "head-moved.txt", "new head\n");
  await git(repoRoot, ["add", "--", "head-moved.txt"]);
  await git(repoRoot, ["commit", "-m", "move head"]);
  const rebasedHead = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();
  const rebased = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: compatibleProposalId,
    threadId: compatibleThreadId,
  });
  assert.equal(rebased.status, "proposed");
  assert.equal(rebased.baseCommit, rebasedHead);
  assert.deepEqual(rebased.changes.map((change) => change.path), ["selected.txt"]);

  const committed = await commitGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    includeNewer: false,
    proposalId: compatibleProposalId,
    threadId: compatibleThreadId,
    title: "Commit selected",
  });
  assert.equal(committed.status, "committed");
  assert.equal((await git(repoRoot, ["rev-parse", "HEAD^"])).trim(), rebasedHead);
  assert.equal(await git(repoRoot, ["show", "HEAD:selected.txt"]), "proposed version\n");

  await write(repoRoot, "deleted.txt", "committed elsewhere\n");
  await git(repoRoot, ["add", "--", "deleted.txt"]);
  await git(repoRoot, ["commit", "-m", "commit selected elsewhere"]);
  const conflicted = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: conflictProposalId,
    threadId: conflictThreadId,
  });
  assert.equal(conflicted.status, "unavailable");
  assert.equal(conflicted.unavailableReasonCode ?? null, null);
  assert.match(conflicted.unavailableReason ?? "", /newer commit changed files/u);

  await git(repoRoot, ["checkout", "--quiet", "--detach", rootCommit]);
  await write(repoRoot, "branch-only.txt", "alternate advance\n");
  await write(repoRoot, "literal[1].txt", "replacement branch conflict\n");
  await git(repoRoot, ["add", "--", "branch-only.txt", "literal[1].txt"]);
  await git(repoRoot, ["commit", "-m", "advance alternate branch"]);
  const replacementHead = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();
  const replacementRebased = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: replacementProposalId,
    threadId: replacementThreadId,
  });
  assert.equal(replacementRebased.status, "proposed");
  assert.equal(replacementRebased.baseCommit, replacementHead);
  assert.deepEqual(replacementRebased.changes.map((change) => change.path), ["unrelated.txt"]);
  const replacementCommitted = await commitGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    includeNewer: false,
    proposalId: replacementProposalId,
    threadId: replacementThreadId,
    title: "Commit replacement-safe work",
  });
  assert.equal(replacementCommitted.status, "committed");
  assert.equal(replacementCommitted.amendability?.status, "unavailable");
  assert.equal((await git(repoRoot, ["rev-parse", "HEAD^"])).trim(), replacementHead);
  assert.equal(await git(repoRoot, ["show", "HEAD:unrelated.txt"]), "replacement proposal version\n");

  const incompatible = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: incompatibleProposalId,
    threadId: incompatibleThreadId,
  });
  assert.equal(incompatible.status, "unavailable");

  await write(repoRoot, "literal[1].txt", "literal checkpoint\n");
  await git(repoRoot, ["add", "--", "literal[1].txt"]);
  await git(repoRoot, ["commit", "-m", "restore proposal path"]);
  const restoredHead = (await git(repoRoot, ["rev-parse", "HEAD"])).trim();
  await write(repoRoot, "literal[1].txt", "alternate-branch proposal version\n");
  const recovered = await readGitCheckpointProposal({
    cwd: repoRoot,
    includeNewer: false,
    proposalId: incompatibleProposalId,
    threadId: incompatibleThreadId,
  });
  assert.equal(recovered.status, "proposed");
  assert.equal(recovered.baseCommit, restoredHead);
  assert.equal(recovered.unavailableReason, null);
  assert.deepEqual(recovered.changes.map((change) => change.path), ["literal[1].txt"]);
  const recoveredCommit = await commitGitCheckpointProposal({
    cwd: repoRoot,
    description: "",
    includeNewer: false,
    proposalId: incompatibleProposalId,
    threadId: incompatibleThreadId,
    title: "Commit recovered proposal",
  });
  assert.equal(recoveredCommit.status, "committed");
  assert.equal(recoveredCommit.amendability?.status, "unavailable");
  assert.equal((await git(repoRoot, ["rev-parse", "HEAD^"])).trim(), restoredHead);
  assert.equal(await git(repoRoot, ["show", "HEAD:literal[1].txt"]), "alternate-branch proposal version\n");
});

test("Git checkpoint controller operations", { concurrency: true }, async (context) => {
  const fixture = await fixtureCache.copy(CHECKPOINT_OPERATIONS_FIXTURE);
  context.after(fixture.dispose);
  const scheduledCases = [...checkpointCases].sort((left, right) => right.priority - left.priority);
  await Promise.all(scheduledCases.map(async ({ name, run }) => (
    await context.test(name, { concurrency: true }, async (childContext) => await run(fixture, childContext))
  )));
});

test("pending proposals in one thread never share live paths", async (context) => {
  const fixture = await fixtureCache.copyFresh(CHECKPOINT_OPERATIONS_FIXTURE);
  context.after(fixture.dispose);
  const { root: repoRoot } = branchFixture(fixture, "additions");
  const identity = { cwd: repoRoot, threadId: "thread-split" };
  const plan = await createGitPlan({ ...identity, intentName: "Split proposals", paths: ["literal1.txt", "unrelated.txt"] });
  await startGitArc({ ...identity, checkpointCommit: plan.checkpointCommit });
  await write(repoRoot, "literal1.txt", "first proposal\n");
  await write(repoRoot, "unrelated.txt", "second proposal\n");
  const first = await createGitCheckpointProposal({ ...identity, description: "", paths: ["literal1.txt"], title: "First" });

  await assert.rejects(
    createGitCheckpointProposal({ ...identity, description: "", title: "Everything" }),
    (error: unknown) => error instanceof GitArcRejectionError
      && error.rejection.reason === "pathsInPendingProposal"
      && error.message.includes(first.proposalId),
  );
  const second = await createGitCheckpointProposal({ ...identity, description: "", paths: ["unrelated.txt"], title: "Second" });
  assert.deepEqual(second.paths, ["unrelated.txt"]);
  // Another pending proposal's files stay out of a revision even once edited past what it captured.
  await write(repoRoot, "literal1.txt", "first revised\n");
  await write(repoRoot, "unrelated.txt", "second edited later\n");
  const revised = await createGitCheckpointProposal({ ...identity, amend: true, amendProposalId: first.proposalId, description: "", title: "" });
  assert.deepEqual(revised.paths, ["literal1.txt"]);
  await assert.rejects(
    createGitCheckpointProposal({ ...identity, amend: true, amendProposalId: revised.proposalId, description: "", paths: ["unrelated.txt"], title: "" }),
    (error: unknown) => error instanceof GitArcRejectionError
      && error.rejection.reason === "pathsInPendingProposal"
      && error.message.includes(second.proposalId),
  );
  const replacement = await createGitCheckpointProposal({
    ...identity, amend: true, amendProposalId: revised.proposalId, description: "", paths: ["literal1.txt"], title: "First replacement",
  });
  assert.deepEqual(replacement.paths, ["literal1.txt"]);
});

test("proposing a folder selects only the claimed files beneath it", async (context) => {
  const fixture = await fixtureCache.copyFresh(CHECKPOINT_OPERATIONS_FIXTURE);
  context.after(fixture.dispose);
  const { root: repoRoot } = branchFixture(fixture, "additions");
  const identity = { cwd: repoRoot, threadId: "thread-folder" };
  const plan = await createGitPlan({ ...identity, intentName: "Folder proposal", paths: ["nested/a.txt", "nested/b.txt"] });
  await startGitArc({ ...identity, checkpointCommit: plan.checkpointCommit });
  await write(repoRoot, "nested/a.txt", "a\n");
  await write(repoRoot, "nested/b.txt", "b\n");
  await write(repoRoot, "nested/unclaimed.txt", "not ours\n");

  await assert.rejects(
    createGitCheckpointProposal({ ...identity, description: "", paths: ["elsewhere"], title: "Outside" }),
    (error: unknown) => error instanceof GitArcRejectionError && error.rejection.reason === "pathsOutsideClaims",
  );
  const proposal = await createGitCheckpointProposal({ ...identity, description: "", paths: ["nested", "nested/a.txt"], title: "Folder" });
  assert.deepEqual(proposal.paths, ["nested/a.txt", "nested/b.txt"]);
});

test("selected restore lands on the arc baseline or a named proposal's version without touching stack refs", async (context) => {
  const fixture = await fixtureCache.copyFresh(CHECKPOINT_OPERATIONS_FIXTURE);
  context.after(fixture.dispose);
  const { root: repoRoot } = branchFixture(fixture, "additions");
  const identity = { cwd: repoRoot, threadId: "thread-restore" };
  const read = async (file: string) => await fs.readFile(path.join(repoRoot, file), "utf8");
  const exists = async (file: string) => await fs.access(path.join(repoRoot, file)).then(() => true, () => false);
  const refs = async () => await git(repoRoot, ["for-each-ref", "--format=%(refname) %(objectname)"]);
  const rejectsWith = async (reason: string, input: { checkpointCommit?: string; confirmRestore?: boolean; paths?: string[] }) => {
    await assert.rejects(
      controller.restore({ ...identity, ...input }),
      (error: unknown) => error instanceof GitArcRejectionError && error.rejection.reason === reason,
    );
  };

  await write(repoRoot, "doomed.txt", "doomed\n");
  await write(repoRoot, "untouched.txt", "untouched\n");
  await git(repoRoot, ["add", "--", "doomed.txt", "untouched.txt"]);
  await git(repoRoot, ["commit", "-m", "restore baseline"]);
  const claimed = ["doomed.txt", "experiment.txt", "shared.txt", "untouched.txt"];
  const plan = await createGitPlan({ ...identity, intentName: "Stacked restore", paths: claimed });
  await startGitArc({ ...identity, checkpointCommit: plan.checkpointCommit });

  await write(repoRoot, "shared.txt", "lower\n");
  await fs.rm(path.join(repoRoot, "doomed.txt"));
  const lower = await createGitCheckpointProposal({ ...identity, description: "", paths: ["doomed.txt", "shared.txt"], title: "Lower" });
  await controller.stackArc({ ...identity, title: "lower layer" });
  await write(repoRoot, "shared.txt", "upper\n");
  const upper = await createGitCheckpointProposal({ ...identity, description: "", paths: ["shared.txt"], title: "Upper" });
  await controller.stackArc({ ...identity, title: "upper layer" });
  const sealedRefs = await refs();

  const experiment = async () => {
    await write(repoRoot, "shared.txt", "experiment\n");
    await write(repoRoot, "untouched.txt", "experiment\n");
    await write(repoRoot, "experiment.txt", "experiment\n");
    await write(repoRoot, "doomed.txt", "experiment\n");
  };

  await experiment();
  const baseline = await controller.restore({ ...identity, paths: claimed });
  assert.deepEqual(baseline.restoredPaths, claimed);
  assert.equal(await read("shared.txt"), "upper\n", "sealed content survives a ref-free restore");
  assert.equal(await read("untouched.txt"), "untouched\n");
  assert.equal(await exists("experiment.txt"), false);
  assert.equal(await exists("doomed.txt"), false, "a path deleted by a sealed layer stays deleted");

  await experiment();
  await controller.restore({ ...identity, checkpointCommit: upper.proposalId, paths: ["shared.txt"] });
  assert.equal(await read("shared.txt"), "upper\n");
  await controller.restore({ ...identity, checkpointCommit: lower.proposalId, paths: ["doomed.txt", "shared.txt"] });
  assert.equal(await read("shared.txt"), "lower\n", "a lower layer's version is what was asked for");
  assert.equal(await exists("doomed.txt"), false, "a path the proposal deleted is removed");
  assert.equal(await refs(), sealedRefs, "restoring only writes the worktree");

  await experiment();
  await write(repoRoot, "nested/unclaimed.txt", "not ours\n");
  await rejectsWith("restorePathsOutsideProposal", { checkpointCommit: lower.proposalId, paths: ["shared.txt", "untouched.txt"] });
  await rejectsWith("pathsOutsideClaims", { paths: ["shared.txt", "nested/unclaimed.txt"] });
  await rejectsWith("pathsOutsideClaims", { paths: ["nested"] });
  await rejectsWith("invalidRestoreRef", { checkpointCommit: lower.proposalId });
  await rejectsWith("invalidRestoreRef", { checkpointCommit: lower.proposalId, confirmRestore: true });
  await rejectsWith("proposalNotFound", { checkpointCommit: "no-such-proposal", paths: ["shared.txt"] });
  assert.equal(await read("shared.txt"), "experiment\n", "a refused restore writes nothing");
  assert.equal(await read("nested/unclaimed.txt"), "not ours\n");

  await assert.rejects(controller.restore({ cwd: repoRoot, paths: ["shared.txt"], threadId: "thread-without-arc" }), /does not own an active Git arc/u);
  assert.equal(await read("shared.txt"), "experiment\n");
});

test("discard drops frozen work without changing the worktree and keeps an inactive successor plan", async (context) => {
  const fixture = await fixtureCache.copyFresh(CHECKPOINT_OPERATIONS_FIXTURE);
  context.after(fixture.dispose);
  for (const [key, expectedPhase] of [["stash", "resolved"], ["stashPlan", "plan"]] as const) {
    const { root: repoRoot, state } = branchFixture(fixture, key);
    const identity = { cwd: repoRoot, threadId: state.threadId };
    await write(repoRoot, "selected.txt", "saved only in stash\n");
    if (key === "stashPlan") {
      await controller.createPlan({ ...identity, intentName: "keep successor", paths: ["selected.txt", "future.txt"] });
    }
    await controller.stashArc(identity);
    assert.equal(await controller.hasSavedArcStashAtRepoRoot(identity), true);
    const before = await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8");
    const discarded = await controller.discardStashedArc(identity);
    assert.equal(await fs.readFile(path.join(repoRoot, "selected.txt"), "utf8"), before);
    assert.equal((await controller.readScope(identity))?.phase, expectedPhase);
    assert.equal(await controller.hasSavedArcStashAtRepoRoot(identity), false);
    assert.equal(await new GitArcClaimLossStore(new WorkbenchGitRepository(repoRoot)).read({ threadId: state.threadId }), null);
    await controller.undoDiscardedStash(identity, discarded);
    assert.equal((await controller.readScope(identity))?.phase, "stashed");
    assert.equal(await controller.hasSavedArcStashAtRepoRoot(identity), true);
  }
});

test("historical full restores on machine worktrees touch only the arc's own scope", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-machine-restore-");
  context.after(async () => await temporary.dispose());
  const drive = path.join(temporary.path, "drive");
  await fs.mkdir(path.join(drive, "a-dir"), { recursive: true });
  const write = async (filePath: string, text: string) => await fs.writeFile(path.join(drive, filePath), text, "utf8");
  await write("a.txt", "a checkpoint\n");
  await write("b.txt", "b checkpoint\n");
  await ensureMachineGitWorktree(drive, path.join(temporary.path, "machine-git"));
  await controller.absorbMachineBaseline({ cwd: drive, paths: ["a.txt", "a-dir", "b.txt"], adoptPaths: [] });
  const identity = { cwd: drive, threadId: "machine-thread" };
  const plan = await createGitPlan({ ...identity, intentName: "Machine plan", paths: ["a.txt", "a-dir"] });
  assert.ok("checkpointCommit" in plan);
  await startGitArc({ ...identity, checkpointCommit: plan.checkpointCommit });
  const arc = await controller.findActiveClaim(identity);
  assert.ok(arc);
  await releaseGitArc({ ...identity, disown: false });

  await write("a.txt", "a later\n");
  await write("a-dir/new.txt", "made later\n");
  await write("b.txt", "b outside edit\n");
  await controller.restore({ ...identity, checkpointCommit: arc.checkpointCommit, confirmRestore: true });

  assert.equal(await fs.readFile(path.join(drive, "a.txt"), "utf8"), "a checkpoint\n");
  await assert.rejects(fs.stat(path.join(drive, "a-dir", "new.txt")), { code: "ENOENT" });
  assert.equal(await fs.readFile(path.join(drive, "b.txt"), "utf8"), "b outside edit\n");
});
