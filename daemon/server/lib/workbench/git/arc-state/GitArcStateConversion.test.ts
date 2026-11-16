/*
 * No production exports. Wards for the hard cutover, converting with the state tree on as the daemon does: a repository
 * with live arcs, proposals, a sealed layer and history converts to a state tree holding the same facts, archives and
 * deletes its legacy storage behind a registry tombstone legacy readers refuse, and never converts twice; a conversion
 * that does not verify leaves every legacy ref untouched.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { GIT_ARC_THREAD_REFS } from "workbench-shared/workbench/git/git-arc-storage";
import WorkbenchTemporaryDirectory from "../../WorkbenchTemporaryDirectory";
import GitArcRegistry, { GitArcStorageUnconvertedError, REGISTRY_REF } from "../GitArcRegistry";
import GitArcStorageLayout from "../GitArcStorageLayout";
import GitCheckpointStore from "../GitCheckpointStore";
import GitObjectReadSession from "../GitObjectReadSession";
import WorkbenchGitCheckpointController from "../WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "../WorkbenchGitRepository";
import GitArcStateConversion, { LEGACY_REGISTRY_TOMBSTONE } from "./GitArcStateConversion";
import GitArcStateTransaction from "./GitArcStateTransaction";
import GitArcStateTree from "./GitArcStateTree";
import { comparableGitArcRegistryRow, readGitArcStateRegistryRows } from "./git-arc-state-registry-rows";
import { threadStatePath } from "./git-arc-state-paths";
import { setGitArcStateEnabled, withLegacyGitArcStorage as legacy } from "./git-arc-state-switch";

const execFileAsync = promisify(execFile);
/** Git knows the empty tree without storing it. */
const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
setGitArcStateEnabled(true);

/** Legacy arcs, as a daemon from before the cutover left them. */
async function legacyRepository(context: TestContext) {
  return await legacy(async () => await buildLegacyRepository(context));
}

async function buildLegacyRepository(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-arc-state-convert-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root, { recursive: true });
  const git = async (...args: string[]) => await execFileAsync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { windowsHide: true });
  await git("init", "-q");
  for (const file of ["one.txt", "two.txt", "three.txt"]) await fs.writeFile(path.join(root, file), `${file}\n`);
  await git("add", "-A");
  await git("commit", "-q", "-m", "base");
  const controller = new WorkbenchGitCheckpointController();
  await controller.createAndStartPlan({ cwd: root, threadId: "owner", intentName: "stacked work", paths: ["one.txt", "two.txt"] });
  await controller.createAndStartPlan({ cwd: root, threadId: "other", intentName: "other work", paths: ["three.txt"] });
  await fs.writeFile(path.join(root, "one.txt"), "first\n");
  await controller.createProposal({ cwd: root, threadId: "owner", paths: ["one.txt"], title: "first", description: "" });
  await controller.stackArc({ cwd: root, threadId: "owner", title: "layer one" });
  await fs.writeFile(path.join(root, "two.txt"), "pending\n");
  const pending = (await controller.createProposal({ cwd: root, threadId: "owner", paths: ["two.txt"], title: "second", description: "" })).proposalId;
  return { pending, repository: new WorkbenchGitRepository(root) };
}

test("live legacy arcs convert to an equivalent state tree, archive their storage and convert only once", async (context) => {
  const { pending, repository } = await legacyRepository(context);
  const result = await GitObjectReadSession.run(async () => await GitArcStateConversion.convert(repository));
  assert.equal(result.converted, true);
  assert.ok(result.deletedRefs > 3);
  assert.deepEqual(await legacy(async () => await repository.listRefsWithValues(GIT_ARC_THREAD_REFS)), []);
  assert.ok(await repository.readRef("refs/worktree/workbench/legacy-archive"));
  // An older generation's late operation meets the tombstone: its registry read fails closed, and its storage
  // conversion leaves the cut-over repository alone instead of rebuilding an empty legacy registry.
  assert.equal((await repository.readBlobAtRef(REGISTRY_REF))?.contents, LEGACY_REGISTRY_TOMBSTONE);
  await assert.rejects(legacy(async () => await new GitArcRegistry(repository).list()), GitArcStorageUnconvertedError);
  assert.equal((await GitArcStorageLayout.convert(repository, async () => null)).converted, false);
  assert.equal((await repository.readBlobAtRef(REGISTRY_REF))?.contents, LEGACY_REGISTRY_TOMBSTONE);

  const state = await GitArcStateTree.read(repository);
  assert.deepEqual((await state.threadIds()).sort(), ["other", "owner"]);
  assert.deepEqual(await state.claims("other"), new Map([["three.txt", "active"]]));
  const owner = await state.entry("owner");
  assert.equal(owner?.phase, "active");
  assert.ok(owner?.stackTip);
  // The sealed layer's proposal stays pending until it commits, beside the unsealed one.
  assert.equal(owner?.counts.pendingProposals, 2);
  // Layers stay commits on the stack tip's chain, which the entry's root keeps reachable.
  assert.equal((await state.node(`${threadStatePath("owner", "roots")}/stack-tip`))?.id, owner?.stackTip);
  assert.equal((await state.proposal("owner", pending))?.metadata.status, "proposed");

  assert.equal((await GitObjectReadSession.run(async () => await GitArcStateConversion.convert(repository))).converted, false);

  // The converted state serves arc reads: the owner's checkpoint and its sealed layer tip stay in its timeline.
  const store = new GitCheckpointStore(repository);
  await GitObjectReadSession.run(async () => {
    assert.equal((await store.readCheckpoint("owner", owner!.checkpointCommit)).checkpointCommit, owner!.checkpointCommit);
    assert.equal((await store.readCheckpoint("owner", owner!.stackTip!)).metadata?.kind, "stack");
  });
});

