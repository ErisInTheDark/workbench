/* Exports: none. Shared-state batteries protect ownership, diagnostics, read purity, acceptance, selected disown, lost finished-proposal content, and atomic publication with real Git. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, test, type TestContext } from "node:test";
import { promisify } from "node:util";

import GitArcPublishState from "./GitArcPublishState";
import GitIndexLock from "./GitIndexLock";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { GitArcProposalAlreadyCommittedError } from "workbench-shared/workbench/git/git-arc-failures";
import createGitArcStartDiagnosticError, { GitArcStartDiagnosticError } from "./git-arc-start-diagnostics";
import { GitCheckpointDirtyPathsError } from "./GitArcPlanController";
import GitArcRegistry, { GitArcCollisionError } from "./GitArcRegistry";
import GitCheckpointStore, { GitCheckpointMissingObjectError } from "./GitCheckpointStore";
import GitTestFixtureCache, { type GitTestFixtureCopy, type GitTestFixtureSpec } from "./GitTestFixtureCache";
import { CONTROLLER_BASE_FIXTURE, CONTROLLER_OPERATIONS_FIXTURE, type ControllerFixtureState } from "./GitArcControllerTestFixtures";
import { proposalMessage, proposalNamespace } from "workbench-shared/workbench/git/git-arc-storage";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitHistoryRewriter from "./WorkbenchGitHistoryRewriter";

const execFileAsync = promisify(execFile);
const fixtureCache = new GitTestFixtureCache();
type ControllerFixture = GitTestFixtureCopy<ControllerFixtureState>;
let controllerOperationsFixture: ControllerFixture | null = null;
before(async () => {
  controllerOperationsFixture = await fixtureCache.copy(CONTROLLER_OPERATIONS_FIXTURE);
}, { timeout: 30_000 });
after(async () => {
  await controllerOperationsFixture?.dispose();
});
type ControllerBranch<Key extends keyof ControllerFixtureState> = {
  repository: WorkbenchGitRepository;
  root: string;
  source: string;
  state: ControllerFixtureState[Key];
};
const controllerCases = new Map<keyof ControllerFixtureState, {
  name: string;
  run: (fixture: ControllerFixture, context: TestContext) => Promise<void>;
}>();

function controllerTest<Key extends keyof ControllerFixtureState>(
  key: Key,
  name: string,
  run: (fixture: ControllerBranch<Key>, context: TestContext) => Promise<void>,
) {
  controllerCases.set(key, {
    name,
    run: async (fixture, context) => {
      const state = fixture.state[key];
      const source = path.join(fixture.bundleRoot, state.root);
      await run({ repository: new WorkbenchGitRepository(source), root: fixture.bundleRoot, source, state }, context);
    },
  });
}

async function checkClaimLoss({ source }: ControllerBranch<"workspace">) {
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: source, threadId: "adopt-thread" };
  await fs.writeFile(path.join(source, "one.txt"), "boundary\n");
  await controller.releaseArc({ ...identity, disown: true });
  assert.deepEqual((await controller.compare(identity)).changes, []);
  await fs.writeFile(path.join(source, "one.txt"), "after boundary\n");
  await fs.writeFile(path.join(source, "two.txt"), "unrelated\n");
  const snapshot = await controller.createInspectionSnapshot(source);
  const [comparison, diff, explicitDiff] = await Promise.all([
    controller.compare(identity, snapshot),
    controller.diff(identity, snapshot),
    controller.diff({ ...identity, paths: ["one.txt"] }, snapshot),
  ]);
  assert.deepEqual(comparison.changes.map(({ path }) => path), ["one.txt"]);
  assert.match(diff.diff, /-boundary\n\+after boundary/u);
  assert.doesNotMatch(diff.diff, /unrelated/u);
  assert.equal(explicitDiff.diff, diff.diff);
}

controllerTest("status", "status and proposal reads preserve pending state, materialisation boundaries and accepted receipts", async (fixture) => {
  const { repository, source, state } = fixture;
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: source, threadId: "partial-thread" };
  const proposal = { proposalId: state.proposalId };
  const before = await repository.listRefsWithValues("refs/worktree");
  const pending = await controller.readStatus(identity);
  assert.deepEqual(pending.pending, [{ proposalId: proposal.proposalId, title: "change one" }]);
  assert.deepEqual(pending.dirtyClaims, [], "fully proposed changes are not unproposed dirt");
  assert.deepEqual(pending.cleanClaims, ["two.txt"]);
  const resolvedIds: string[] = [];
  const mappedController = new WorkbenchGitCheckpointController(undefined, async ({ threadId }) => {
    resolvedIds.push(threadId);
    return threadId === "provider-partial-thread" || threadId === "partial-thread"
      ? { nativeThreadId: "provider-partial-thread", threadId: "partial-thread" }
      : { nativeThreadId: threadId, threadId };
  });
  assert.deepEqual(
    await mappedController.readStatus({ ...identity, threadId: "provider-partial-thread" }),
    pending,
  );
  assert.ok(resolvedIds.includes("provider-partial-thread"));
  assert.ok(resolvedIds.includes("partial-thread"));
  assert.deepEqual(await repository.listRefsWithValues("refs/worktree"), before);
  await fs.writeFile(path.join(source, "one.txt"), "edited beyond proposal\n");
  assert.deepEqual((await controller.readStatus(identity)).dirtyClaims, ["one.txt"]);
  await fs.writeFile(path.join(source, "one.txt"), "one\n");
  await fs.unlink(path.join(source, "added.txt"));
  assert.deepEqual((await controller.readStatus(identity)).pending, pending.pending);
  const cancelled = await controller.getProposal({ ...identity, ...proposal, includeNewer: true });
  assert.equal(cancelled.status, "proposed");
  assert.deepEqual(cancelled.changes, []);
  await assert.rejects(controller.commitProposal({
    ...identity, ...proposal, includeNewer: true, title: "cancelled changes", description: "",
  }), /no changes/i);
  await fs.writeFile(path.join(source, "one.txt"), "proposed content\n");
  await checkProposalReadPurity(fixture);
  const acceptedHead = await repository.currentHead();
  const accepted = await controller.readStatus(identity);
  assert.deepEqual(accepted.accepted, [{ proposalId: proposal.proposalId, title: "change one", commitSha: acceptedHead }]);
  assert.deepEqual(accepted.recovery.map(({ kind, paths }) => ({ kind, paths })), [{
    kind: "lost",
    paths: ["added.txt", "one.txt", "two.txt"],
  }], "all-clean acceptance reports the cleared ownership boundary");
  assert.deepEqual(accepted.cleanClaims, []);
  await controller.createPlan({ ...identity, intentName: "next", paths: ["two.txt"] });
  assert.deepEqual((await controller.readStatus(identity)).accepted, accepted.accepted);
  await controller.startArc(identity);
  const restarted = await controller.readStatus(identity);
  assert.deepEqual(restarted.accepted, []);
  assert.deepEqual(restarted.recovery, []);
});

controllerTest("workspace", "workspace status, recent dirt and claim loss reuse one ownership history", async (fixture) => {
  const { source } = fixture;
  const controller = new WorkbenchGitCheckpointController();
  const other = { cwd: source, threadId: "adopt-thread" };
  await fs.writeFile(path.join(source, "one.txt"), "other work\n");
  await fs.mkdir(path.join(source, "nested"));
  await fs.writeFile(path.join(source, "nested", "child.txt"), "owned child\n");
  await fs.rm(path.join(source, "two.txt"));
  await fs.writeFile(path.join(source, "old.txt"), "old\n");
  await fs.utimes(path.join(source, "old.txt"), new Date(0), new Date(0));
  const status = await controller.readStatus({ ...other, threadId: "no-lifecycle" });
  assert.deepEqual(status.unclaimedDirt, ["old.txt", "two.txt"]);
  assert.deepEqual(status.dirtyClaims, []);
  assert.deepEqual(status.recovery, []);
  assert.deepEqual((await controller.readStatus(other)).dirtyClaims, ["nested", "one.txt"]);
  await checkRecentWorkspaceDirt(fixture);
  await checkClaimLoss(fixture);
});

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

async function advanceHead(repository: WorkbenchGitRepository, message: string) {
  const head = await repository.currentHead();
  const headRef = await repository.symbolicHead();
  assert.ok(headRef);
  const commit = await repository.createCommitFromTree(await repository.resolveTree(head), head, message);
  await repository.updateRefs([{ newValue: commit, oldValue: head, ref: headRef }]);
  return commit;
}

controllerTest("registry", "registry ownership preserves overlap, release, idempotence and stale-replacement safeguards", async ({ repository, source }) => {
  const registry = new GitArcRegistry(repository);
  const checkpointCommit = await repository.currentHead();
  const contenders = await Promise.allSettled([
    registry.claim({
      checkpointCommit,
      claimedPaths: ["one.txt"],
      intentDescription: "",
      intentName: "change one",
      proposalId: null,
      threadId: "thread-one",
    }),
    new GitArcRegistry(repository).claim({
      checkpointCommit,
      claimedPaths: ["one.txt"],
      intentDescription: "",
      intentName: "change one too",
      proposalId: null,
      threadId: "thread-two",
    }),
  ]);
  assert.equal(contenders.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(contenders.filter(({ status }) => status === "rejected").length, 1);
  const owner = (await registry.list())[0]!;
  await assert.rejects(registry.claim({
    checkpointCommit,
    claimedPaths: ["one.txt", "two.txt"],
    intentDescription: "inspect overlap",
    intentName: "change both",
    proposalId: null,
    threadId: "thread-three",
  }), /overlap active sibling work.*one\.txt/u);

  await registry.claim({
    checkpointCommit,
    claimedPaths: ["two.txt"],
    intentDescription: "change the independent file",
    intentName: "change two",
    proposalId: null,
    threadId: "thread-three",
  });
  assert.equal((await registry.read()).state.entries.length, 2);
  await registry.release({ threadId: owner.threadId });
  assert.equal(await registry.find({ threadId: owner.threadId }), null);
  assert.equal(await fs.readFile(path.join(source, "one.txt"), "utf8"), "one\n");
  await checkRegistryRetries(repository);
});

async function checkRegistryRetries(repository: WorkbenchGitRepository) {
  const registry = new GitArcRegistry(repository);
  const initialCheckpoint = await repository.currentHead();
  const initial = await registry.claim({
    checkpointCommit: initialCheckpoint,
    claimedPaths: ["two.txt"],
    intentDescription: "",
    intentName: "change one",
    proposalId: null,
    threadId: "thread-three",
  });
  assert.deepEqual(await registry.claim({
    checkpointCommit: initialCheckpoint,
    claimedPaths: ["two.txt"],
    intentDescription: "ignored retry text",
    intentName: "ignored retry name",
    proposalId: null,
    threadId: "thread-three",
  }), initial);
  await assert.rejects(registry.claim({
    checkpointCommit: "1".repeat(40),
    claimedPaths: ["two.txt"],
    intentDescription: "",
    intentName: "different arc",
    proposalId: null,
    threadId: "thread-three",
  }), /already owns a different active Git arc/u);

  const replacement = await registry.prepareClaim({
    checkpointCommit: "2".repeat(40),
    claimedPaths: ["two.txt"],
    intentDescription: "",
    intentName: "continued arc",
    proposalId: null,
    threadId: "thread-three",
  }, { expectedCheckpointCommit: initialCheckpoint });
  assert.ok(replacement.updates.length);
  await repository.updateRefs(replacement.updates);
  await assert.rejects(registry.prepareClaim({
    checkpointCommit: "3".repeat(40),
    claimedPaths: ["two.txt"],
    intentDescription: "",
    intentName: "stale continuation",
    proposalId: null,
    threadId: "thread-three",
  }, { expectedCheckpointCommit: initialCheckpoint }), /active Git arc changed/u);
}

async function checkRemoteFailures(local: ControllerBranch<"remote">) {
  await git(local.source, ["remote", "set-url", "origin", path.join(local.root, "missing.git")]);
  const head = await local.repository.currentHead();
  const state = await new GitArcPublishState(local.repository).classifyCommit(head);
  assert.equal(state.kind, "unknown");
  if (state.kind === "unknown") assert.match(state.reason, /Unable to refresh remote refs/u);
  await git(local.source, ["checkout", "--detach", "--quiet"]);
  assert.deepEqual(
    await new WorkbenchGitHistoryRewriter(local.repository).classifyAmendability(head, { refresh: false }),
    { reason: "Detached HEAD is unsafe for an amend.", status: "unavailable" },
  );
}

controllerTest("empty", "empty and ignored plans preserve visibility and no-op boundaries", async ({ source }) => {
  const controller = new WorkbenchGitCheckpointController();
  const plan = await controller.createPlan({
    cwd: source,
    intentName: "empty diagnostic plan",
    paths: [],
    threadId: "empty-plan-thread",
  });

  assert.deepEqual(plan.scopePaths, []);
  const states = await controller.listPlanStates({ cwd: source });
  assert.equal(states.length, 1);
  assert.deepEqual(states[0], {
    checkpointCommit: plan.checkpointCommit,
    intentDescription: "",
    intentName: "empty diagnostic plan",
    scopePaths: [],
    threadId: "empty-plan-thread",
    updatedAt: states[0]?.updatedAt,
  });
  await assert.rejects(controller.startArc({
    checkpointCommit: plan.checkpointCommit,
    cwd: source,
    threadId: "empty-plan-thread",
  }), (error: Error) => {
    assert.ok(error instanceof GitArcRejectionError);
    assert.deepEqual(error.rejection, { reason: "emptyPlan" });
    return true;
  });
  await fs.writeFile(path.join(source, ".gitignore"), "ignored/\n", "utf8");
  const ignoredPlan = await controller.createPlan({
    cwd: source,
    intentName: "skip ignored plan",
    paths: ["ignored/generated.ts"],
    threadId: "ignored-plan-thread",
  });
  assert.equal(ignoredPlan.kind, "noop");
  assert.equal(ignoredPlan.noOp, true);
  assert.equal(ignoredPlan.checkpointCommit, "");
  assert.equal(ignoredPlan.repoRoot, source);
  assert.deepEqual(ignoredPlan.scopePaths, []);
  assert.deepEqual(ignoredPlan.skippedIgnoredPaths, ["ignored/generated.ts"]);
  assert.equal(await controller.findPlanState({
    cwd: source, threadId: "ignored-plan-thread",
  }), null);
  const ignoredStart = await controller.createAndStartPlan({
    cwd: source,
    intentName: "skip ignored plan start",
    paths: ["ignored/generated.ts"],
    threadId: "ignored-plan-start-thread",
  });
  assert.equal(ignoredStart.kind, "noop");
  assert.deepEqual(ignoredStart.skippedIgnoredPaths, ["ignored/generated.ts"]);
  assert.equal(await controller.findLifecycleState({
    cwd: source, threadId: "ignored-plan-start-thread",
  }), null);

  const mixedStart = await controller.createAndStartPlan({
    cwd: source,
    intentName: "skip ignored start member",
    paths: ["ignored/generated.ts", "two.txt"],
    threadId: "mixed-plan-start-thread",
  });
  assert.equal(mixedStart.kind, "arc");
  assert.deepEqual(mixedStart.scopePaths, ["two.txt"]);
  assert.deepEqual(mixedStart.skippedIgnoredPaths, ["ignored/generated.ts"]);

  const mixedPlan = await controller.createPlan({
    cwd: source,
    intentName: "skip ignored plan member",
    paths: ["ignored/generated.ts", "one.txt"],
    threadId: "mixed-plan-thread",
  });
  assert.equal(mixedPlan.kind, "plan");
  assert.deepEqual(mixedPlan.scopePaths, ["one.txt"]);
  assert.deepEqual(mixedPlan.skippedIgnoredPaths, ["ignored/generated.ts"]);
});

controllerTest("legacy", "v3 plans and legacy activation preserve adoption, drift and ownership", async ({ repository, source, state }) => {
  const controller = new WorkbenchGitCheckpointController();
  const inspectionIdentity = { cwd: source, threadId: "no-arc-inspection" };
  await fs.writeFile(path.join(source, "ordinary.txt"), "selected edit\n");
  await fs.writeFile(path.join(source, "unselected.txt"), "unselected edit\n");
  try {
    const selected = await controller.diff({ ...inspectionIdentity, paths: ["ordinary.txt"] });
    assert.equal(selected.phase, "workspace");
    assert.deepEqual(selected.scopePaths, ["ordinary.txt"]);
    assert.match(selected.diff, /new file mode 100644/u);
    assert.match(selected.diff, /\+selected edit/u);
    assert.doesNotMatch(selected.diff, /unselected edit/u);
    assert.equal(await new GitArcRegistry(repository).find({ threadId: inspectionIdentity.threadId }), null);
    await assert.rejects(controller.diff(inspectionIdentity), /active Git arc/u);
  } finally {
    await fs.unlink(path.join(source, "ordinary.txt"));
    await fs.unlink(path.join(source, "unselected.txt"));
  }
  await fs.writeFile(path.join(source, "duplicate.txt"), "intentional duplicate work\n");
  const duplicate = await controller.createPlan({
    adoptPaths: ["duplicate.txt"],
    cwd: source,
    intentName: "duplicate adoption",
    paths: ["duplicate.txt"],
    threadId: "overlap-thread",
  });
  const duplicateCheckpoint = await new GitCheckpointStore(repository).readCheckpoint("overlap-thread", duplicate.checkpointCommit);
  assert.deepEqual(duplicateCheckpoint.metadata?.scopePaths, ["duplicate.txt"]);
  assert.deepEqual(duplicateCheckpoint.metadata?.adoptedPaths, ["duplicate.txt"]);
  const overlappingEdit = await controller.editPlanClaims({
    addPaths: ["duplicate.txt"],
    adoptPaths: ["duplicate.txt"],
    cwd: source,
    inherit: true,
    intentName: "overlapping plan operations",
    threadId: "overlap-thread",
  });
  assert.deepEqual(overlappingEdit.scopePaths, ["duplicate.txt"]);
  assert.ok("checkpointCommit" in overlappingEdit);
  const editedCheckpoint = await new GitCheckpointStore(repository).readCheckpoint("overlap-thread", overlappingEdit.checkpointCommit);
  assert.deepEqual(editedCheckpoint.metadata?.adoptedPaths, ["duplicate.txt"]);
  await fs.mkdir(path.join(source, "folder"));
  await fs.writeFile(path.join(source, "folder", "file.txt"), "intentional nested work\n");
  const nested = await controller.createPlan({
    adoptPaths: ["folder/file.txt"],
    cwd: source,
    intentName: "nested adoption",
    paths: ["folder"],
    threadId: "nested-adoption-thread",
  });
  const nestedCheckpoint = await new GitCheckpointStore(repository).readCheckpoint("nested-adoption-thread", nested.checkpointCommit);
  assert.deepEqual(nestedCheckpoint.metadata?.scopePaths, ["folder"]);
  assert.deepEqual(nestedCheckpoint.metadata?.adoptedPaths, ["folder/file.txt"]);
  const reverseNested = await controller.createPlan({
    adoptPaths: ["folder"],
    cwd: source,
    intentName: "reverse nested adoption",
    paths: ["folder/file.txt"],
    threadId: "reverse-nested-adoption-thread",
  });
  const reverseNestedCheckpoint = await new GitCheckpointStore(repository).readCheckpoint(
    "reverse-nested-adoption-thread",
    reverseNested.checkpointCommit,
  );
  assert.deepEqual(reverseNestedCheckpoint.metadata?.scopePaths, ["folder"]);
  assert.deepEqual(reverseNestedCheckpoint.metadata?.adoptedPaths, ["folder"]);
  await assert.rejects(controller.removeFromPlan({
    cwd: source,
    paths: ["folder/file.txt"],
    threadId: "nested-adoption-thread",
  }), (error: unknown) => {
    assert(error instanceof GitCheckpointDirtyPathsError);
    assert.deepEqual(error.dirtyPaths, ["folder/file.txt"]);
    return true;
  });
  const startedNested = await controller.startArc({
    checkpointCommit: nested.checkpointCommit,
    cwd: source,
    threadId: "nested-adoption-thread",
  });
  assert.deepEqual(startedNested.scopePaths, ["folder/file.txt"]);
  const startedNestedEntry = await new GitArcRegistry(repository).find({ threadId: "nested-adoption-thread" });
  assert.equal(startedNestedEntry?.phase, "active");
  assert.deepEqual(startedNestedEntry?.claimedPaths, ["folder/file.txt"]);
  await assert.rejects(controller.startArc({
    checkpointCommit: "deadbeef",
    cwd: source,
    threadId: "missing-ref-thread",
  }), (error: unknown) => {
    assert(error instanceof GitCheckpointMissingObjectError);
    assert.equal(error.requestedRef, "deadbeef");
    return true;
  });
  await assert.rejects(controller.createPlan({
    adoptPaths: ["one.txt"],
    cwd: source,
    intentName: "clean adoption",
    paths: [],
    threadId: "clean-thread",
  }), /clean against current HEAD/u);
  const original = await controller.createPlan({
    cwd: source,
    intentName: "fresh plan",
    paths: ["one.txt"],
    threadId: "preserved-plan-thread",
  });
  await fs.rm(path.join(source, "one.txt"));
  await git(source, ["add", "-A"]);
  await git(source, ["commit", "--quiet", "-m", "delete planned one"]);
  const causalCommit = await repository.currentHead();
  const replacement = await controller.createPlan({
    cwd: source,
    intentName: "restate the plan",
    paths: ["one.txt"],
    threadId: "preserved-plan-thread",
  });
  assert.deepEqual(replacement.planningDrift?.paths, ["one.txt"]);
  assert.equal(replacement.planningDrift?.previousRef, original.checkpointCommit);
  const replacementCheckpoint = await new GitCheckpointStore(repository).readCheckpoint(
    "preserved-plan-thread",
    replacement.checkpointCommit,
  );
  assert.equal(replacementCheckpoint.parent, causalCommit);
  const historical = await controller.diff({
    cwd: source,
    paths: ["one.txt"],
    ref: original.checkpointCommit,
    threadId: "preserved-plan-thread",
  });
  assert.match(historical.diff, /deleted file/u);
  const refreshed = await controller.addToPlan({
    cwd: source,
    paths: ["one.txt"],
    threadId: "preserved-plan-thread",
  });
  assert.deepEqual(refreshed.scopePaths, ["one.txt"]);
  assert.deepEqual(refreshed.planningDrift?.paths, []);
  await controller.startArc({
    checkpointCommit: refreshed.checkpointCommit,
    cwd: source,
    threadId: "preserved-plan-thread",
  });

  await fs.writeFile(path.join(source, "one.txt"), "legacy implementation\n");
  await fs.writeFile(path.join(source, "two.txt"), "legacy implementation\n");
  const adopted = await controller.startArc({
    checkpointCommit: state.legacyCommit,
    cwd: source,
    threadId: "legacy-thread",
  });
  assert.deepEqual(adopted.changes.map((change) => change.path), ["two.txt"]);
  const active = await new GitArcRegistry(repository).find({ threadId: "legacy-thread" });
  assert.equal(active?.checkpointCommit, state.legacyCommit);
  assert.deepEqual(active?.claimedPaths, ["two.txt"]);
});

controllerTest("diagnostics", "activation diagnostics preserve scoped drift, causal history and collision precedence", async (fixture) => {
  const { source, state } = fixture;
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: source, threadId: "comparison-thread" };
  const plan = { checkpointCommit: state.planCheckpoint };
  const addedPaths = state.addedPaths;

  const compared = await controller.compare({ ...identity, ref: plan.checkpointCommit });
  await assert.rejects(controller.startArc(identity), (error: unknown) => {
    assert(error instanceof GitArcStartDiagnosticError);
    assert.deepEqual(error.details.comparison, compared.changes.map(({ diff: _diff, ...change }) => ({
      ...change, kind: change.kind.type, binary: change.path === "nested/data.bin",
    })));
    const additions = compared.changes.reduce((sum, change) => sum + change.additions, 0);
    const deletions = compared.changes.reduce((sum, change) => sum + change.deletions, 0);
    assert.equal(additions, 28);
    assert.equal(deletions, 3);
    assert.match(error.message, /total \+28 -3 \(31 changed lines\)/u);
    for (const filePath of addedPaths) assert.ok(error.message.includes(filePath));
    assert.doesNotMatch(error.message, /unrelated\.txt|patch-only-secret|GIT binary patch/u);
    assert.match(error.message, /nested\/data\.bin[^\n]*binary/u);
    return true;
  });
  await fs.writeFile(path.join(source, "one.txt"), "committed\npatch-only-secret\n");
  await fs.writeFile(path.join(source, "two.txt"), "two\n");
  await checkCausalDiagnostics(fixture);
});

async function checkCausalDiagnostics({ repository, source, state }: ControllerBranch<"diagnostics">) {
  const planPaths = ["claimed-dirty.txt", "one.txt", "three.txt", "two.txt"];
  const { planHead, relevantCommit } = state;

  await new GitArcRegistry(repository).claim({
    checkpointCommit: await repository.currentHead(),
    claimedPaths: ["claimed-dirty.txt", "two.txt"],
    intentDescription: "",
    intentName: "claim sibling paths",
    proposalId: null,
    threadId: "sibling-thread",
  });
  await fs.writeFile(path.join(source, "claimed-dirty.txt"), "owned dirt\n");
  await fs.writeFile(path.join(source, "three.txt"), "adoptable dirt\n");

  const currentHead = await repository.currentHead();
  const currentTree = await repository.writeScopedWorktreeTree(planPaths);
  const snapshotDrift = await repository.listChangedPaths(planHead, currentTree, planPaths);
  const error = await createGitArcStartDiagnosticError({
    adoptedPaths: [],
    currentHead,
    currentTree,
    planBaseCommit: planHead,
    planCheckpointCommit: planHead,
    planPaths,
    registryEntries: await new GitArcRegistry(repository).list(),
    repository,
    snapshotDrift,
    threadId: "target-thread",
  });
  assert(error instanceof GitArcStartDiagnosticError);
  assert.deepEqual(error.details.dirtyUnclaimedPaths, ["three.txt"]);
  assert.deepEqual(error.details.collisions.map(({ entry }) => entry.threadId), ["sibling-thread"]);
  assert.match(error.message, /New commits affecting planned files:/u);
  assert.match(error.message, new RegExp(`${relevantCommit.slice(0, 8)}[^\\n]*change planned one[\\s\\S]*one\\.txt`, "u"));
  assert.doesNotMatch(error.message, /unrelated housekeeping|unrelated\.txt/u);
  assert.match(error.message, /Planned paths claimed by other arcs:[\s\S]*`sibling-thread` claim sibling paths/u);
  assert.match(error.message, /claims `two\.txt` through planned path `two\.txt`/u);
  assert.match(error.message, /claims `claimed-dirty\.txt` through planned path `claimed-dirty\.txt`/u);
  assert.deepEqual(error.details.dirtyUnclaimedPaths, ["three.txt"]);

  const controller = new WorkbenchGitCheckpointController();
  const claimedPlan = await controller.createPlan({
    cwd: source,
    intentName: "start claimed path",
    paths: ["claimed-dirty.txt"],
    threadId: "target-thread",
  });
  const assertSiblingCollision = (collisionError: unknown) => {
    assert(collisionError instanceof GitArcCollisionError);
    assert.equal(collisionError.collisions[0]?.entry.threadId, "sibling-thread");
    assert.deepEqual(collisionError.collisions[0]?.overlaps, [{
      claimedPath: "claimed-dirty.txt",
      requestedPath: "claimed-dirty.txt",
    }]);
    return true;
  };
  const baseline = await new GitArcRegistry(repository).find({ threadId: "target-thread" });
  await fs.writeFile(path.join(source, "claimed-dirty.txt"), "sibling changed this after publication\n");
  await assert.rejects(controller.startArc({
    checkpointCommit: claimedPlan.checkpointCommit,
    cwd: source,
    threadId: "target-thread",
  }), assertSiblingCollision);
  await assert.rejects(controller.createAndStartPlan({
    cwd: source,
    intentName: "start sibling-owned dirt",
    paths: ["claimed-dirty.txt"],
    threadId: "direct-start-thread",
  }), assertSiblingCollision);
  await assert.rejects(controller.adoptIntoPlan({
    cwd: source,
    paths: ["claimed-dirty.txt"],
    threadId: "target-thread",
  }), assertSiblingCollision);
  await controller.createAndStartPlan({
    cwd: source,
    intentName: "extend active claim",
    paths: ["unrelated.txt"],
    threadId: "add-thread",
  });
  await assert.rejects(controller.addToArc({
    cwd: source,
    paths: ["claimed-dirty.txt"],
    threadId: "add-thread",
  }), assertSiblingCollision);
  assert.deepEqual(await new GitArcRegistry(repository).find({ threadId: "target-thread" }), baseline);
  await new GitArcRegistry(repository).release({ threadId: "sibling-thread" });
  await assert.rejects(controller.startArc({
    checkpointCommit: claimedPlan.checkpointCommit, cwd: source, threadId: "target-thread",
  }), (failure: unknown) => {
    assert(failure instanceof GitArcStartDiagnosticError);
    assert.deepEqual(failure.details.collisions, []);
    assert.deepEqual(failure.details.snapshotDrift, ["claimed-dirty.txt"]);
    return true;
  });
  assert.deepEqual(await new GitArcRegistry(repository).find({ threadId: "target-thread" }), baseline);
  assert.match(error.message, /git_arc_wait/u);
  assert.doesNotMatch(error.message, /git_arc_diff|git_plan_claims|git_plan_start/u);
  const identity = { cwd: source, threadId: "historical-start-thread" };
  const arc = await controller.createAndStartPlan({ ...identity, intentName: "historical activation", paths: ["one.txt"] });
  const registry = new GitArcRegistry(repository);
  await registry.release(identity);
  await controller.createAndStartPlan({ cwd: source, threadId: "historical-sibling", intentName: "sibling work", paths: ["one.txt"] });
  await fs.writeFile(path.join(source, "one.txt"), "sibling changed the historical snapshot\n");
  await assert.rejects(controller.startArc({ ...identity, checkpointCommit: arc.checkpointCommit }), GitArcCollisionError);
  assert.equal(await registry.find(identity), null);
  await registry.release({ threadId: "historical-sibling" });
  await assert.rejects(controller.startArc({ ...identity, checkpointCommit: arc.checkpointCommit }), GitArcStartDiagnosticError);
  assert.equal(await registry.find(identity), null);
}

controllerTest("adoption", "adoption preserves snapshot, ignored-deletion, index and collision boundaries", async (fixture) => {
  const { repository, source } = fixture;
  await checkLiveClaims(source);
  await checkInspectionSnapshot(source);
  await fs.writeFile(path.join(source, "one.txt"), "one\n");
  const controller = new WorkbenchGitCheckpointController();
  await fs.writeFile(path.join(source, "two.txt"), "modified two\n");
  await fs.rm(path.join(source, "deleted.txt"));
  await fs.writeFile(path.join(source, "untracked.txt"), "new work\n");
  await fs.writeFile(path.join(source, "staged.txt"), "staged work\n");
  await fs.writeFile(path.join(source, ".gitignore"), "ignored/\nignored-delete/\n", "utf8");
  await git(source, ["add", "staged.txt"]);
  const [stagedBefore, activeBeforeIgnoredAdopt] = await Promise.all([
    git(source, ["diff", "--cached", "--binary"]),
    new GitArcRegistry(repository).find({ threadId: "adopt-thread" }),
  ]);
  const ignoredAdoption = await controller.adoptIntoArc({
    cwd: source,
    paths: ["ignored/generated.ts"],
    threadId: "adopt-thread",
  });
  assert.equal(ignoredAdoption.kind, "noop");
  assert.deepEqual(ignoredAdoption.skippedIgnoredPaths, ["ignored/generated.ts"]);
  assert.deepEqual(
    await new GitArcRegistry(repository).find({ threadId: "adopt-thread" }),
    activeBeforeIgnoredAdopt,
  );

  const adopted = await controller.adoptIntoArc({
    cwd: source,
    paths: ["two.txt", "deleted.txt", "ignored/generated.ts", "untracked.txt"],
    threadId: "adopt-thread",
  });
  assert.deepEqual(adopted.scopePaths, ["deleted.txt", "one.txt", "two.txt", "untracked.txt"]);
  assert.deepEqual(adopted.skippedIgnoredPaths, ["ignored/generated.ts"]);
  const [active, checkpointRef, two, untracked, , stagedAfter, compared] = await Promise.all([
    new GitArcRegistry(repository).find({ threadId: "adopt-thread" }),
    repository.readRef(adopted.checkpointRef),
    fs.readFile(path.join(source, "two.txt"), "utf8"),
    fs.readFile(path.join(source, "untracked.txt"), "utf8"),
    assert.rejects(fs.access(path.join(source, "deleted.txt"))),
    git(source, ["diff", "--cached", "--binary"]),
    controller.compare({ cwd: source, threadId: "adopt-thread" }),
  ]);
  assert.equal(active?.checkpointCommit, adopted.checkpointCommit);
  assert.equal(checkpointRef, adopted.checkpointCommit);
  assert.equal(two, "modified two\n");
  assert.equal(untracked, "new work\n");
  assert.equal(stagedAfter, stagedBefore);
  assert.deepEqual(compared.changes.map((change) => change.path), ["deleted.txt", "two.txt", "untracked.txt"]);
  await assert.rejects(controller.adoptIntoArc({
    cwd: source,
    paths: ["staged.txt"],
    threadId: "missing-thread",
  }), /does not own an active Git arc/u);
  await assert.rejects(controller.adoptIntoArc({
    cwd: source,
    paths: ["one.txt"],
    threadId: "adopt-thread",
  }), /Adoption requires unclaimed paths/u);
  await assert.rejects(controller.adoptIntoArc({
    cwd: source,
    paths: ["clean-missing.txt"],
    threadId: "adopt-thread",
  }), /Adoption requires dirty unclaimed paths: clean-missing\.txt/u);

  const ignoredDeletionProposal = await controller.createProposal({
    cwd: source,
    description: "",
    threadId: "ignored-deletion-thread",
    title: "ignore and delete tracked file",
  });
  const pendingIgnoredDeletion = await controller.getProposal({
    cwd: source,
    includeNewer: false,
    proposalId: ignoredDeletionProposal.proposalId,
    threadId: "ignored-deletion-thread",
  });
  assert.deepEqual(pendingIgnoredDeletion.changes.map(({ kind, path: filePath }) => ({
    path: filePath,
    type: kind.type,
  })), [
    { path: ".gitignore", type: "add" },
    { path: "ignored-delete/environment.toml", type: "delete" },
  ]);
  const committedIgnoredDeletion = await controller.commitProposal({
    cwd: source,
    description: "",
    includeNewer: false,
    proposalId: ignoredDeletionProposal.proposalId,
    threadId: "ignored-deletion-thread",
    title: "ignore and delete tracked file",
  });
  assert.equal(committedIgnoredDeletion.status, "committed");
  assert.deepEqual(await repository.listTreePaths("HEAD", [".gitignore", "ignored-delete"]), [".gitignore"]);
  assert.equal(await git(source, ["status", "--short", "--", ".gitignore", "ignored-delete/environment.toml"]), "");
  const resolvedIgnoredDeletion = await new GitArcRegistry(repository).find({
    threadId: "ignored-deletion-thread",
  });
  assert.equal(resolvedIgnoredDeletion?.phase, "resolved");
  assert.deepEqual(resolvedIgnoredDeletion?.claimedPaths, []);
  assert.equal(resolvedIgnoredDeletion?.proposalId, ignoredDeletionProposal.proposalId);
  assert.deepEqual(resolvedIgnoredDeletion?.proposalIds, [ignoredDeletionProposal.proposalId]);
  await checkRejectedAdoption(fixture);
});

async function checkRecentWorkspaceDirt({ source }: ControllerBranch<"workspace">) {
  const controller = new WorkbenchGitCheckpointController();
  const threadCreatedAt = Date.UTC(2026, 7, 30, 12);
  await Promise.all([
    fs.writeFile(path.join(source, "one.txt"), "owned current change\n", "utf8"),
    fs.writeFile(path.join(source, "two.txt"), "old unclaimed change\n", "utf8"),
    fs.writeFile(path.join(source, "recent.txt"), "recent unclaimed change\n", "utf8"),
    fs.writeFile(path.join(source, "sibling.txt"), "sibling-owned change\n", "utf8"),
  ]);
  await Promise.all([
    fs.utimes(path.join(source, "one.txt"), new Date(threadCreatedAt + 1_000), new Date(threadCreatedAt + 1_000)),
    fs.utimes(path.join(source, "two.txt"), new Date(threadCreatedAt - 1_000), new Date(threadCreatedAt - 1_000)),
    fs.utimes(path.join(source, "recent.txt"), new Date(threadCreatedAt + 2_000), new Date(threadCreatedAt + 2_000)),
    fs.utimes(path.join(source, "sibling.txt"), new Date(threadCreatedAt + 3_000), new Date(threadCreatedAt + 3_000)),
  ]);

  assert.deepEqual(
    await controller.listUnclaimedWorkspaceDirt({ cwd: source, modifiedSince: threadCreatedAt }),
    ["recent.txt"],
  );
}

async function checkLiveClaims(source: string) {
  const controller = new WorkbenchGitCheckpointController();
  assert.equal(await controller.hasLiveClaimsAtRepoRoot({
    cwd: source, threadId: "adopt-thread",
  }), true);
  assert.equal(await controller.hasLiveClaimsAtRepoRoot({
    cwd: source, threadId: "missing-thread",
  }), false);
}

async function checkInspectionSnapshot(source: string) {
  const controller = new WorkbenchGitCheckpointController();
  await fs.writeFile(path.join(source, "one.txt"), "captured claimed change\n", "utf8");
  await fs.writeFile(path.join(source, "captured-unclaimed.txt"), "captured unclaimed change\n", "utf8");
  const snapshot = await controller.createInspectionSnapshot(source);
  await fs.writeFile(path.join(source, "one.txt"), "later claimed change\n", "utf8");
  await fs.writeFile(path.join(source, "later-unclaimed.txt"), "later unclaimed change\n", "utf8");

  const [comparison, unclaimedDirtPaths] = await Promise.all([
    controller.compare({
      cwd: source,
      patches: true,
      threadId: "adopt-thread",
    }, snapshot),
    controller.listUnclaimedWorkspaceDirt({ cwd: source, modifiedSince: 0 }, snapshot),
  ]);

  assert.match(comparison.changes[0]?.diff ?? "", /captured claimed change/u);
  assert.doesNotMatch(comparison.changes[0]?.diff ?? "", /later claimed change/u);
  assert.deepEqual(unclaimedDirtPaths, ["captured-unclaimed.txt"]);
}

async function checkRejectedAdoption({ repository, source }: ControllerBranch<"adoption">) {
  const controller = new WorkbenchGitCheckpointController();
  const registry = new GitArcRegistry(repository);
  await fs.writeFile(path.join(source, "collision.txt"), "dirty collision\n");
  const refsBefore = await repository.listRefs("refs/worktree/workbench/threads/adopt-thread/checkpoints");
  const activeBefore = await registry.find({ threadId: "adopt-thread" });

  await assert.rejects(controller.adoptIntoArc({
    cwd: source,
    paths: ["collision.txt"],
    threadId: "adopt-thread",
  }), /overlap active sibling work/u);
  assert.deepEqual(await repository.listRefs("refs/worktree/workbench/threads/adopt-thread/checkpoints"), refsBefore);
  assert.deepEqual(await registry.find({ threadId: "adopt-thread" }), activeBefore);
}

controllerTest("partial", "partial acceptance preserves claims and unrelated state", async (fixture, context) => {
  const { repository, source, state } = fixture;
  const controller = new WorkbenchGitCheckpointController();
  const registry = new GitArcRegistry(repository);
  const started = await registry.find({ threadId: "partial-thread" });
  assert.equal(started?.phase, "active");
  const firstProposal = { proposalId: state.firstProposalId };
  const secondProposal = { proposalId: state.secondProposalId };
  const refsBeforeScope = await repository.listRefsWithValues("refs/worktree");
  const recoveredScope = await controller.readScope({ cwd: source, threadId: "partial-thread" });
  assert.deepEqual(recoveredScope?.proposals, [
    { proposalId: firstProposal.proposalId, status: "proposed" },
    { proposalId: secondProposal.proposalId, status: "proposed" },
  ]);
  assert.deepEqual(await repository.listRefsWithValues("refs/worktree"), refsBeforeScope);
  await fs.writeFile(path.join(source, "one.txt"), "newer one\n");
  await fs.writeFile(path.join(source, "loose.txt"), "selected dirt\n");
  await fs.writeFile(path.join(source, "unchecked.txt"), "keep staged\n");
  await git(source, ["add", "--", "unchecked.txt"]);
  const headBeforeLock = await repository.currentHead();
  const lockPath = path.resolve(source, (await git(source, ["rev-parse", "--git-path", "index.lock"])).trim());
  // A live writer keeps its lock handle open; unheld incomplete locks are recovered as orphans instead.
  const lock = await fs.open(lockPath, "wx");
  await lock.writeFile("locked\n", "utf8");
  context.after(async () => { await lock.close(); await fs.rm(lockPath, { force: true }); });
  context.mock.method(GitIndexLock, "pause", async () => {});
  await assert.rejects(controller.commitProposal({
    cwd: source,
    description: "",
    includeNewer: false,
    proposalId: firstProposal.proposalId,
    threadId: "partial-thread",
    title: "commit one",
  }), /Commit was not published[\s\S]*proposal remains pending[\s\S]*index\.lock/u);
  assert.equal(await repository.currentHead(), headBeforeLock);
  const inspected = await controller.getProposal({
    cwd: source, includeNewer: false, includeUnclaimed: true, proposalId: firstProposal.proposalId, threadId: "partial-thread",
  });
  assert.equal(inspected.status, "proposed");
  assert.ok(inspected.unclaimedDirt);
  assert.deepEqual(inspected.unclaimedDirt.changes.map(change => change.path), ["loose.txt", "unchecked.txt"]);
  const locked = await new GitArcRegistry(repository).find({ threadId: "partial-thread" });
  assert.equal(locked?.phase, "active");
  assert.deepEqual(locked?.claimedPaths, ["one.txt", "two.txt"]);
  await lock.close();
  await fs.rm(lockPath, { force: true });
  const acceptance = {
    cwd: source,
    description: "",
    includeNewer: false,
    proposalId: firstProposal.proposalId,
    threadId: "partial-thread",
    title: "commit one",
    unclaimedSelection: { paths: ["loose.txt"], tree: inspected.unclaimedDirt.tree },
  };
  await fs.writeFile(path.join(source, "loose.txt"), "changed since inspection\n");
  await assert.rejects(controller.commitProposal(acceptance), /changed|inspect/i);
  await fs.writeFile(path.join(source, "loose.txt"), "selected dirt\n");
  await assert.rejects(controller.commitProposal({
    ...acceptance, unclaimedSelection: { ...acceptance.unclaimedSelection, paths: ["two.txt"] },
  }), /unclaimed/i);
  assert.equal(await repository.currentHead(), headBeforeLock);
  await fs.writeFile(path.join(source, "unchecked.txt"), "unchecked drift\n");
  const firstAccepted = await controller.commitProposal(acceptance);
  assert.deepEqual(firstAccepted.changes.map(change => change.path), ["loose.txt", "one.txt"]);
  const [partial, one, two, compared] = await Promise.all([
    new GitArcRegistry(repository).find({ threadId: "partial-thread" }),
    fs.readFile(path.join(source, "one.txt"), "utf8"),
    fs.readFile(path.join(source, "two.txt"), "utf8"),
    controller.compare({ cwd: source, threadId: "partial-thread" }),
  ]);
  assert.equal(partial?.phase, "active");
  assert.deepEqual(partial?.claimedPaths, ["one.txt", "two.txt"]);
  assert.notEqual(partial?.checkpointCommit, started?.checkpointCommit);
  assert.equal(one, "newer one\n");
  assert.equal(two, "remaining two\n");
  assert.deepEqual(compared.changes.map((change) => change.path), ["one.txt", "two.txt"]);
  const continued = await controller.continueArc({
    checkpointCommit: started!.checkpointCommit,
    cwd: source,
    threadId: "partial-thread",
  });
  assert.equal(continued.checkpointCommit, partial?.checkpointCommit);
  assert.deepEqual(continued.scopePaths, ["one.txt", "two.txt"]);

  await fs.writeFile(path.join(source, "one.txt"), "committed one\n");
  await fs.unlink(path.join(source, "loose.txt"));
  const remainingDirt = await controller.getProposal({
    cwd: source, includeNewer: false, includeUnclaimed: true, proposalId: secondProposal.proposalId, threadId: "partial-thread",
  });
  assert.ok(remainingDirt.unclaimedDirt);
  assert.equal(remainingDirt.unclaimedDirt.changes.find(change => change.path === "loose.txt")?.kind.type, "delete");
  const secondAccepted = await controller.commitProposal({
    cwd: source,
    description: "",
    includeNewer: false,
    proposalId: secondProposal.proposalId,
    threadId: "partial-thread",
    title: "commit two",
    unclaimedSelection: { paths: ["loose.txt"], tree: remainingDirt.unclaimedDirt.tree },
  });
  assert.equal(secondAccepted.changes.find(change => change.path === "loose.txt")?.kind.type, "delete");
  assert.equal(await git(source, ["show", ":unchecked.txt"]), "keep staged\n");
  assert.equal(await fs.readFile(path.join(source, "unchecked.txt"), "utf8"), "unchecked drift\n");
  const retained = await new GitArcRegistry(repository).find({ threadId: "partial-thread" });
  assert.equal(retained?.phase, "resolved");
  assert.deepEqual(retained?.claimedPaths, []);
  const completed = await controller.continueArc({
    checkpointCommit: started!.checkpointCommit,
    cwd: source,
    threadId: "partial-thread",
  });
  assert.equal(completed.phase, "resolved");
  assert.deepEqual(completed.scopePaths, []);
  const resolvedComparison = await controller.compare({ cwd: source, threadId: "partial-thread" });
  assert.deepEqual(resolvedComparison.scopePaths, ["one.txt", "two.txt"]);
  assert.deepEqual(resolvedComparison.changes, []);
  const followUp = await controller.editArcClaims({
    cwd: source, threadId: "partial-thread", inherit: true, addPaths: ["planned.txt"],
  });
  assert.equal(followUp.phase, "active");
  assert.deepEqual(followUp.scopePaths, ["planned.txt"]);
  assert.equal(followUp.intentName, completed.intentName);
  const inventory = await controller.readScope({ cwd: source, threadId: "partial-thread" });
  assert.deepEqual(inventory?.claimedPaths, ["planned.txt"]);
  // Status shows unseen accepted rows once, then keeps only later unseen acceptances.
  const identity = { cwd: source, threadId: "partial-thread" };
  assert.deepEqual((await controller.readStatus(identity)).accepted.map(({ proposalId }) => proposalId), [firstProposal.proposalId, secondProposal.proposalId]);
  assert.deepEqual(await controller.readUnviewedAccepted({ ...identity, proposalIds: [firstProposal.proposalId] }), [firstProposal.proposalId]);
  await controller.markAcceptedViewed({ ...identity, proposalIds: [firstProposal.proposalId] });
  assert.deepEqual((await controller.readStatus(identity)).accepted.map(({ proposalId }) => proposalId), [secondProposal.proposalId]);
  assert.deepEqual(await controller.readUnviewedAccepted({ ...identity, proposalIds: [firstProposal.proposalId, secondProposal.proposalId] }), [secondProposal.proposalId]);
  await fs.writeFile(path.join(source, "planned.txt"), "planned\n");
  const thirdProposal = await controller.createProposal({ ...identity, description: "", paths: ["planned.txt"], title: "commit three" });
  await controller.commitProposal({ ...identity, description: "", includeNewer: false, proposalId: thirdProposal.proposalId, title: "commit three" });
  assert.deepEqual((await controller.readStatus(identity)).accepted.map(({ proposalId }) => proposalId), [secondProposal.proposalId, thirdProposal.proposalId]);
  const published = (state: { proposals: Array<{ proposalId: string }> } | null | undefined) => state?.proposals.map(({ proposalId }) => proposalId).sort();
  const everyAccepted = [firstProposal.proposalId, secondProposal.proposalId, thirdProposal.proposalId].sort();
  assert.deepEqual(published(await controller.findLifecycleState(identity)), everyAccepted);
  // Accepted commits already in permanent history leave the published lifecycle; the rest stay until promoted.
  const durableLookups: string[][] = [];
  const bounded = new WorkbenchGitCheckpointController(undefined, undefined, undefined, async threadIds => {
    durableLookups.push([...threadIds]);
    return new Map(threadIds.map(threadId => [threadId, new Set([firstProposal.proposalId])]));
  });
  const remaining = [secondProposal.proposalId, thirdProposal.proposalId].sort();
  assert.deepEqual(published(await bounded.findLifecycleState(identity)), remaining);
  assert.deepEqual(published((await bounded.listLifecycleStates({ cwd: source })).find(state => state.threadId === identity.threadId)), remaining);
  assert.ok(durableLookups.length >= 2 && durableLookups.every(ids => ids.includes(identity.threadId)));
});

async function checkProposalReadPurity({ repository, source, state }: ControllerBranch<"status">) {
  const controller = new WorkbenchGitCheckpointController();
  const receipt = { proposalId: state.proposalId };
  const store = new GitCheckpointStore(repository);
  const stored = await store.readProposal("partial-thread", receipt.proposalId);
  const unavailable = await repository.createCommitFromTree(stored.tree, stored.metadata.baseCommit, proposalMessage({
    ...stored.metadata, status: "unavailable", unavailableReason: "added.txt no longer has working-tree changes.",
  }));
  await repository.updateRef(stored.proposalRef, unavailable, stored.proposalCommit);
  const proposalRefBefore = await repository.readRef(stored.proposalRef);
  const advancedHead = await advanceHead(repository, "advance without touching proposal paths");
  await fs.writeFile(path.join(source, "one.txt"), "newer worktree content\n", "utf8");
  const newerBlob = (await repository.run(["hash-object", "--", "one.txt"])).trim();
  assert.equal(await repository.succeeds(["cat-file", "-e", newerBlob]), false);

  const defaultCard = await controller.getProposal({
    cwd: source,
    includeNewer: false,
    proposalId: receipt.proposalId,
    threadId: "partial-thread",
  });
  assert.equal(defaultCard.baseCommit, advancedHead);
  assert.equal(defaultCard.status, "proposed");
  assert.equal(defaultCard.includeNewerAvailable, true);
  assert.deepEqual(defaultCard.changes.map(change => change.path), ["added.txt", "one.txt"]);
  assert.match(defaultCard.changes.find(change => change.path === "one.txt")?.diff ?? "", /proposed content/u);
  assert.doesNotMatch(defaultCard.changes.find(change => change.path === "one.txt")?.diff ?? "", /newer worktree content/u);
  assert.equal(await repository.succeeds(["cat-file", "-e", newerBlob]), false);
  assert.equal(await repository.readRef(stored.proposalRef), proposalRefBefore);

  const newerCard = await controller.getProposal({
    cwd: source,
    includeNewer: true,
    proposalId: receipt.proposalId,
    threadId: "partial-thread",
  });
  assert.match(newerCard.changes[0]?.diff ?? "", /newer worktree content/u);
  assert.deepEqual(newerCard.changes.map(change => change.path), ["one.txt"]);
  assert.equal(await repository.succeeds(["cat-file", "-e", newerBlob]), true);
  assert.equal(await repository.readRef(stored.proposalRef), proposalRefBefore);

  await fs.unlink(path.join(source, "one.txt"));
  const committed = await controller.commitProposal({
    cwd: source,
    description: "",
    includeNewer: true,
    proposalId: receipt.proposalId,
    threadId: "partial-thread",
    title: "change one",
  });
  assert.equal(committed.status, "committed");
  assert.notEqual(await repository.readRef(stored.proposalRef), proposalRefBefore);
  assert.deepEqual(committed.changes.map(change => [change.path, change.kind.type]), [["one.txt", "delete"]]);
  await assert.rejects(fs.stat(path.join(source, "one.txt")), { code: "ENOENT" });
  await assert.rejects(fs.stat(path.join(source, "added.txt")), { code: "ENOENT" });
}

controllerTest("replacement", "amend targets prior pending and committed proposals through the thread namespace", async ({ repository, source, state }) => {
  const controller = new WorkbenchGitCheckpointController();
  const replaceTarget = { proposalId: state.replaceTargetProposalId };
  const rescindTarget = { proposalId: state.rescindTargetProposalId };
  const commitTarget = { proposalId: state.commitTargetProposalId };

  const replacement = await controller.createProposal({
    amend: true,
    amendProposalId: replaceTarget.proposalId,
    cwd: source,
    description: "",
    paths: ["one.txt"],
    threadId: "partial-thread",
    title: "replacement",
  });
  const [superseded, currentReplacement] = await Promise.all([
    controller.getProposal({
      cwd: source, includeNewer: false, proposalId: replaceTarget.proposalId, threadId: "partial-thread",
    }),
    controller.getProposal({
      cwd: source, includeNewer: false, proposalId: replacement.proposalId, threadId: "partial-thread",
    }),
  ]);
  assert.equal(superseded.status, "superseded");
  assert.equal(superseded.supersededByProposalId, replacement.proposalId);
  assert.equal(currentReplacement.status, "proposed");

  await fs.writeFile(path.join(source, ".gitignore"), "ignored/\n", "utf8");
  const activeBeforeIgnoredAdd = await new GitArcRegistry(repository)
    .find({ threadId: "partial-thread" });
  const ignoredAdd = await controller.addToArc({
    cwd: source,
    paths: ["ignored/generated.ts"],
    threadId: "partial-thread",
  });
  assert.equal(ignoredAdd.kind, "noop");
  assert.deepEqual(ignoredAdd.skippedIgnoredPaths, ["ignored/generated.ts"]);
  assert.deepEqual(
    await new GitArcRegistry(repository)
      .find({ threadId: "partial-thread" }),
    activeBeforeIgnoredAdd,
  );

  const successor = await controller.addToArc({
    cwd: source,
    paths: ["four.txt", "ignored/generated.ts"],
    threadId: "partial-thread",
  });
  assert.deepEqual(successor.skippedIgnoredPaths, ["ignored/generated.ts"]);
  const stillPending = await controller.getProposal({
    cwd: source, includeNewer: false, proposalId: replacement.proposalId, threadId: "partial-thread",
  });
  assert.equal(stillPending.status, "proposed");
  await fs.writeFile(path.join(source, "four.txt"), "newly claimed four\n");
  const continuedReplacement = await controller.createProposal({
    amend: true,
    amendProposalId: replacement.proposalId,
    cwd: source,
    description: "",
    threadId: "partial-thread",
    title: "continued replacement",
  });
  assert.deepEqual(continuedReplacement.paths, ["four.txt", "one.txt"]);
  assert.equal(continuedReplacement.sourceCheckpoint, successor.checkpointCommit);
  const continuedSuperseded = await controller.getProposal({
    cwd: source, includeNewer: false, proposalId: replacement.proposalId, threadId: "partial-thread",
  });
  assert.equal(continuedSuperseded.status, "superseded");
  assert.equal(continuedSuperseded.supersededByProposalId, continuedReplacement.proposalId);
  assert.equal(continuedSuperseded.unavailableReason, null);
  await controller.rescindProposal({
    cwd: source, proposalId: continuedReplacement.proposalId, threadId: "partial-thread",
  });

  assert.deepEqual(await controller.rescindProposal({
    cwd: source, proposalId: rescindTarget.proposalId, threadId: "partial-thread",
  }), { committedSha: null, proposalId: rescindTarget.proposalId, status: "rescinded" });
  assert.equal((await controller.getProposal({
    cwd: source, includeNewer: false, proposalId: rescindTarget.proposalId, threadId: "partial-thread",
  })).status, "rescinded");

  // Rescind, edit, then amend the rescinded proposal: it returns with its message and current changed claims.
  await fs.writeFile(path.join(source, "two.txt"), "rescind two\nrevived two\n");
  const revive = async () => await controller.createProposal({
    amend: true, amendProposalId: rescindTarget.proposalId, cwd: source, description: "",
    threadId: "partial-thread", title: "",
  });
  const revived = await revive();
  const [retired, revivedState] = await Promise.all([rescindTarget.proposalId, revived.proposalId].map(async proposalId => (
    await controller.getProposal({ cwd: source, includeNewer: false, proposalId, threadId: "partial-thread" })
  )));
  assert.deepEqual([retired!.status, retired!.supersededByProposalId], ["superseded", revived.proposalId]);
  assert.deepEqual(
    [revivedState!.status, revivedState!.mode, revivedState!.title, revived.paths],
    ["proposed", "commit", "rescind target", ["four.txt", "one.txt", "two.txt"]],
  );
  assert.match(revivedState!.changes.find(change => change.path === "two.txt")?.diff ?? "", /^\+revived two$/mu);
  await assert.rejects(revive(), (error) => error instanceof GitArcRejectionError
    && error.rejection.reason === "proposalRequiresCommittedTarget");
  await controller.rescindProposal({ cwd: source, proposalId: revived.proposalId, threadId: "partial-thread" });

  const committedTarget = await controller.getProposal({
    cwd: source, includeNewer: false, proposalId: commitTarget.proposalId, threadId: "partial-thread",
  });
  assert.ok(committedTarget.committedSha);
  const assertCommittedTarget = (error: unknown) => {
    assert.ok(error instanceof GitArcProposalAlreadyCommittedError);
    assert.equal(error.commitSha, committedTarget.committedSha);
    assert.equal(error.proposalId, commitTarget.proposalId);
    assert.equal(error.proposalTitle, committedTarget.title);
    assert.doesNotMatch(error.message, /wb git arc/u);
    return true;
  };
  await assert.rejects(controller.createProposal({
    amend: true,
    amendProposalId: commitTarget.proposalId,
    cwd: source,
    description: "",
    threadId: "partial-thread",
    title: "invalid replacement",
  }), /separate commit choice/iu);
  await assert.rejects(controller.rescindProposal({
    cwd: source, proposalId: commitTarget.proposalId, threadId: "partial-thread",
  }), assertCommittedTarget);
  const amendment = await controller.createProposal({
    amend: true,
    amendProposalId: commitTarget.proposalId,
    cwd: source,
    description: "",
    freshDescription: "Preserve the accepted commit.",
    freshTitle: "add committed target correction",
    threadId: "partial-thread",
    title: "amend committed target",
  });
  const laterHead = await advanceHead(repository, "advance after content proposal");
  const proposed = await controller.getProposal({
    cwd: source, includeNewer: false, includeUnclaimed: true, proposalId: amendment.proposalId, threadId: "partial-thread",
  });
  assert.equal(proposed.mode, "amend");
  assert.equal(proposed.amendTargetSha, state.committedSha);
  assert.equal(proposed.status, "proposed");
  assert.deepEqual(proposed.amendTargetMessage, {
    description: committedTarget.description,
    title: committedTarget.title,
  });
  assert.deepEqual(proposed.changes.map(({ path: filePath }) => filePath), ["four.txt", "one.txt", "three.txt", "two.txt"]);
  assert.deepEqual(proposed.freshChanges?.map(({ path: filePath }) => filePath), ["four.txt", "one.txt", "two.txt"]);
  assert.ok(proposed.unclaimedDirt);
  assert.deepEqual(proposed.unclaimedDirt.changes.map(change => change.path), [".gitignore"]);
  assert.match(proposed.changes.find(({ path: filePath }) => filePath === "one.txt")?.diff ?? "", /replace one/u);
  assert.match(proposed.changes.find(({ path: filePath }) => filePath === "two.txt")?.diff ?? "", /rescind two/u);
  assert.deepEqual(
    (await new GitArcRegistry(repository).find({ threadId: "partial-thread" }))?.proposalIds,
    [continuedReplacement.proposalId, revived.proposalId, amendment.proposalId],
  );
  const pendingPlan = await controller.createPlan({
    cwd: source, intentName: "next work", paths: successor.scopePaths, threadId: "partial-thread",
  });
  await fs.writeFile(path.join(source, "one.txt"), "replace one\nnewer correction\n");
  const committedFresh = await controller.commitProposal({
    cwd: source,
    description: "Preserve the accepted commit.",
    includeNewer: true,
    unclaimedSelection: { paths: [".gitignore"], tree: proposed.unclaimedDirt.tree },
    mode: "commit",
    proposalId: amendment.proposalId,
    threadId: "partial-thread",
    title: "add committed target correction",
  });
  assert.equal(committedFresh.mode, "commit");
  assert.ok(committedFresh.paths.includes(".gitignore"));
  assert.match(committedFresh.changes.find(change => change.path === "one.txt")?.diff ?? "", /newer correction/);
  const [retainedPlan, parent, title, originalTarget] = await Promise.all([
    controller.findPlanState({ cwd: source, threadId: "partial-thread" }),
    git(source, ["rev-parse", `${committedFresh.committedSha}^`]),
    git(source, ["show", "-s", "--format=%s", committedFresh.committedSha!]),
    controller.getProposal({
      cwd: source, includeNewer: false, proposalId: commitTarget.proposalId, threadId: "partial-thread",
    }),
  ]);
  assert.equal(retainedPlan?.checkpointCommit, pendingPlan.checkpointCommit);
  assert.equal(committedFresh.amendTargetSha, null);
  assert.equal(parent.trim(), laterHead);
  assert.equal(title.trim(), "add committed target correction");
  assert.equal(originalTarget.status, "committed");
  await assert.rejects(controller.getProposal({
    cwd: source, includeNewer: false, proposalId: replaceTarget.proposalId, threadId: "foreign-thread",
  }), (error: Error) => {
    assert.ok(error instanceof GitArcRejectionError);
    assert.deepEqual(error.rejection, { reason: "proposalNotFound", proposalId: replaceTarget.proposalId });
    return true;
  });
});

controllerTest("claims", "combined claims and inactive plan edits preserve dirty coverage and ignored-path boundaries", async (fixture) => {
  const { repository, source } = fixture;
  const controller = new WorkbenchGitCheckpointController();
  await fs.writeFile(path.join(source, "one.txt"), "keep this work\n");
  const before = await new GitArcRegistry(repository).find({ threadId: "partial-thread" });
  await assert.rejects(controller.editArcClaims({
    cwd: source, threadId: "partial-thread", inherit: true,
    removePaths: ["one.txt"], addPaths: ["planned.txt"],
  }), /dirty|clean/i);
  assert.deepEqual(await new GitArcRegistry(repository).find({ threadId: "partial-thread" }), before);
  const edited = await controller.editArcClaims({
    cwd: source, threadId: "partial-thread", inherit: true,
    removePaths: ["two.txt"], addPaths: ["planned.txt"],
  });
  assert.deepEqual(edited.scopePaths, ["one.txt", "planned.txt"]);
  assert.equal(await fs.readFile(path.join(source, "one.txt"), "utf8"), "keep this work\n");
  const current = await controller.continueArc({ cwd: source, threadId: "partial-thread" });
  assert.equal(current.checkpointCommit, edited.checkpointCommit);
  const historical = await controller.diff({
    cwd: source, threadId: "partial-thread", ref: before!.checkpointCommit, paths: ["one.txt"],
  });
  assert.match(historical.diff, /\+keep this work/u);
  await checkActivePlanEditing(fixture);
});

async function checkActivePlanEditing({ repository, source }: ControllerBranch<"claims">) {
  const controller = new WorkbenchGitCheckpointController();
  await fs.writeFile(path.join(source, "one.txt"), "retained one\n");

  await assert.rejects(controller.removeFromPlan({
    cwd: source, paths: ["planned.txt"], threadId: "partial-thread",
  }), /legacy operation/u);
  await assert.rejects(controller.adoptIntoPlan({
    cwd: source, paths: ["two.txt"], threadId: "partial-thread",
  }), /legacy operation/u);
  await fs.writeFile(path.join(source, ".gitignore"), "ignored/\n", "utf8");
  const activeBeforeIgnoredPlanAdd = await new GitArcRegistry(repository).find({ threadId: "partial-thread" });
  const ignoredPlanAdd = await controller.addToPlan({
    cwd: source, paths: ["ignored/generated.ts"], threadId: "partial-thread",
  });
  assert.equal(ignoredPlanAdd.kind, "noop");
  assert.deepEqual(ignoredPlanAdd.skippedIgnoredPaths, ["ignored/generated.ts"]);
  assert.deepEqual(
    await new GitArcRegistry(repository).find({ threadId: "partial-thread" }),
    activeBeforeIgnoredPlanAdd,
  );

  const extended = await controller.addToPlan({
    cwd: source, paths: ["ignored/generated.ts", "two.txt"], threadId: "partial-thread",
  });
  assert.deepEqual(extended.scopePaths, ["one.txt", "planned.txt", "two.txt"]);
  assert.deepEqual(extended.skippedIgnoredPaths, ["ignored/generated.ts"]);
  let registryEntry = await new GitArcRegistry(repository).find({ threadId: "partial-thread" });
  assert.equal(registryEntry?.phase, "plan");
  assert.deepEqual(registryEntry?.claimedPaths, []);
  assert.deepEqual(registryEntry?.retainedArc?.claimedPaths, ["one.txt"]);
  assert.deepEqual(await controller.findPlanState({ cwd: source, threadId: "partial-thread" }), {
    checkpointCommit: extended.checkpointCommit,
    intentDescription: "",
    intentName: "change both files",
    scopePaths: ["one.txt", "planned.txt", "two.txt"],
    threadId: "partial-thread",
    updatedAt: registryEntry?.updatedAt,
  });
  const planBeforeIgnoredAdopt = registryEntry;
  const ignoredPlanAdopt = await controller.adoptIntoPlan({
    cwd: source, paths: ["ignored/generated.ts"], threadId: "partial-thread",
  });
  assert.equal(ignoredPlanAdopt.kind, "noop");
  assert.deepEqual(ignoredPlanAdopt.skippedIgnoredPaths, ["ignored/generated.ts"]);
  assert.deepEqual(
    await new GitArcRegistry(repository).find({ threadId: "partial-thread" }),
    planBeforeIgnoredAdopt,
  );
  await fs.writeFile(path.join(source, "adopted.txt"), "adopted work\n");
  const adoptedPlan = await controller.adoptIntoPlan({
    cwd: source,
    paths: ["adopted.txt", "ignored/generated.ts"],
    threadId: "partial-thread",
  });
  assert.equal(adoptedPlan.kind, "plan");
  assert.deepEqual(adoptedPlan.scopePaths, ["adopted.txt", "one.txt", "planned.txt", "two.txt"]);
  assert.deepEqual(adoptedPlan.skippedIgnoredPaths, ["ignored/generated.ts"]);
  assert.equal((await controller.listPlanStates({ cwd: source })).length, 1);

  await controller.startArc({
    checkpointCommit: adoptedPlan.checkpointCommit, cwd: source, threadId: "partial-thread",
  });
  assert.equal(await controller.findPlanState({ cwd: source, threadId: "partial-thread" }), null);
  await fs.rm(path.join(source, "adopted.txt"));
  const replacement = await controller.createPlan({
    cwd: source,
    intentName: "replan an ordinary active arc",
    paths: ["one.txt", "planned.txt", "two.txt"],
    threadId: "partial-thread",
  });
  assert.deepEqual(replacement.scopePaths, ["one.txt", "planned.txt", "two.txt"]);
  registryEntry = await new GitArcRegistry(repository).find({ threadId: "partial-thread" });
  assert.equal(registryEntry?.phase, "plan");
  assert.deepEqual(registryEntry?.retainedArc?.claimedPaths, ["one.txt"]);
}

controllerTest("retained", "replacement plans retain every dirty claim and release claims that became clean", async ({ repository, source, state }) => {
  const controller = new WorkbenchGitCheckpointController();
  const proposal = { proposalId: state.proposalId };
  const replacement = await controller.createPlan({
    cwd: source, intentName: "carry retained dirt", paths: ["one.txt", "two.txt"], threadId: "partial-thread",
  });
  await controller.addToPlan({
    cwd: source, paths: ["planned.txt"], threadId: "partial-thread",
  });
  await fs.writeFile(path.join(source, "loose.txt"), "amended dirt\n");
  const inspected = await controller.getProposal({
    cwd: source, includeNewer: false, includeUnclaimed: true, proposalId: proposal.proposalId, threadId: "partial-thread",
  });
  assert.ok(inspected.unclaimedDirt);
  assert.deepEqual(inspected.unclaimedDirt.changes.map(change => change.path), ["loose.txt"]);
  const amended = await controller.commitProposal({
    cwd: source, description: "", includeNewer: false, proposalId: proposal.proposalId,
    threadId: "partial-thread", title: "commit one",
    unclaimedSelection: { paths: ["loose.txt"], tree: inspected.unclaimedDirt.tree },
  });
  assert.equal(amended.mode, "amend");
  assert.ok(amended.paths.includes("loose.txt"));

  const omitted = await controller.createPlan({
    cwd: source, intentName: "omit retained dirt", paths: ["one.txt"], threadId: "partial-thread",
  });
  assert.ok("retainedPaths" in omitted);
  assert.deepEqual(omitted.retainedPaths, ["two.txt"]);
  assert.deepEqual(omitted.scopePaths, ["one.txt", "two.txt"]);
  const removed = await controller.removeFromPlan({
    cwd: source, paths: ["two.txt"], threadId: "partial-thread",
  });
  assert.ok(removed.kind !== "noop");
  assert.deepEqual(removed.retainedPaths, ["two.txt"]);
  assert.deepEqual(removed.scopePaths, ["one.txt", "two.txt"]);
  assert.ok(!removed.removedClaims.includes("two.txt"));

  let registryEntry = await new GitArcRegistry(repository).find({ threadId: "partial-thread" });
  assert.equal(registryEntry?.phase, "plan");
  assert.deepEqual(registryEntry?.retainedArc?.claimedPaths, ["two.txt"]);

  await fs.writeFile(path.join(source, "two.txt"), "two\n");
  await controller.createPlan({
    cwd: source, intentName: "release clean retained work", paths: ["one.txt"], threadId: "partial-thread",
  });
  registryEntry = await new GitArcRegistry(repository).find({ threadId: "partial-thread" });
  assert.equal(registryEntry?.phase, "plan");
  assert.equal(registryEntry?.retainedArc?.phase, "resolved");
  assert.deepEqual(registryEntry?.retainedArc?.claimedPaths, []);
  assert.notEqual(registryEntry?.checkpointCommit, replacement.checkpointCommit);
});


controllerTest("remote", "published amend targets become fresh commits; unavailable refreshes and detached HEAD reject", async (fixture) => {
  const { source } = fixture;
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: source, threadId: "adopt-thread" };
  await fs.writeFile(path.join(source, "one.txt"), "published proposal\n");
  const published = await controller.createProposal({ ...identity, description: "", paths: ["one.txt"], title: "publish one" });
  await controller.commitProposal({
    ...identity, description: "", includeNewer: false, proposalId: published.proposalId, title: "publish one",
  });
  await git(source, ["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
  const head = await fixture.repository.currentHead();
  await controller.addToArc({ ...identity, paths: ["one.txt"] });
  await fs.writeFile(path.join(source, "one.txt"), "amend pushed proposal\n");
  const proposal = await controller.createProposal({
    amend: true,
    amendProposalId: published.proposalId,
    cwd: source,
    description: "",
    freshDescription: "separate body",
    freshTitle: "commit pushed correction separately",
    threadId: "adopt-thread",
    title: "",
  });
  assert.equal(proposal.baseCommit, head);
  assert.equal(proposal.title, "commit pushed correction separately");
  assert.equal(proposal.description, "separate body");
  const stored = await controller.getProposal({
    cwd: source, includeNewer: false, proposalId: proposal.proposalId, threadId: "adopt-thread",
  });
  assert.equal(stored.mode, "commit");
  assert.equal(stored.amendTargetSha, null);
  await checkRemoteFailures(fixture);
});

/** `disown-thread` claims one.txt and two.txt, both edited since. */
const DIRTY_PAIR_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "checkpoint-dirty-pair",
  prepare: async ({ repositoryRoot: cwd }) => {
    await new WorkbenchGitCheckpointController().createAndStartPlan({
      cwd, threadId: "disown-thread", intentName: "change both files", paths: ["one.txt", "two.txt"],
    });
    await fs.writeFile(path.join(cwd, "one.txt"), "one dirty\n");
    await fs.writeFile(path.join(cwd, "two.txt"), "two dirty\n");
    return {};
  },
} satisfies GitTestFixtureSpec;

