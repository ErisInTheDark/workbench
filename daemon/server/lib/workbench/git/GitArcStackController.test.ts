/*
 * Exports: none. Protect stack layer waiting, sealing, reopening, batch landing, history rewrites, subagent transfer,
 * subagents attaching to and following their parent's stack, held-path reads and contents matching arc trees, and arc
 * tree cancellation on prepared branches.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { checkpointNamespace } from "workbench-shared/workbench/git/git-arc-storage";
import GitArcRegistry from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import { checkoutDigest } from "./GitCheckoutCache";
import GitCheckpointStore from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import GitTestFixtureCache, { type GitTestFixtureCopy } from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitHistoryRewriter from "./WorkbenchGitHistoryRewriter";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import { STACK_OPERATIONS_FIXTURE, type StackFixtureState } from "./GitArcControllerTestFixtures";

const fixtures = new GitTestFixtureCache();
const controller = new WorkbenchGitCheckpointController();

/** A held-paths read with every held path's baseline bytes (base64), as `contents: true` answers it. */
async function readHeld(input: Parameters<WorkbenchGitCheckpointController["readHeldPaths"]>[0]) {
  const held = await controller.readHeldPaths(input);
  const bytes = await controller.readHeldContents({
    baseline: held.baseline, paths: [...new Set(held.held.flatMap(({ paths }) => paths))], repoRoot: held.repoRoot, signal: input.signal,
  });
  return { ...held, contents: Object.fromEntries([...bytes].map(([file, content]) => [file, content?.toString("base64") ?? null])) };
}
let fixture: GitTestFixtureCopy<StackFixtureState> | null = null;
let batchRoot = "";
let familyRoot = "";
before(async () => {
  fixture = await fixtures.copy(STACK_OPERATIONS_FIXTURE);
  // Other tests reshape the sealed branch; these stack their own layers on pristine copies.
  batchRoot = path.join(fixture.bundleRoot, "r/batch");
  familyRoot = path.join(fixture.bundleRoot, "r/family");
  await fs.cp(path.join(fixture.bundleRoot, fixture.state.sealed.root), batchRoot, { recursive: true });
  await fs.cp(path.join(fixture.bundleRoot, fixture.state.sealed.root), familyRoot, { recursive: true });
}, { timeout: 30_000 });
after(async () => { await fixture?.dispose(); });

function branch<Key extends keyof StackFixtureState>(key: Key) {
  const state = fixture!.state[key];
  const cwd = path.join(fixture!.bundleRoot, state.root);
  const commit = async (threadId: string, proposalId: string, title: string) => await controller.commitProposal({
    cwd, threadId, proposalId, title, description: "", includeNewer: false,
  });
  const read = async (threadId: string, proposalId: string) => await controller.getProposal({ cwd, threadId, proposalId, includeNewer: false });
  const git = async (...args: string[]) => await (await WorkbenchGitRepository.open(cwd)).run(args);
  return { commit, cwd, git, read, state };
}

test("stack projection reuses immutable layers and bulk-reads pending proposal paths", async (context) => {
  const { cwd } = branch("stacked");
  const repository = await WorkbenchGitRepository.open(cwd);
  const entry = await new GitArcRegistry(repository).find({ threadId: "owner" });
  assert.ok(entry?.stackTip);
  const stack = new GitArcStackController(repository);
  const chainReads = context.mock.method(repository, "readCommitAt");
  let firstChainReads = 0;
  let repeatedChainReads = 0;
  await GitObjectReadSession.run(async () => {
    await stack.readChain(entry.stackTip);
    firstChainReads = chainReads.mock.callCount();
    await stack.readChain(entry.stackTip);
    repeatedChainReads = chainReads.mock.callCount();
  });
  chainReads.mock.restore();

  const unreadableTip = "f".repeat(40);
  let objectAvailable = false;
  const warnings = context.mock.method(console, "warn", () => undefined);
  const incompleteReads = context.mock.method(repository, "readCommitAt", async (commitish: string) => (
    commitish === unreadableTip && !objectAvailable
      ? null
      : await WorkbenchGitRepository.prototype.readCommitAt.call(
        repository,
        commitish === unreadableTip ? entry.stackTip! : commitish,
      )
  ));
  let unreadableChainReads = 0;
  let recoveredChainReads = 0;
  await GitObjectReadSession.run(async () => {
    await stack.readChain(unreadableTip);
    unreadableChainReads = incompleteReads.mock.callCount();
    objectAvailable = true;
    await stack.readChain(unreadableTip);
    recoveredChainReads = incompleteReads.mock.callCount();
  });
  incompleteReads.mock.restore();
  warnings.mock.restore();

  const proposalReads = context.mock.method(GitCheckpointStore.prototype, "readProposal");
  const groupedReads = context.mock.method(GitCheckpointStore.prototype, "readProposalSummaryGroups");
  await stack.pendingBaselinePaths(entry);
  const projectionReads = {
    grouped: groupedReads.mock.callCount(),
    serial: proposalReads.mock.callCount(),
  };
  proposalReads.mock.restore();
  groupedReads.mock.restore();

  assert.deepEqual({
    firstChainReads,
    projectionReads,
    retriedUnreadableChain: recoveredChainReads > unreadableChainReads,
    repeatedChainReads,
  }, {
    firstChainReads,
    projectionReads: { grouped: 1, serial: 0 },
    retriedUnreadableChain: true,
    repeatedChainReads: firstChainReads,
  });
});