test("stashed paths and an inactive plan over a retained arc convert without becoming live claims", async (context) => {
  const { repository } = await legacyRepository(context);
  const controller = new WorkbenchGitCheckpointController();
  const root = repository.root;
  const before = await legacy(async () => {
    await fs.writeFile(path.join(root, "three.txt"), "stashed\n");
    await controller.stashArc({ cwd: root, threadId: "other" });
    // The owner's dirty claims stay retained beneath a new inactive plan.
    await controller.createPlan({ cwd: root, threadId: "owner", intentName: "next", paths: ["one.txt", "two.txt", "three.txt"] });
    return await new GitArcRegistry(repository).list();
  });
  const owner = before.find(row => row.threadId === "owner");
  assert.equal(owner?.phase, "plan");
  assert.ok(owner?.retainedArc?.claimedPaths.length);
  assert.ok(before.find(row => row.threadId === "other")?.claimedPaths.length);
  const result = await GitObjectReadSession.run(async () => await GitArcStateConversion.convert(repository));
  assert.equal(result.converted, true);
  const state = await GitArcStateTree.read(repository);
  const rows = new Map((await readGitArcStateRegistryRows(state)).map(row => [row.threadId, row]));
  for (const row of before) assert.deepEqual(comparableGitArcRegistryRow(rows.get(row.threadId)!), comparableGitArcRegistryRow(row));
  assert.equal((await state.entry("other"))?.phase, "stashed");
  assert.deepEqual(await state.holders(["three.txt"]), new Map([["three.txt", []]]));
});

/** Points the state ref at an empty state commit, as an arc operation after a cutover that found nothing does. */
async function writeEmptyState(repository: WorkbenchGitRepository) {
  const git = async (...args: string[]) => (await execFileAsync("git", ["-C", repository.root, "-c", "user.name=Test", "-c", "user.email=test@localhost", ...args], { windowsHide: true })).stdout.trim();
  const commit = await git("commit-tree", "-m", "arc state", EMPTY_TREE);
  await git("update-ref", "refs/worktree/workbench/state", commit);
}

test("a state tree beside an empty legacy registry tombstones the registry instead of refusing", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-arc-state-empty-");
  context.after(async () => await temporary.dispose());
  await execFileAsync("git", ["init", "-q", temporary.path], { windowsHide: true });
  const repository = new WorkbenchGitRepository(temporary.path);
  const empty = await repository.writeBlob(`${JSON.stringify({ entries: [], version: 2 })}\n`);
  await repository.updateRef(REGISTRY_REF, empty);
  await writeEmptyState(repository);

  const result = await GitObjectReadSession.run(async () => await GitArcStateConversion.convert(repository));
  assert.equal(result.converted, false);
  assert.equal((await repository.readBlobAtRef(REGISTRY_REF))?.contents, LEGACY_REGISTRY_TOMBSTONE);
});

test("a state tree beside live legacy arcs still refuses to convert twice", async (context) => {
  const { repository } = await legacyRepository(context);
  const before = await legacy(async () => await repository.listRefsWithValues(GIT_ARC_THREAD_REFS));
  const registry = await repository.readBlobAtRef(REGISTRY_REF);
  await writeEmptyState(repository);
  await assert.rejects(GitObjectReadSession.run(async () => await GitArcStateConversion.convert(repository)), /refusing to convert twice/u);
  assert.deepEqual(await legacy(async () => await repository.listRefsWithValues(GIT_ARC_THREAD_REFS)), before);
  assert.equal((await repository.readBlobAtRef(REGISTRY_REF))?.blob, registry?.blob);
});

test("a conversion that does not verify leaves the legacy storage untouched", async (context) => {
  const { repository } = await legacyRepository(context);
  const before = await legacy(async () => await repository.listRefsWithValues(GIT_ARC_THREAD_REFS));
  const setRow = GitArcStateTransaction.prototype.setRow;
  // A converter that loses one claim on the way.
  context.mock.method(GitArcStateTransaction.prototype, "setRow", async function (
    this: GitArcStateTransaction, ...[threadId, input, claims, lifecycle]: Parameters<typeof setRow>
  ) {
    const lossy = claims.map(({ changes, trie }) => ({ changes: new Map([...changes].slice(1)), trie }));
    return await setRow.call(this, threadId, input, lossy, lifecycle);
  });
  await assert.rejects(GitObjectReadSession.run(async () => await GitArcStateConversion.convert(repository)), /did not verify/u);
  assert.deepEqual(await legacy(async () => await repository.listRefsWithValues(GIT_ARC_THREAD_REFS)), before);
  const registry = await repository.readBlobAtRef(REGISTRY_REF);
  assert.ok(registry && registry.contents !== LEGACY_REGISTRY_TOMBSTONE);
  assert.equal(await repository.readRef("refs/worktree/workbench/state"), null);
});