async function startDirtyPair(context: TestContext) {
  const fixture = await fixtureCache.copyFresh(DIRTY_PAIR_FIXTURE);
  context.after(() => fixture.dispose());
  return { controller: new WorkbenchGitCheckpointController(), identity: { cwd: fixture.root, threadId: "disown-thread" } };
}

test("selected disown releases only named dirty claims from an active arc", async (context) => {
  const { controller, identity } = await startDirtyPair(context);
  await assert.rejects(controller.releaseArc({ ...identity, disown: false, paths: ["one.txt"] }), /requires disown/u);
  await assert.rejects(controller.releaseArc({ ...identity, disown: true, paths: ["one.txt", "missing.txt"] }), (error: GitArcRejectionError) => {
    assert.deepEqual(error.rejection, { reason: "unclaimedRemoval", paths: ["missing.txt"] });
    assert.match(error.message, /missing\.txt/u);
    assert.doesNotMatch(error.message, /one\.txt/u);
    return true;
  });
  assert.deepEqual((await controller.readStatus(identity)).dirtyClaims, ["one.txt", "two.txt"]);
  const released = await controller.releaseArc({ ...identity, disown: true, paths: ["one.txt", "./one.txt"] });
  assert.deepEqual(released.releasedClaims, ["one.txt"]);
  const status = await controller.readStatus(identity);
  assert.deepEqual(status.dirtyClaims, ["two.txt"]);
  assert.deepEqual(status.cleanClaims, []);
  assert.equal(await fs.readFile(path.join(identity.cwd, "one.txt"), "utf8"), "one dirty\n");
  const last = await controller.releaseArc({ ...identity, disown: true, paths: ["two.txt"] });
  assert.deepEqual(last.releasedClaims, ["two.txt"]);
  assert.equal(last.phase, "resolved");
});