test("stacked proposals wait on sealed layers, reject sealed mutations and land bottom-up", async () => {
  const { commit, cwd, git, read, state } = branch("stacked");
  const owner = { cwd, threadId: "owner" };
  const repository = await WorkbenchGitRepository.open(cwd);
  const refsBeforeConflict = await repository.listRefsWithValues("refs/worktree");
  await fs.writeFile(path.join(cwd, "one.txt"), "third\n");
  await assert.rejects(controller.createProposal({
    ...owner, amend: true, amendProposalId: state.lower, paths: ["one.txt"], title: "conflicting revision", description: "",
  }), (error) => error instanceof GitArcRejectionError && error.rejection.reason === "proposalRevisionConflict");
  assert.deepEqual(await repository.listRefsWithValues("refs/worktree"), refsBeforeConflict,
    "a conflicting lower-layer revision leaves every Workbench ref unchanged");
  await fs.writeFile(path.join(cwd, "one.txt"), "second\n");

  const revised = await controller.createProposal({
    ...owner, amendProposalId: state.lower, title: "first revised", description: "Clearer message.",
  });
  assert.equal((await read("owner", state.lower)).status, "superseded");
  assert.equal((await read("owner", revised.proposalId)).sealedInLayer, "layer one");
  const upper = await read("owner", state.upper);
  assert.equal(upper.waitingForLayer, "layer one");
  assert.match(upper.changes[0]!.diff, /-first\n\+second/u, "stacked work diffs from the sealed layer");
  const lower = await read("owner", revised.proposalId);
  assert.equal(lower.sealedInLayer, "layer one");
  assert.equal(lower.title, "first revised");
  assert.equal(lower.includeNewerAvailable, false, "newer work belongs to the upper layer");
  const status = await controller.readStatus(owner);
  assert.deepEqual(status.stacked, [{ title: "layer one", pending: [{ proposalId: revised.proposalId, title: "first revised" }] }]);
  assert.deepEqual(status.pending, [{ proposalId: state.upper, title: "second" }]);

  await assert.rejects(controller.rescindProposal({ ...owner, proposalId: revised.proposalId }), /sealed/iu);
  await assert.rejects(commit("owner", state.upper, "second"), /layer one/u);
  await assert.rejects(controller.unstackArc(owner), /builds on/iu);
  await assert.rejects(controller.stashArc(owner), /stack/iu);
  await assert.rejects(controller.adoptArc({ cwd, threadId: "other", source: { threadId: "owner" } }), /stack/iu);
  assert.deepEqual(await controller.readScope(owner).then(scope => scope?.claimedPaths), ["one.txt"], "rejections leave ownership intact");

  const lowerEntry = { proposalId: revised.proposalId, title: "first revised", description: "", includeNewer: false };
  await controller.editArcClaims({ ...owner, inherit: true, addPaths: ["clean.txt"] });
  const worktree = await controller.captureAcceptanceWorktree({ ...owner, entries: [lowerEntry] });
  await fs.writeFile(path.join(cwd, "three.txt"), "adopted after capture\n");
  await controller.editArcClaims({ ...owner, inherit: true, adoptPaths: ["three.txt"] });
  assert.equal((await controller.commitProposals({ ...owner, entries: [lowerEntry], worktree })).failed, null);
  assert.deepEqual(await controller.readScope(owner).then(scope => scope?.claimedPaths), ["clean.txt", "one.txt", "three.txt"],
    "one dirty claim preserves the complete active set, including clean and late-adopted claims");
  assert.equal(await git("show", "HEAD:one.txt"), "first\n");
  assert.equal((await read("owner", state.upper)).waitingForLayer, null);
  await commit("owner", state.upper, "second");
  assert.equal(await git("show", "HEAD:one.txt"), "second\n");
  assert.equal((await controller.findLifecycleState(owner))?.stackLayers, undefined, "a landed stack stops shaping the baseline");
  // Accepted commits carry their proposal time, not the moment each layer happened to land.
  const store = new GitCheckpointStore(await WorkbenchGitRepository.open(cwd));
  const proposedAt = await Promise.all([state.upper, state.lower]
    .map(async id => (await store.readProposal("owner", id)).metadata.proposedAt));
  assert.ok(proposedAt.every(Boolean));
  assert.deepEqual((await git("log", "-2", "--date=raw", "--format=%ad|%cd")).trim().split("\n"),
    proposedAt.map(date => `${date}|${date}`));
  const late = await controller.createProposal({ ...owner, paths: ["three.txt"], title: "late work", description: "" });
  await commit("owner", late.proposalId, "late work");
  const resolved = await controller.readScope(owner);
  assert.equal(resolved?.phase, "resolved");
  assert.deepEqual(resolved?.claimedPaths, [], "acceptance clears the complete active set once every claim is clean");
  assert.deepEqual((await controller.readStatus(owner)).recovery.map(({ kind, paths }) => ({ kind, paths })), [{
    kind: "lost",
    paths: ["clean.txt", "one.txt", "three.txt"],
  }], "status reports the ownership boundary after acceptance clears the active set");
});

test("a lower layer that lands differently makes stacked proposals unavailable", async () => {
  const { read, state } = branch("broken");
  const upper = await read("owner", state.upper);
  assert.equal(upper.status, "unavailable");
  assert.equal(upper.waitingForLayer, null);
});

