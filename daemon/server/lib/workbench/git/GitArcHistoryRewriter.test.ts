/*
 * Exports: none. Tests protect frozen stash merge bases, process document backups, recorded origins, stack tips
 * recomposing from sealed proposals, settled proposals never conflicting, and repeated rewrites skipping untouched
 * checkpoint reads during history remapping.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { GIT_ARC_THREAD_REFS, threadStorageRef } from "workbench-shared/workbench/git/git-arc-storage";

import GitArcHistoryRewriter, { remapGitArcClaimLossHead } from "./GitArcHistoryRewriter";
import GitArcRegistry from "./GitArcRegistry";
import GitObjectReadSession from "./GitObjectReadSession";
import GitProcessDocumentStore from "./GitProcessDocumentStore";
import GitTestFixtureCache from "./GitTestFixtureCache";
import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitHistoryRewriter from "./WorkbenchGitHistoryRewriter";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

test("history remapping preserves frozen stash bases and advances ordinary loss boundaries", () => {
  const oldHead = "a".repeat(40);
  const newHead = "b".repeat(40);
  const commits = new Map([[oldHead, newHead]]);
  assert.equal(remapGitArcClaimLossHead({ frozen: true, head: oldHead }, commits), oldHead);
  assert.equal(remapGitArcClaimLossHead({ frozen: false, head: oldHead }, commits), newHead);
  assert.equal(remapGitArcClaimLossHead({ frozen: true, head: null }, commits), null);
});

test("history replacement leaves process document backups alone, and reports one whose object went missing", async context => {
  const fixture = await new GitTestFixtureCache().copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const store = new GitProcessDocumentStore(repository);
  const identity = { threadId: "thread" };
  await fs.writeFile(path.join(fixture.root, "notes.md"), "notes\n");
  await store.admit(identity, ["notes.md"]);
  const backup = await store.backup(identity, ["notes.md"]);
  assert.ok(backup);
  const previous = await repository.currentHead();
  assert.ok(previous);
  const next = await repository.createCommitFromTree(await repository.resolveTree(previous), previous, "replacement");
  const ref = threadStorageRef("thread", "process-documents");
  const rewrite = await new GitArcHistoryRewriter(repository).prepare(new Map([[previous, next]]));
  assert.equal(rewrite.updates.some(update => update.ref === ref), false);
  assert.equal(rewrite.deletes.some(entry => entry.ref === ref), false);

  const missing = "0123456789abcdef0123456789abcdef01234567";
  const refs = repository.listRefsWithValues.bind(repository);
  repository.listRefsWithValues = async (...namespaces) => (await refs(...namespaces))
    .map(entry => entry.ref === ref ? { ...entry, objectType: "missing" as const, value: missing } : entry);
  const damaged = await new GitArcHistoryRewriter(repository).prepare(new Map([[previous, next]]));
  assert.ok(damaged.warnings.some(warning => warning.includes(ref)));
});

test("a repeated rewrite judges untouched checkpoints without reading them again, yet still rewrites one it moves", async context => {
  const fixture = await new GitTestFixtureCache().copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  await new WorkbenchGitCheckpointController().createAndStartPlan({ cwd: fixture.root, threadId: "owner", intentName: "work", paths: ["one.txt"] });
  const head = (await repository.currentHead())!;
  const tree = await repository.resolveTree(head);
  const unrelated = await repository.createCommitFromTree(tree, head, "unrelated");
  const unrelatedRewrite = await repository.createCommitFromTree(tree, head, "unrelated rewritten");
  const checkpoints = (await repository.listRefsWithValues(GIT_ARC_THREAD_REFS))
    .filter(({ objectType, ref }) => objectType === "commit" && ref.includes("/checkpoints/"));
  assert.ok(checkpoints.length);
  const prepare = async (from: string, to: string) => await GitObjectReadSession.run(async () => (
    await new GitArcHistoryRewriter(repository).prepare(new Map([[from, to]]))
  ));

  await prepare(unrelated, unrelatedRewrite);
  const requested: string[] = [];
  const readCommits = repository.readCommits.bind(repository);
  repository.readCommits = async commits => {
    requested.push(...commits);
    return await readCommits(commits);
  };
  const untouched = await prepare(unrelated, unrelatedRewrite);
  assert.equal(untouched.updates.some(update => update.ref.includes("/checkpoints/")), false);
  assert.equal(requested.some(commit => checkpoints.some(({ value }) => value === commit)), false);

  const moved = await prepare(head, await repository.createCommitFromTree(tree, null, "replacement head"));
  assert.ok(checkpoints.every(({ value }) => moved.commits.has(value)));
});

test("every amend records its origin, so a twice-rewritten commit still leads back to the one first accepted", async context => {
  const fixture = await new GitTestFixtureCache().copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const accepted = await repository.currentHead();
  assert.ok(accepted);
  const amend = async (message: string) => await GitObjectReadSession.run(async () => (
    await new WorkbenchGitHistoryRewriter(repository).amend({ message, metadataOnly: true, paths: [], target: (await repository.currentHead())! })
  ).commit);
  const first = await amend("reworded once");
  const second = await amend("reworded twice");
  const closure = await GitObjectReadSession.run(async () => await new GitArcHistoryRewriter(repository).originClosure(second));
  assert.deepEqual(new Set(closure), new Set([second, first, accepted]));
});

test("history replacement remaps the caller checkpoint but keeps adopted frozen work intact", async context => {
  const fixture = await new GitTestFixtureCache().copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const controller = new WorkbenchGitCheckpointController();
  await controller.createAndStartPlan({ cwd: fixture.root, threadId: "parent", intentName: "parent", paths: ["one.txt"] });
  await controller.createAndStartPlan({ cwd: fixture.root, threadId: "child", intentName: "child", paths: ["two.txt"] });
  await fs.writeFile(path.join(fixture.root, "two.txt"), "saved work\n");
  await controller.stashArc({ cwd: fixture.root, threadId: "child" });
  await controller.adoptArc({
    cwd: fixture.root, threadId: "parent", source: { threadId: "child" }, transferStash: true,
  });
  const owner = await new GitArcRegistry(repository).find({ threadId: "parent" });
  assert.ok(owner?.savedStash);
  const stashRef = "refs/worktree/workbench/threads/parent/arc-stash";
  const frozen = await repository.readRef(stashRef);
  assert.ok(frozen);
  const previous = await repository.currentHead();
  assert.ok(previous);
  await fs.writeFile(path.join(fixture.root, "unrelated.txt"), "new base\n");
  const next = await repository.createCommitFromTree(
    await repository.writeScopedWorktreeTree(["unrelated.txt"], previous), previous, "replacement base",
  );
  const rewrite = await GitObjectReadSession.run(async () => {
    const prepared = await new GitArcHistoryRewriter(repository).prepare(new Map([[previous, next]]));
    await repository.updateRefs(prepared.updates, prepared.deletes);
    return prepared;
  });
  assert.equal(rewrite.updates.some(update => update.ref === stashRef), false);
  assert.equal(await repository.readRef(stashRef), frozen);
  const preserved = (await new GitArcRegistry(repository).find({ threadId: "parent" }))?.savedStash;
  assert.equal(preserved?.checkpointCommit,
    rewrite.commits.get(owner.savedStash.checkpointCommit) ?? owner.savedStash.checkpointCommit);
});

test("a stack tip under rewritten history holds its sealed proposal merged onto the rewrite, and settled proposals never block it", async context => {
  const fixture = await new GitTestFixtureCache().copyFresh(CONTROLLER_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const controller = new WorkbenchGitCheckpointController();
  const owner = { cwd: fixture.root, threadId: "owner" };
  const write = (file: string, content: string) => fs.writeFile(path.join(fixture.root, file), content);
  const base = (await repository.currentHead())!;
  await write("one.txt", "top\nmid\nbottom\n");
  await repository.run(["commit", "-qam", "head"]);
  const head = (await repository.currentHead())!;
  await controller.createAndStartPlan({ ...owner, intentName: "layer", paths: ["one.txt", "two.txt"] });
  await write("two.txt", "mine\n");
  const rescinded = await controller.createProposal({ ...owner, title: "dropped", description: "", paths: ["two.txt"] });
  await controller.rescindProposal({ ...owner, proposalId: rescinded.proposalId });
  await write("one.txt", "TOP\nmid\nbottom\n");
  await controller.createProposal({ ...owner, title: "sealed", description: "", paths: ["one.txt"] });
  const { stackTip } = await controller.stackArc({ ...owner, title: "layer" });

  await write("one.txt", "top\nmid\nBOTTOM\n");
  await write("two.txt", "theirs\n");
  const rewritten = await repository.createCommitFromTree(await repository.writeScopedWorktreeTree(["one.txt", "two.txt"], head), base, "head rewritten");
  const rewrite = await GitObjectReadSession.run(async () => {
    const prepared = await new GitArcHistoryRewriter(repository).prepare(new Map([[head, rewritten]]));
    await repository.updateRefs(prepared.updates, prepared.deletes);
    return prepared;
  });
  const tip = rewrite.commits.get(stackTip!);
  assert.ok(tip);
  assert.equal((await repository.readTreeFiles(tip, ["one.txt"])).get("one.txt")?.bytes.toString("utf8"), "TOP\nmid\nBOTTOM\n");
});