test("selected disown narrows the retained claims beneath an inactive plan", async (context) => {
  const { controller, identity } = await startDirtyPair(context);
  await controller.editPlanClaims({ ...identity, inherit: true, addPaths: [], removePaths: [], adoptPaths: [] });
  const released = await controller.releaseArc({ ...identity, disown: true, paths: ["one.txt"] });
  assert.deepEqual(released.releasedClaims, ["one.txt"]);
  const scope = await controller.readScope(identity);
  assert.equal(scope?.phase, "plan");
  assert.deepEqual(scope?.plannedPaths, ["one.txt", "two.txt"]);
  assert.deepEqual(scope?.claimedPaths, ["two.txt"]);
});

/** `sealed-thread` claims one.txt and two.txt and sealed one.txt as "sealed one\n" in "layer". */
const SEALED_LAYER_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "checkpoint-sealed-layer",
  prepare: async ({ repositoryRoot: cwd }) => {
    const controller = new WorkbenchGitCheckpointController();
    const identity = { cwd, threadId: "sealed-thread" };
    await controller.createAndStartPlan({ ...identity, intentName: "stack one", paths: ["one.txt", "two.txt"] });
    await fs.writeFile(path.join(cwd, "one.txt"), "sealed one\n");
    const sealed = await controller.createProposal({ ...identity, paths: ["one.txt"], title: "seal one", description: "" });
    await controller.stackArc({ ...identity, title: "layer" });
    return { sealed: { proposalId: sealed.proposalId } };
  },
} satisfies GitTestFixtureSpec<{ sealed: { proposalId: string } }>;