test("claim and plan changes keep sealed proposals visible, and unstack reopens an unused top layer", async () => {
  const { cwd, read, state } = branch("sealed");
  const owner = { cwd, threadId: "owner" };
  const sealedStatus = await controller.readStatus(owner);
  assert.deepEqual([sealedStatus.dirtyClaims, sealedStatus.cleanClaims], [[], []],
    "sealed baseline guards stay out of default active-claim status");
  assert.deepEqual(sealedStatus.baselineClaims, ["one.txt"]);
  assert.deepEqual((await controller.releaseArc({ ...owner, disown: true })).releasedClaims, []);
  const statusAfterDisown = await controller.readStatus(owner);
  assert.deepEqual(statusAfterDisown.baselineClaims, ["one.txt"],
    "disowning active work preserves pending proposal guards");
  await controller.editArcClaims({ ...owner, inherit: true, addPaths: ["three.txt"] });
  assert.equal((await read("owner", state.lower)).status, "proposed", "continuing work never retires a sealed layer");
  assert.deepEqual((await controller.findLifecycleState(owner))?.proposals.map(({ proposalId }) => proposalId), [state.lower],
    "the sealed proposal stays in the lifecycle list that stack cards render from");

  await fs.writeFile(path.join(cwd, "one.txt"), "first revised\n");
  const revision = await controller.createProposal({
    ...owner, amend: true, amendProposalId: state.lower, paths: ["one.txt"], title: "first revised", description: "",
  });
  assert.equal((await read("owner", state.lower)).status, "superseded");
  assert.match((await read("owner", revision.proposalId)).changes[0]!.diff, /\+first revised/u);
  const reopened = await controller.unstackArc(owner);
  assert.deepEqual([reopened.proposalIds, reopened.stackTip], [[revision.proposalId], null]);
  assert.deepEqual(reopened.layerProposals, [{
    changes: [{ additions: 1, deletions: 1, kind: "update", path: "one.txt" }],
    description: "", proposalId: revision.proposalId, title: "first revised",
  }], "the tip recorded each sealed message and file totals");
  await controller.rescindProposal({ ...owner, proposalId: revision.proposalId });
  await assert.rejects(controller.unstackArc(owner), /stack layer/iu);

  await controller.createPlan({ ...owner, intentName: "upper work", paths: ["one.txt", "three.txt"] });
  const landed = await controller.createProposal({ ...owner, title: "landed before later sealing", description: "" });
  await fs.writeFile(path.join(cwd, "one.txt"), "replacement\n");
  await controller.commitProposal({
    ...owner, proposalId: landed.proposalId, title: "landed before later sealing", description: "", includeNewer: false,
  });
  const replacement = await controller.createProposal({ ...owner, title: "replacement", description: "" });
  await controller.stackArc({ ...owner, title: "replacement layer" });
  const plan = await controller.createPlan({ ...owner, intentName: "upper work", paths: ["one.txt", "three.txt"] });
  await controller.startArc({ ...owner, checkpointCommit: plan.checkpointCommit });
  assert.ok((await controller.findLifecycleState(owner))?.proposals.some(({ proposalId }) => proposalId === replacement.proposalId),
    "activating successor work keeps the sealed proposal in lifecycle ownership");

  const repository = await WorkbenchGitRepository.open(cwd);
  const registry = new GitArcRegistry(repository);
  const active = await registry.find({ threadId: owner.threadId });
  assert.ok(active);
  await registry.set({ ...active, proposalId: null, proposalIds: [] }, active.checkpointCommit);
  assert.deepEqual(
    (await controller.findLifecycleState(owner))?.proposals.map(({ proposalId }) => proposalId),
    [landed.proposalId, replacement.proposalId],
    "committed history remains ahead of stack proposals omitted by older lifecycle state",
  );
  await controller.commitProposal({
    ...owner, proposalId: replacement.proposalId, title: "replacement", description: "", includeNewer: false,
  });
  assert.equal(await repository.run(["show", "HEAD:one.txt"]), "replacement\n");
});

test("outside commits on unsealed paths never strand work beneath a pending stack", async () => {
  const { commit, cwd, git, read, state } = branch("sibling");
  const owner = { cwd, threadId: "owner" };
  const repository = await WorkbenchGitRepository.open(cwd);
  await controller.editArcClaims({ ...owner, inherit: true, addPaths: ["two.txt"] });
  await fs.writeFile(path.join(cwd, "two.txt"), "sibling\nowner\n");
  await controller.editArcClaims({ ...owner, inherit: true, addPaths: ["three.txt"] });
  await controller.continueArc(owner);
  assert.deepEqual((await controller.compare({ ...owner, paths: ["two.txt"] })).changes
    .map(({ additions, deletions, path: filePath }) => ({ additions, deletions, filePath })),
  [{ additions: 1, deletions: 0, filePath: "two.txt" }], "the outside commit is not the owner's change");

  const upper = await controller.createProposal({ ...owner, paths: ["two.txt"], title: "owner two", description: "" });
  const { stackBase } = (await new GitCheckpointStore(repository).readProposal("owner", upper.proposalId)).metadata;
  assert.equal((await repository.readCommitAt(stackBase!))?.identity.parents[0], await repository.currentHead(),
    "the pending stack rebased onto the outside commit");
  const { diff } = (await read("owner", upper.proposalId)).changes[0]!;
  assert.match(diff, /^\+owner$/mu);
  assert.doesNotMatch(diff, /^[-+]sibling$/mu);

  await commit("owner", state.lower, "first");
  await commit("owner", upper.proposalId, "owner two");
  assert.equal(await git("show", "HEAD:one.txt"), "first\n");
  assert.equal(await git("show", "HEAD:two.txt"), "sibling\nowner\n");
});

test("stacking refuses a pending proposal made on content that has since changed beneath it", async () => {
  const { cwd, git } = branch("sibling");
  const owner = { cwd, threadId: "owner" };
  const repository = await WorkbenchGitRepository.open(cwd);
  await controller.editArcClaims({ ...owner, inherit: true, addPaths: ["three.txt"] });
  await fs.writeFile(path.join(cwd, "three.txt"), "ancient\n");
  const ancient = (await git("commit-tree", await repository.writeScopedWorktreeTree(["three.txt"]), "-m", "ancient")).trim();
  await fs.writeFile(path.join(cwd, "three.txt"), "owner\n");
  const stale = await controller.createProposal({ ...owner, paths: ["three.txt"], title: "stale", description: "" });
  // A proposal left behind by a rewrite still names the base it was made on, which no longer matches the stack.
  const store = new GitCheckpointStore(repository);
  const proposal = await store.readProposal("owner", stale.proposalId);
  const rewritten = await store.createProposalCommit(proposal.tree, { ...proposal.metadata, stackBase: ancient }, { previous: proposal });
  await repository.updateRefs([{ newValue: rewritten.commit, oldValue: proposal.proposalCommit, ref: proposal.proposalRef }]);
  const proposedAnyway = async () => "proposed" as const;
  await assert.rejects(
    new GitArcStackController(repository).prepareStack({ threadId: "owner" }, { layerId: "stale", sealedAt: new Date(0).toISOString(), title: "stale" }, proposedAnyway),
    (error: unknown) => error instanceof GitArcRejectionError && error.rejection.reason === "baselineChanged"
      && error.message.includes(stale.proposalId),
  );
});

/** Lands a sealed amendment as offered, then the layer above it; earlier history must survive untouched. */
async function assertSealedAmendCommitsFresh(upperId: string) {
  const { commit, cwd, git, read, state } = branch("amended");
  const amendedHead = (await git("rev-parse", "HEAD")).trim();
  const offered = await read("owner", state.amendment);
  assert.equal(offered.mode, "commit");
  assert.equal(offered.amendTargetSha, null);
  assert.equal(offered.title, "first follow-up");
  assert.deepEqual(offered.changes.map(({ path: filePath }) => filePath), ["one.txt"]);
  await assert.rejects(controller.commitProposal({
    cwd, threadId: "owner", proposalId: state.amendment, title: "first amended", description: "", includeNewer: false, mode: "amend",
  }), (error: unknown) => error instanceof GitArcRejectionError && error.rejection.reason === "cannotCommitAsAmend");
  await commit("owner", state.amendment, offered.title);
  assert.equal((await git("rev-parse", "HEAD~1")).trim(), amendedHead, "committing a sealed amendment never rewrites history");
  assert.equal(await git("show", "HEAD:one.txt"), "amended\n");
  await commit("owner", upperId, "stacked");
  assert.equal(await git("show", "HEAD:one.txt"), "stacked\n");
  assert.equal(await git("log", "-3", "--format=%s"), "stacked\nfirst follow-up\nfirst\n");
}

test("stacking turns an amendment into a fresh commit that lands beneath the layer above", async () => {
  await assertSealedAmendCommitsFresh(branch("amended").state.upper);
});

test("stacking leaves pending rewords unsealed beside the layer", async () => {
  const { cwd, read, state } = branch("reworded");
  const stacked = await controller.stackArc({ cwd, threadId: "owner", title: "content layer" });
  assert.deepEqual(stacked.proposalIds, [state.content]);
  const reword = await read("owner", state.reword);
  assert.equal(reword.status, "proposed");
  assert.equal(reword.sealedInLayer, null);
});