async function startSealedLayer(context: TestContext) {
  const fixture = await fixtureCache.copyFresh(SEALED_LAYER_FIXTURE);
  context.after(() => fixture.dispose());
  const identity = { cwd: fixture.root, threadId: "sealed-thread" };
  return { controller: new WorkbenchGitCheckpointController(), identity, sealed: fixture.state.sealed };
}

test("status counts only releasable claims as clean, apart from claims holding unlanded stack content", async (context) => {
  const { controller, identity } = await startSealedLayer(context);
  // Re-claiming a sealed path, as adopting a child's work does, makes it active while it still matches the sealed tip.
  await controller.addToArc({ ...identity, paths: ["one.txt"] });
  const before = await controller.readStatus(identity);
  assert.deepEqual(before.cleanClaims, ["two.txt"], "clean means release frees it");
  assert.deepEqual(before.stackedClaims, ["one.txt"]);
  const released = await controller.releaseArc({ ...identity, disown: false });
  assert.deepEqual(released.releasedClaims, ["two.txt"], "exactly what status called clean is released");
  const after = await controller.readStatus(identity);
  assert.deepEqual(after.cleanClaims, []);
  assert.deepEqual(after.stackedClaims, ["one.txt"]);
});

test("a proposal ref diffs that proposal's own changes, whatever came after it", async (context) => {
  const { controller, identity, sealed } = await startSealedLayer(context);
  await fs.writeFile(path.join(identity.cwd, "two.txt"), "later two\n");
  const later = await controller.createProposal({ ...identity, paths: ["two.txt"], title: "later two", description: "" });
  await fs.writeFile(path.join(identity.cwd, "one.txt"), "edited after sealing\n");
  const lower = await controller.diff({ ...identity, ref: sealed.proposalId });
  assert.deepEqual(lower.changes.map(change => change.path), ["one.txt"]);
  assert.match(lower.diff, /-one\n\+sealed one/u);
  assert.doesNotMatch(lower.diff, /edited after sealing|later two/u);
  const upper = await controller.compare({ ...identity, ref: later.proposalId });
  assert.deepEqual(upper.changes.map(change => change.path), ["two.txt"]);
  await assert.rejects(controller.compare({ ...identity, ref: "no-such-proposal" }), /not found/iu);
});