test("transferred claims keep sealed proposals committable, never lower a stack tip, and fast-forward a child on a lower layer", async () => {
  const { commit, cwd, git, read, state } = branch("transfer");
  const registry = new GitArcRegistry(await WorkbenchGitRepository.open(cwd));
  const owner = async (threadId: string) => await registry.find({ threadId });
  const parentTip = (await owner("parent"))?.stackTip;
  const childTip = (await owner("child"))?.stackTip;
  const revisedLower = await controller.createProposal({
    cwd, threadId: "parent", amendProposalId: state.lower, title: "parent one revised", description: "",
  });
  assert.notEqual((await owner("parent"))?.stackTip, parentTip, "the parent's dependent upper layer follows the revision");
  assert.notEqual((await owner("child"))?.stackTip, childTip, "the child's inherited lower-layer tip follows the revision");
  // The child holds three.txt on layer one; the parent has since sealed layer two. Taking it back keeps the parent's top.
  await (await controller.prepareAdoption({
    cwd, threadId: "parent", source: { threadId: "child" }, selectedPaths: ["three.txt"],
  })).apply();
  const revisedParentTip = (await owner("parent"))?.stackTip;
  assert.deepEqual([(await owner("parent"))?.stackTip, (await owner("child"))?.claimedPaths], [revisedParentTip, []]);
  await (await controller.prepareReleaseToChild({
    cwd, threadId: "child", source: { threadId: "parent" }, selectedPaths: ["two.txt"],
  })).apply();
  await assert.rejects(controller.editArcClaims({ cwd, threadId: "child", inherit: true, removePaths: ["two.txt"] }),
    (error) => error instanceof GitArcRejectionError && error.rejection.reason === "sealedStackContent",
    "unlanded sealed content keeps its claim, and says so");
  await fs.writeFile(path.join(cwd, "two.txt"), "child builds on two\n");
  // Build views hold other owners' dirty claims at their stack-aware baselines and mirror only into ignored folders.
  await fs.appendFile(path.resolve(cwd, (await git("rev-parse", "--git-path", "info/exclude")).trim()), "\nbuild-out/\n");
  const out = path.join(cwd, "build-out");
  const repository = await WorkbenchGitRepository.open(cwd);
  const sorted = (held: ReadonlyArray<{ paths: string[]; threadId: string }>) => held.map(({ paths, threadId }) => ({ paths: [...paths].sort(), threadId }));
  const view = async (threadId: string, holdOwn = false) => {
    const built = await controller.readClaimView({ cwd, threadId, holdOwn });
    // Held-path reads skip composing the view but must list its held paths and read its bytes there.
    const held = await readHeld({ cwd, threadId, holdOwn });
    const files = built.held.flatMap(({ paths }) => paths);
    const viewFiles = await repository.readTreeFiles(built.tree, files);
    assert.deepEqual(
      [held.head, sorted(held.held), await repository.readTreeFiles(held.baseline, files), held.contents],
      [built.head, sorted(built.held), viewFiles, Object.fromEntries(files.map(file => [file, viewFiles.get(file)?.bytes.toString("base64") ?? null]))],
    );
    return { ...built, ...await controller.mirrorClaimView({ into: out, paths: ["two.txt"], repoRoot: built.repoRoot, tree: built.tree }) };
  };
  await fs.mkdir(out);
  await fs.writeFile(path.join(out, "keep.txt"), "outside the mirrored paths\n");
  const parentView = await view("parent");
  assert.ok(parentView.held.some(({ paths, threadId }) => threadId === "child" && paths.includes("two.txt")));
  assert.deepEqual([(await fs.readdir(out)).sort(), await fs.readFile(path.join(out, "two.txt"), "utf8")], [[".wb-arc-tree.json", "keep.txt", "two.txt"], "parent two\n"]);
  const unchanged = await controller.mirrorClaimView({ into: out, paths: ["two.txt"], repoRoot: parentView.repoRoot, tree: parentView.tree });
  assert.deepEqual([unchanged.written, unchanged.deleted], [0, 0], "unchanged files are left alone");
  await view("child");
  assert.equal(await fs.readFile(path.join(out, "two.txt"), "utf8"), "child builds on two\n");
  await view("child", true);
  assert.equal(await fs.readFile(path.join(out, "two.txt"), "utf8"), "parent two\n", "the child's baseline is the parent's newest layer");
  // Whole-tree mirrors never touch files they didn't write, and remove their own once those leave the view.
  assert.ok((await controller.mirrorClaimView({ into: out, paths: [], repoRoot: cwd, tree: parentView.tree })).written > 0);
  const emptySource = path.resolve(cwd, (await git("rev-parse", "--git-path", "wb-empty-tree")).trim());
  await fs.writeFile(emptySource, "");
  const emptyTree = (await git("hash-object", "-t", "tree", "-w", emptySource)).trim();
  await controller.mirrorClaimView({ into: out, paths: [], repoRoot: cwd, tree: emptyTree });
  assert.deepEqual(await fs.readdir(out), ["keep.txt"]);
  await assert.rejects(controller.mirrorClaimView({ into: path.join(cwd, "tracked-out"), paths: [], repoRoot: cwd, tree: parentView.tree }), /gitignored/u);
  const child = await controller.createProposal({ cwd, threadId: "child", paths: ["two.txt"], title: "child", description: "" });
  assert.equal((await read("child", child.proposalId)).waitingForLayer, "layer one", "it waits on the lowest unlanded layer");
  // Both layers land in one batch; the batch stops at its first failure with earlier entries landed.
  const batch = await controller.commitProposals({ cwd, threadId: "parent", entries: [
    { proposalId: revisedLower.proposalId, title: "parent one revised", description: "", includeNewer: false },
    { proposalId: state.upper, title: "parent two", description: "", includeNewer: false },
    { proposalId: "missing", title: "missing", description: "", includeNewer: false },
  ] });
  assert.deepEqual([batch.landed.map(({ status, title }) => `${title}:${status}`), batch.failed?.proposalId],
    [["parent one revised:committed", "parent two:committed"], "missing"]);
  assert.equal(await git("log", "-2", "--format=%s"), "parent two\nparent one revised\n");
  // Landed parent layers are the child's baseline, not drift in its claims.
  assert.match((await controller.diff({ cwd, threadId: "child", paths: ["two.txt"] })).diff, /-parent two\n\+child builds on two/u);
  // The parent commits one.txt past the landing, then hands it over: the child's checkpoint moves onto that HEAD,
  // so its landed tip must stop measuring the later commit.
  await controller.editArcClaims({ cwd, threadId: "parent", inherit: true, addPaths: ["one.txt"] });
  await fs.writeFile(path.join(cwd, "one.txt"), "parent three\n");
  const later = await controller.createProposal({ cwd, threadId: "parent", paths: ["one.txt"], title: "parent three", description: "" });
  await fs.writeFile(path.join(cwd, "one.txt"), "handed over\n");
  await commit("parent", later.proposalId, "parent three");
  await (await controller.prepareReleaseToChild({
    cwd, threadId: "child", source: { threadId: "parent" }, selectedPaths: ["one.txt"], transferDirty: true,
  })).apply();
  assert.match((await controller.diff({ cwd, threadId: "child", paths: ["one.txt"] })).diff, /-parent three\n\+handed over/u);
  await controller.editArcClaims({ cwd, threadId: "child", inherit: true });
  await commit("child", child.proposalId, "child");
  assert.equal(await git("show", "HEAD:two.txt"), "child builds on two\n");
});

test("a stack accepted in one batch lands as one claim transition and outcome", async (context) => {
  const cwd = batchRoot;
  const owner = { cwd, threadId: "owner" };
  const repository = await WorkbenchGitRepository.open(cwd);
  const lower = fixture!.state.sealed.lower;
  await controller.editArcClaims({ ...owner, inherit: true, addPaths: ["three.txt", "four.txt"] });
  await fs.writeFile(path.join(cwd, "one.txt"), "second\n");
  const middle = await controller.createProposal({ ...owner, paths: ["one.txt"], title: "second", description: "" });
  await controller.stackArc({ ...owner, title: "layer two" });
  await fs.writeFile(path.join(cwd, "three.txt"), "third\n");
  const upper = await controller.createProposal({ ...owner, paths: ["three.txt"], title: "third", description: "" });
  await controller.stackArc({ ...owner, title: "layer three" });
  await fs.writeFile(path.join(cwd, "four.txt"), "still dirty\n");
  const agentRefs = path.posix.dirname(checkpointNamespace("owner"));
  const refCounts = async () => ({
    checkpoints: (await repository.listRefs(`${agentRefs}/checkpoints`)).length,
    outcomes: (await repository.listRefs(`${agentRefs}/arc-outcomes`)).length,
  });
  const before = await refCounts();
  const classifications = context.mock.method(WorkbenchGitHistoryRewriter.prototype, "classifyAmendability");
  const progress: string[] = [];
  const publishRefs = WorkbenchGitRepository.prototype.publishRefsAfterIndexNormalization;
  const publications = context.mock.method(WorkbenchGitRepository.prototype, "publishRefsAfterIndexNormalization", function (
    this: WorkbenchGitRepository, ...args: Parameters<typeof publishRefs>
  ) {
    progress.push("publish");
    return publishRefs.apply(this, args);
  });
  const batch = await controller.commitProposals({
    ...owner,
    entries: [[lower, "first"], [middle.proposalId, "second"], [upper.proposalId, "third"]]
      .map(([proposalId, title]) => ({ proposalId: proposalId!, title: title!, description: "", includeNewer: false })),
    onAdvance: proposalId => progress.push(proposalId),
  });
  classifications.mock.restore();
  publications.mock.restore();
  assert.equal(batch.failed, null);
  assert.deepEqual(progress, [lower, middle.proposalId, upper.proposalId, "publish"],
    "the acceptance advances past each proposal as its commit is built, before the shared publish");
  assert.deepEqual([batch.landed.map(({ amendability }) => amendability?.status), classifications.mock.callCount()],
    [["available", "available", "available"], 0], "freshly landed commits are amendable without walking history");
  assert.equal(await repository.run(["log", "-3", "--format=%s"]), "third\nsecond\nfirst\n");
  const after = await refCounts();
  assert.deepEqual({ checkpoints: after.checkpoints - before.checkpoints, outcomes: after.outcomes - before.outcomes },
    { checkpoints: 1, outcomes: 1 }, "the batch publishes one successor checkpoint and one outcome, not one per proposal");
  assert.deepEqual((await controller.readStatus(owner)).accepted.map(({ proposalId }) => proposalId).sort(),
    [lower, middle.proposalId, upper.proposalId].sort());
  assert.equal((await controller.findLifecycleState(owner))?.stackLayers, undefined, "the landed stack stops shaping the baseline");
  const scope = await controller.readScope(owner);
  assert.deepEqual([scope?.phase, scope?.claimedPaths], ["active", ["four.txt"]], "the dirty claim keeps the arc active");
});

test("arc tree and held-path composition and mirroring stop once their caller disconnects", async () => {
  const { cwd, git } = branch("stacked");
  await fs.appendFile(path.resolve(cwd, (await git("rev-parse", "--git-path", "info/exclude")).trim()), "\nabort-out/\n");
  const aborted = AbortSignal.abort(new Error("caller left"));
  await assert.rejects(controller.readClaimView({ cwd, threadId: "owner", holdOwn: false, signal: aborted }), /caller left/u);
  await assert.rejects(controller.readHeldPaths({ cwd, threadId: "owner", holdOwn: false, signal: aborted }), /caller left/u);
  const held = await controller.readHeldPaths({ cwd, threadId: "owner", holdOwn: false });
  await assert.rejects(controller.readHeldContents({
    baseline: held.baseline, paths: held.held.flatMap(({ paths }) => paths), repoRoot: held.repoRoot, signal: aborted,
  }), /caller left/u);
  const view = await controller.readClaimView({ cwd, threadId: "owner", holdOwn: false });
  const out = path.join(cwd, "abort-out");
  await assert.rejects(controller.mirrorClaimView({ into: out, paths: [], repoRoot: view.repoRoot, signal: aborted, tree: view.tree }), /caller left/u);
  await assert.rejects(fs.access(out), "nothing is mirrored for a departed caller");
});