test("a rescinded proposal whose content Git lost leaves status, proposing, stacking and selected adoption working", async (context) => {
  const fixture = await fixtureCache.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const controller = new WorkbenchGitCheckpointController();
  const identity = { cwd: fixture.root, threadId: "lost-thread" };
  // Built here rather than in a template, whose packed objects could not be deleted one by one below.
  await controller.createAndStartPlan({ ...identity, intentName: "change both files", paths: ["one.txt", "two.txt"] });
  await fs.writeFile(path.join(fixture.root, "one.txt"), "rescinded one\n");
  const rescinded = await controller.createProposal({ ...identity, paths: ["one.txt"], title: "rescinded", description: "" });
  await controller.rescindProposal({ ...identity, proposalId: rescinded.proposalId });
  const content = await (await WorkbenchGitRepository.open(fixture.root)).readRef(`${proposalNamespace(identity.threadId)}/${rescinded.proposalId}`);
  assert.ok(content);
  // A fresh root holds no in-memory copy of the object, as after a daemon restart.
  const cwd = `${fixture.root}-after-gc`;
  await fs.cp(fixture.root, cwd, { recursive: true });
  context.after(() => fs.rm(cwd, { force: true, recursive: true }));
  // What Git's own gc did to state-only objects: the proposal's state entry survives, its content commit does not.
  const objects = path.resolve(cwd, (await git(cwd, ["rev-parse", "--git-path", "objects"])).trim());
  await fs.rm(path.join(objects, content.slice(0, 2), content.slice(2)));
  await assert.rejects(git(cwd, ["cat-file", "-e", content]));
  const lost = { cwd, threadId: identity.threadId };

  assert.deepEqual((await controller.readStatus(lost)).pending, []);
  await fs.writeFile(path.join(cwd, "two.txt"), "next two\n");
  const next = await controller.createProposal({ ...lost, paths: ["two.txt"], title: "next", description: "" });
  assert.deepEqual((await controller.readStatus(lost)).pending.map(({ proposalId }) => proposalId), [next.proposalId]);
  await controller.stackArc({ ...lost, title: "layer" });
  assert.equal((await controller.readStatus(lost)).stacked?.[0]?.pending[0]?.proposalId, next.proposalId);
  await controller.unstackArc(lost);
  assert.deepEqual((await controller.readStatus(lost)).pending.map(({ proposalId }) => proposalId), [next.proposalId]);
  await controller.adoptArc({ cwd, threadId: "recipient", source: { threadId: identity.threadId }, selectedPaths: ["one.txt"] });
  assert.deepEqual((await controller.readScope({ cwd, threadId: "recipient" }))?.claimedPaths, ["one.txt"]);
});

const controllerCaseGroups: Array<{
  name: string;
  keys: Array<keyof ControllerFixtureState>;
}> = [
  {
    name: "claim ownership and lifecycle operations",
    keys: ["partial", "claims", "empty", "workspace", "registry"],
  },
  {
    name: "planning and proposal state operations",
    keys: ["diagnostics", "replacement", "status", "retained"],
  },
  {
    name: "compatibility and external boundary operations",
    keys: ["legacy", "adoption", "remote"],
  },
];
for (const group of controllerCaseGroups) {
  test(group.name, { concurrency: 4 }, async (context) => {
    const fixture = controllerOperationsFixture;
    assert.ok(fixture);
    await Promise.all(group.keys.map(async (key) => {
      const { name, run } = controllerCases.get(key)!;
      await context.test(name, { concurrency: true }, (child) => run(fixture, child));
    }));
  });
}