test("held paths cover other threads' whole claims at the view's bytes, before and after those threads edit them", async () => {
  const { cwd, git } = branch("stacked");
  await fs.mkdir(path.join(cwd, "empty-folder"));
  await controller.editArcClaims({ cwd, threadId: "other", inherit: true, addPaths: ["empty-folder", "fresh.txt", "planned.txt"] });
  const read = async () => await readHeld({ cwd, threadId: "owner", holdOwn: false });
  const expected = {
    "fresh.txt": null,
    "planned.txt": null,
    "two.txt": Buffer.from(await git("show", "HEAD:two.txt")).toString("base64"),
  };
  const clean = await read();
  assert.deepEqual(clean.contents, expected, "clean and not-yet-created claims hold, while a folder on disk stays readable");
  await fs.writeFile(path.join(cwd, "two.txt"), "other edit\n");
  await fs.writeFile(path.join(cwd, "fresh.txt"), "new\n");
  assert.deepEqual((await read()).contents, expected, "editing a claim changes nothing the caller's build reads");
  const listed = (held: ReadonlyArray<{ paths: string[] }>) => held.flatMap(({ paths }) => paths).sort();
  assert.deepEqual(
    listed((await controller.readClaimView({ cwd, threadId: "owner", holdOwn: false })).held),
    listed(clean.held),
    "arc trees list the same held paths",
  );
});

test("held contents ship only paths whose baseline bytes differ from the caller's disk digests, or that it did not digest", async () => {
  const { cwd, git } = branch("stacked");
  await controller.editArcClaims({ cwd, threadId: "other", inherit: true, addPaths: ["planned.txt"] });
  const held = await controller.readHeldPaths({ cwd, threadId: "owner", holdOwn: false });
  const paths = held.held.flatMap(({ paths }) => paths).sort();
  assert.ok(paths.includes("planned.txt") && paths.includes("two.txt"), paths.join(", "));
  const matching = new Map(await Promise.all(paths.map(async file => [
    file, await git("show", `HEAD:${file}`).then(text => checkoutDigest(Buffer.from(text)), () => null),
  ] as const)));
  const read = async (diskDigests: Map<string, string | null>) => [...(await controller.readHeldContents({
    baseline: held.baseline, diskDigests, paths, repoRoot: held.repoRoot,
  })).keys()].sort();
  assert.deepEqual(await read(matching), [], "disk matching the baseline (absences included) ships nothing");
  assert.deepEqual(await read(new Map([...matching, ["two.txt", checkoutDigest(Buffer.from("half-written"))]])), ["two.txt"],
    "a sibling's live or partial edit ships the baseline bytes instead");
  const created = new Map([...matching, ["planned.txt", checkoutDigest(Buffer.from("created"))]]);
  created.delete("two.txt");
  assert.deepEqual(await read(created), ["planned.txt", "two.txt"], "undigested paths ship, and a file the baseline lacks ships as absent");
});

async function family(name: string) {
  const cwd = path.join(fixture!.bundleRoot, "r", name);
  await fs.cp(familyRoot, cwd, { recursive: true });
  const registry = new GitArcRegistry(await WorkbenchGitRepository.open(cwd));
  const tip = async (threadId: string) => (await registry.find({ threadId }))?.stackTip ?? null;
  const seal = async (content: string, children: string[] = []) => {
    await fs.writeFile(path.join(cwd, "one.txt"), content);
    await controller.createProposal({ cwd, threadId: "owner", paths: ["one.txt"], title: content.trim(), description: "" });
    await controller.stackArc({ cwd, threadId: "owner", title: content.trim(), stackChildThreadIds: children });
    return await tip("owner");
  };
  const held = async (threadId: string, file: string) => {
    const bytes = (await readHeld({ cwd, threadId, holdOwn: false })).contents[file];
    return typeof bytes === "string" ? Buffer.from(bytes, "base64").toString() : bytes;
  };
  return { cwd, held, seal, tip };
}

test("a subagent builds on its parent's pending stack from its first plan and follows each seal", async () => {
  const { cwd, held, seal, tip } = await family("family-follow");
  await controller.createPlan({ cwd, threadId: "child", intentName: "child work", paths: ["child.txt"], stackParentThreadId: "owner" });
  assert.equal(await tip("child"), await tip("owner"));
  assert.equal(await held("child", "one.txt"), "first\n", "a planning child's build already reads the sealed layer");

  const second = await seal("second\n", ["child"]);
  assert.equal(await tip("child"), second);
  assert.equal(await held("child", "one.txt"), "second\n");
  assert.equal(await tip("other"), null, "threads outside the family never move");
  assert.notEqual(await held("other", "one.txt"), "second\n");

  await controller.startArc({ cwd, threadId: "child" });
  assert.equal(await tip("child"), second, "activation keeps the inherited tip");
  await fs.writeFile(path.join(cwd, "child.txt"), "child\n");
  const proposed = await controller.createProposal({ cwd, threadId: "child", paths: ["child.txt"], title: "child", description: "" });
  await assert.rejects(controller.commitProposal({
    cwd, threadId: "child", proposalId: proposed.proposalId, title: "child", description: "", includeNewer: false,
  }), "a child's proposal lands after the stack beneath it");

  await seal("third\n", ["child"]);
  assert.equal(await tip("child"), second, "a pending proposal keeps its stack base");
  await controller.stackArc({ cwd, threadId: "child", title: "child layer" });
  const childLayer = await tip("child");
  await seal("fourth\n", ["child"]);
  assert.equal(await tip("child"), childLayer, "a child's own layer stays where it was sealed");
});

test("a child on a stack that fully landed follows the parent's next one", async () => {
  const { cwd, seal, tip } = await family("family-landed");
  await controller.createPlan({ cwd, threadId: "child", intentName: "child work", paths: ["child.txt"], stackParentThreadId: "owner" });
  await controller.commitProposal({
    cwd, threadId: "owner", proposalId: fixture!.state.sealed.lower, title: "first", description: "", includeNewer: false,
  });
  await controller.createAndStartPlan({ cwd, threadId: "owner", intentName: "next stack", paths: ["one.txt"] });
  const next = await seal("second\n", ["child"]);
  assert.equal(await tip("child"), next);
});

test("a child that never plans builds on its parent's pending stack", async () => {
  const { cwd, seal } = await family("family-reader");
  const read = async (stackParentThreadId: string | null) => {
    const held = await readHeld({ cwd, threadId: "reviewer", holdOwn: false, stackParentThreadId });
    return Buffer.from(held.contents?.["one.txt"] ?? "", "base64").toString();
  };
  assert.equal(await read("owner"), "first\n");
  await seal("second\n");
  assert.equal(await read("owner"), "second\n", "it reads the parent's newest layer with nothing to move");
  assert.notEqual(await read(null), "second\n", "a thread with no parent stays at HEAD");
});

test("a claim transferred to an inactive plan holds at the stack for everyone, recipient included", async () => {
  const { cwd, held, seal, tip } = await family("family-inactive");
  await controller.createPlan({ cwd, threadId: "planner", intentName: "takes one", paths: ["one.txt"] });
  const top = await seal("second\n");
  await (await controller.prepareReleaseToChild({
    cwd, threadId: "planner", source: { threadId: "owner" }, selectedPaths: ["one.txt"],
  })).apply();
  assert.equal(await tip("planner"), top);
  await fs.writeFile(path.join(cwd, "one.txt"), "planner edit\n");
  assert.equal(await held("owner", "one.txt"), "second\n", "the releasing parent still reads its sealed layer");
  assert.notEqual(await held("other", "one.txt"), "planner edit\n", "the recipient's edits stay held from other threads");
});

test("only a parent's pending stack attaches, children with no tip join the first seal, and saved work stays put", async () => {
  const { cwd, seal, tip } = await family("family-unstacked");
  await controller.createPlan({ cwd, threadId: "plain", intentName: "top level", paths: ["plain.txt"] });
  assert.equal(await tip("plain"), null, "top-level threads never attach");
  await controller.createPlan({ cwd, threadId: "orphan", intentName: "unknown parent", paths: ["orphan.txt"], stackParentThreadId: "absent" });
  assert.equal(await tip("orphan"), null);

  await controller.restackArc({ cwd, threadId: "owner", drop: [fixture!.state.sealed.lower], fold: [], strip: [] });
  await controller.createPlan({ cwd, threadId: "early", intentName: "early", paths: ["early.txt"], stackParentThreadId: "owner" });
  assert.equal(await tip("early"), null, "a parent with no pending stack leaves plain HEAD");
  await controller.createAndStartPlan({ cwd, threadId: "stasher", intentName: "stash", paths: ["stash.txt"] });
  await fs.writeFile(path.join(cwd, "stash.txt"), "saved\n");
  await controller.stashArc({ cwd, threadId: "stasher" });

  const sealed = await seal("again\n", ["early", "stasher"]);
  assert.equal(await tip("early"), sealed);
  assert.equal(await tip("stasher"), null, "saved work cannot sit on a pending stack");
});

test("pending layers shape a thread's view after its last claims leave, until they land", async () => {
  const { cwd, held, tip } = await family("family-resolved");
  await (await controller.prepareReleaseToChild({
    cwd, threadId: "child", source: { threadId: "owner" }, selectedPaths: ["one.txt"],
  })).apply();
  assert.ok(await tip("owner"));
  assert.equal(await held("owner", "one.txt"), "first\n", "a resolved owner keeps its pending layers in view");

  await controller.commitProposal({
    cwd, threadId: "owner", proposalId: fixture!.state.sealed.lower, title: "first", description: "", includeNewer: false,
  });
  const repository = await WorkbenchGitRepository.open(cwd);
  await fs.writeFile(path.join(cwd, "one.txt"), "later\n");
  await repository.run(["commit", "--quiet", "-m", "later", "--", "one.txt"]);
  assert.equal(await held("owner", "one.txt"), "later\n", "landed layers stop shaping a thread with no live arc");
});

test("uncommitted attributes change nothing a held read returns", async () => {
  const { cwd, git } = branch("stacked");
  const read = async () => (await readHeld({ cwd, threadId: "owner", holdOwn: false })).contents;
  const expected = Buffer.from(await git("show", "HEAD:two.txt")).toString("base64");
  await fs.writeFile(path.join(cwd, ".gitattributes"), "two.txt text eol=crlf\n");
  try {
    assert.equal((await read())?.["two.txt"], expected);
  } finally {
    await fs.rm(path.join(cwd, ".gitattributes"));
  }
});
