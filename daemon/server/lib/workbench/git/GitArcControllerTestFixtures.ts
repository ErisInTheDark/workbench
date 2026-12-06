/*
 * Exports:
 * - CONTROLLER_BASE_FIXTURE: basic two-file controller repository.
 * - CONTROLLER_PARTIAL_READY_FIXTURE: existing active two-file fixture for other consumers.
 * - CONTROLLER_OPERATIONS_FIXTURE: shared prepared histories for the controller battery.
 * - ControllerFixtureState: branch paths and prepared checkpoint/proposal identities.
 * - STACK_OPERATIONS_FIXTURE/StackFixtureState: prepared stack layer branches and their proposal identities.
 * - STACK_EDITOR_FIXTURE/StackEditorFixtureState: stacks whose layers share files, seal one proposal twice, span folds across conflicting layers, move a folder under a fold, or swap a file for a folder, for revision, restack and history rebuilds.
 */
import fs from "node:fs/promises";
import path from "node:path";

import GitArcRegistry from "./GitArcRegistry";
import GitArcStackController from "./GitArcStackController";
import GitCheckpointStore from "./GitCheckpointStore";
import type { GitTestFixtureSpec } from "./GitTestFixtureCache";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

export const CONTROLLER_BASE_FIXTURE = {
  commits: [{ files: { "one.txt": "one\n", "two.txt": "two\n" }, message: "base" }],
  name: "checkpoint-controller-base",
} satisfies GitTestFixtureSpec;

async function write(root: string, file: string, content: string | Uint8Array) {
  const target = path.join(root, file);
  await fs.mkdir(path.dirname(target), { recursive: true });
  await fs.writeFile(target, content);
}

async function preparePartial(repositoryRoot: string) {
  const repository = await WorkbenchGitRepository.open(repositoryRoot);
  const controller = new WorkbenchGitCheckpointController();
  const plan = await controller.createPlan({
    cwd: repositoryRoot, intentName: "change both files",
    paths: ["one.txt", "two.txt"], threadId: "partial-thread",
  });
  await controller.startArc({
    checkpointCommit: plan.checkpointCommit, cwd: repositoryRoot, threadId: "partial-thread",
  });
  return { planCheckpoint: plan.checkpointCommit, repositoryHead: await repository.currentHead() };
}

export const CONTROLLER_PARTIAL_READY_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "controller-partial-ready",
  prepare: async ({ repositoryRoot }) => await preparePartial(repositoryRoot),
  revision: 2,
} satisfies GitTestFixtureSpec<{ planCheckpoint: string; repositoryHead: string }>;

export const CONTROLLER_OPERATIONS_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "controller-shared-states",
  revision: 9,
  prepare: async ({ bundleRoot, repositoryRoot, runGit }) => {
    const controller = new WorkbenchGitCheckpointController();
    const registry = { root: repositoryRoot, relativeRoot: "repo" };
    const fork = async (name: string, source = repositoryRoot) => {
      const relativeRoot = `r/${name}`;
      const root = path.join(bundleRoot, relativeRoot);
      await fs.cp(source, root, { recursive: true, errorOnExist: true, force: false });
      return { root, relativeRoot };
    };
    const propose = async (cwd: string, paths: string[], title: string) => (
      await controller.createProposal({ cwd, threadId: "partial-thread", paths, title, description: "" })
    );
    const empty = await fork("e");
    const legacy = await fork("l");
    const legacyRepository = new WorkbenchGitRepository(legacy.root);
    const legacyHead = await legacyRepository.currentHead();
    const legacyCommit = await legacyRepository.createCommitFromTree(await legacyRepository.resolveTree(legacyHead), legacyHead, [
      "workbench-git-checkpoint-v1",
      JSON.stringify({ amendedFrom: null, intentName: "legacy plan", kind: "arc", scopePaths: ["two.txt"], version: 2 }),
      "",
    ].join("\n"));
    await legacyRepository.updateRef(`refs/worktree/workbench/threads/legacy-thread/checkpoints/legacy-${legacyCommit.slice(0, 7)}`, legacyCommit);

    const diagnostics = await fork("d");
    await write(diagnostics.root, "nested/base.txt", "base\n");
    await write(diagnostics.root, "nested/data.bin", new Uint8Array([0, 1]));
    await runGit(["add", "nested"], { cwd: diagnostics.root });
    await runGit(["commit", "--quiet", "-m", "prepare nested plan"], { cwd: diagnostics.root });
    const diagnosticRepository = new WorkbenchGitRepository(diagnostics.root);
    const planHead = await diagnosticRepository.currentHead();
    const comparisonPlan = await controller.createPlan({
      cwd: diagnostics.root, threadId: "comparison-thread",
      intentName: "inspect scoped drift", paths: ["one.txt", "two.txt", "nested"],
    });
    await write(diagnostics.root, "unrelated.txt", "unrelated\n".repeat(3_000));
    await runGit(["add", "unrelated.txt"], { cwd: diagnostics.root });
    await runGit(["commit", "--quiet", "-m", "unrelated housekeeping"], { cwd: diagnostics.root });
    await write(diagnostics.root, "one.txt", "committed\npatch-only-secret\n");
    await runGit(["add", "one.txt"], { cwd: diagnostics.root });
    await runGit(["commit", "--quiet", "-m", "change planned one"], { cwd: diagnostics.root });
    const relevantCommit = await diagnosticRepository.currentHead();
    await write(diagnostics.root, "one.txt", "committed\npatch-only-secret\ndirty\n");
    await fs.unlink(path.join(diagnostics.root, "two.txt"));
    await write(diagnostics.root, "nested/base.txt", "changed\n");
    await write(diagnostics.root, "nested/data.bin", new Uint8Array([0, 2]));
    const addedPaths = Array.from({ length: 24 }, (_, index) => `nested/added-${index}.txt`);
    await Promise.all(addedPaths.map((file) => write(diagnostics.root, file, "added\n")));

    const workspace = await fork("w");
    await controller.createAndStartPlan({
      cwd: workspace.root, threadId: "adopt-thread", intentName: "adopt workspace work", paths: ["one.txt"],
    });
    const adoption = await fork("a", workspace.root);
    const remote = await fork("r", workspace.root);
    await controller.addToArc({ cwd: workspace.root, threadId: "adopt-thread", paths: ["nested"] });
    await new GitArcRegistry(new WorkbenchGitRepository(workspace.root)).claim({
      checkpointCommit: await new WorkbenchGitRepository(workspace.root).currentHead(),
      claimedPaths: ["sibling.txt"], intentDescription: "",
      intentName: "Sibling owner", proposalId: null, threadId: "sibling-thread",
    });

    await write(adoption.root, "deleted.txt", "delete me\n");
    await write(adoption.root, "ignored-delete/environment.toml", "ignore and delete me\n");
    await write(adoption.root, "staged.txt", "staged base\n");
    await runGit(["add", "deleted.txt", "ignored-delete/environment.toml", "staged.txt"], { cwd: adoption.root });
    await runGit(["commit", "--quiet", "-m", "add adoption fixtures"], { cwd: adoption.root });
    await fs.rm(path.join(adoption.root, "ignored-delete/environment.toml"));
    await runGit(["add", "-u", "--", "ignored-delete/environment.toml"], { cwd: adoption.root });
    await write(adoption.root, ".gitignore", "ignored/\nignored-delete/\n");
    await runGit(["add", "--", ".gitignore"], { cwd: adoption.root });
    const ignoredPlan = await controller.createPlan({
      cwd: adoption.root, threadId: "ignored-deletion-thread",
      intentName: "ignore and delete tracked file",
      paths: [".gitignore", "ignored-delete/environment.toml"],
      adoptPaths: [".gitignore", "ignored-delete/environment.toml"],
    });
    await controller.startArc({
      cwd: adoption.root, threadId: "ignored-deletion-thread", checkpointCommit: ignoredPlan.checkpointCommit,
    });
    const adoptionRepository = new WorkbenchGitRepository(adoption.root);
    await new GitArcRegistry(adoptionRepository).claim({
      checkpointCommit: await adoptionRepository.currentHead(), claimedPaths: ["collision.txt"],
      intentDescription: "", intentName: "sibling collision",
      proposalId: null, threadId: "sibling-thread",
    });

    const remoteRoot = path.join(bundleRoot, "remote.git");
    await runGit(["init", "--bare", remoteRoot], { cwd: bundleRoot });
    await runGit(["remote", "add", "origin", "../../remote.git"], { cwd: remote.root });
    await runGit(["push", "--quiet", "origin", "HEAD:refs/heads/main"], { cwd: remote.root });

    const claims = await fork("c");
    await preparePartial(claims.root);
    const status = await fork("s", claims.root);
    const partial = await fork("p", claims.root);
    const replacement = await fork("x", claims.root);
    await controller.addToArc({ cwd: status.root, threadId: "partial-thread", paths: ["added.txt"] });
    await write(status.root, "one.txt", "proposed content\n");
    await write(status.root, "added.txt", "proposed addition\n");
    const statusProposal = await propose(status.root, ["added.txt", "one.txt"], "change one");
    await write(partial.root, "one.txt", "committed one\n");
    const firstProposal = await propose(partial.root, ["one.txt"], "commit one");
    const retained = await fork("t", partial.root);
    await write(partial.root, "two.txt", "remaining two\n");
    const secondProposal = await propose(partial.root, ["two.txt"], "commit two");
    await write(retained.root, "two.txt", "retained two\n");
    // Only a committed proposal takes a content amendment with its own separate-commit message.
    await controller.commitProposal({
      cwd: retained.root, threadId: "partial-thread", proposalId: firstProposal.proposalId,
      title: "commit one", description: "", includeNewer: false,
    });
    await write(retained.root, "one.txt", "amended one\n");
    const retainedProposal = await controller.createProposal({
      cwd: retained.root, threadId: "partial-thread",
      amend: true, amendProposalId: firstProposal.proposalId, paths: ["one.txt"],
      title: "amend one", description: "", freshTitle: "commit one separately",
    });

    await controller.addToArc({ cwd: replacement.root, threadId: "partial-thread", paths: ["three.txt"] });
    await write(replacement.root, "one.txt", "replace one\n");
    await write(replacement.root, "two.txt", "rescind two\n");
    await write(replacement.root, "three.txt", "commit three\n");
    const replaceTarget = await propose(replacement.root, ["one.txt"], "replace target");
    const rescindTarget = await propose(replacement.root, ["two.txt"], "rescind target");
    const commitTarget = await propose(replacement.root, ["three.txt"], "commit target");
    const committed = await controller.commitProposal({
      cwd: replacement.root, threadId: "partial-thread",
      proposalId: commitTarget.proposalId, title: "commit target", description: "", includeNewer: false,
    });
    const replacementPlan = await controller.createPlan({
      cwd: replacement.root, threadId: "partial-thread",
      intentName: "replace prior proposals", paths: ["one.txt", "two.txt"],
    });
    await controller.startArc({
      cwd: replacement.root, threadId: "partial-thread", checkpointCommit: replacementPlan.checkpointCommit,
    });

    for (const branch of [empty, legacy, diagnostics, workspace, adoption, remote, claims, status, partial, retained, replacement]) {
      await runGit(["fsck", "--strict"], { cwd: branch.root });
    }
    return {
      registry: { root: registry.relativeRoot },
      empty: { root: empty.relativeRoot },
      legacy: { root: legacy.relativeRoot, legacyCommit },
      diagnostics: { root: diagnostics.relativeRoot, planCheckpoint: comparisonPlan.checkpointCommit, planHead, relevantCommit, addedPaths },
      workspace: { root: workspace.relativeRoot },
      adoption: { root: adoption.relativeRoot },
      remote: { root: remote.relativeRoot },
      claims: { root: claims.relativeRoot },
      status: { root: status.relativeRoot, proposalId: statusProposal.proposalId },
      partial: { root: partial.relativeRoot, firstProposalId: firstProposal.proposalId, secondProposalId: secondProposal.proposalId },
      retained: { root: retained.relativeRoot, proposalId: retainedProposal.proposalId },
      replacement: {
        root: replacement.relativeRoot, replaceTargetProposalId: replaceTarget.proposalId,
        rescindTargetProposalId: rescindTarget.proposalId, commitTargetProposalId: commitTarget.proposalId,
        committedSha: committed.committedSha!,
      },
    };
  },
} satisfies GitTestFixtureSpec<object>;

export type ControllerFixtureState = Awaited<ReturnType<typeof CONTROLLER_OPERATIONS_FIXTURE.prepare>>;

export const STACK_OPERATIONS_FIXTURE = {
  commits: CONTROLLER_BASE_FIXTURE.commits,
  name: "stack-shared-states",
  revision: 9,
  prepare: async ({ bundleRoot, repositoryRoot, runGit }) => {
    const controller = new WorkbenchGitCheckpointController();
    const fork = async (name: string, source = repositoryRoot) => {
      const root = path.join(bundleRoot, `r/${name}`);
      await fs.cp(source, root, { recursive: true, errorOnExist: true, force: false });
      return root;
    };
    const propose = async (cwd: string, threadId: string, file: string, content: string, title: string) => {
      await write(cwd, file, content);
      return (await controller.createProposal({ cwd, threadId, paths: [file], title, description: "" })).proposalId;
    };
    const relative = (root: string) => path.relative(bundleRoot, root);

    // owner: "first" sealed in "layer one"; other: unrelated live claims that could adopt owner.
    const sealed = await fork("sealed");
    await controller.createAndStartPlan({ cwd: sealed, threadId: "owner", intentName: "stacked work", paths: ["one.txt"] });
    await controller.createAndStartPlan({ cwd: sealed, threadId: "other", intentName: "other work", paths: ["two.txt"] });
    const lower = await propose(sealed, "owner", "one.txt", "first\n", "first");
    await controller.stackArc({ cwd: sealed, threadId: "owner", title: "layer one" });

    // stacked: "second" pending on top of the sealed layer.
    const stacked = await fork("stacked", sealed);
    const upper = await propose(stacked, "owner", "one.txt", "second\n", "second");

    // broken: someone else commits the sealed path before the layer lands.
    const broken = await fork("broken", stacked);
    await write(broken, "one.txt", "someone else\n");
    await runGit(["commit", "--quiet", "-am", "outside"], { cwd: broken });

    // amended: an amend of committed work sealed, with "stacked" pending above it.
    const amended = await fork("amended");
    await controller.createAndStartPlan({ cwd: amended, threadId: "owner", intentName: "stacked amend", paths: ["one.txt"] });
    const original = await propose(amended, "owner", "one.txt", "first\n", "first");
    // Still-dirty claims keep the arc active after the original lands.
    await write(amended, "one.txt", "amended\n");
    await controller.commitProposal({ cwd: amended, threadId: "owner", proposalId: original, title: "first", description: "", includeNewer: false });
    const amendment = (await controller.createProposal({
      cwd: amended, threadId: "owner", amend: true, amendProposalId: original, paths: ["one.txt"],
      title: "first amended", description: "", freshTitle: "first follow-up",
    })).proposalId;
    await controller.stackArc({ cwd: amended, threadId: "owner", title: "amend layer" });
    const amendedUpper = await propose(amended, "owner", "one.txt", "stacked\n", "stacked");

    // reworded: a committed proposal's pending reword beside pending content work, not yet stacked.
    const reworded = await fork("reworded");
    await controller.createAndStartPlan({ cwd: reworded, threadId: "owner", intentName: "reworded work", paths: ["one.txt", "two.txt"] });
    const rewordTarget = await propose(reworded, "owner", "one.txt", "first\n", "first");
    await write(reworded, "two.txt", "pending two\n");
    await controller.commitProposal({ cwd: reworded, threadId: "owner", proposalId: rewordTarget, title: "first", description: "", includeNewer: false });
    const reword = (await controller.createProposal({
      cwd: reworded, threadId: "owner", amendProposalId: rewordTarget, title: "first renamed", description: "",
    })).proposalId;
    const rewordedContent = (await controller.createProposal({
      cwd: reworded, threadId: "owner", paths: ["two.txt"], title: "pending two", description: "",
    })).proposalId;

    // transfer: the child received three.txt on parent layer one; the parent then sealed two.txt in layer two.
    const transfer = await fork("transfer");
    await controller.createAndStartPlan({ cwd: transfer, threadId: "parent", intentName: "parent work", paths: ["one.txt", "two.txt", "three.txt"] });
    const transferLower = await propose(transfer, "parent", "one.txt", "parent one\n", "parent one");
    await controller.stackArc({ cwd: transfer, threadId: "parent", title: "layer one" });
    await write(transfer, "three.txt", "child start\n");
    await (await controller.prepareReleaseToChild({
      cwd: transfer, threadId: "child", source: { threadId: "parent" }, selectedPaths: ["three.txt"], transferDirty: true,
    })).apply();
    const transferUpper = await propose(transfer, "parent", "two.txt", "parent two\n", "parent two");
    await controller.stackArc({ cwd: transfer, threadId: "parent", title: "layer two" });

    // sibling: "first" sealed in "layer one"; then an outside commit changes the unsealed, unclaimed two.txt.
    const sibling = await fork("sibling");
    await controller.createAndStartPlan({ cwd: sibling, threadId: "owner", intentName: "stacked work", paths: ["one.txt"] });
    const siblingLower = await propose(sibling, "owner", "one.txt", "first\n", "first");
    await controller.stackArc({ cwd: sibling, threadId: "owner", title: "layer one" });
    await write(sibling, "two.txt", "sibling\n");
    await runGit(["commit", "--quiet", "-m", "sibling", "--", "two.txt"], { cwd: sibling });

    for (const root of [sealed, stacked, broken, amended, reworded, transfer, sibling]) {
      await runGit(["fsck", "--strict"], { cwd: root });
    }
    return {
      sealed: { root: relative(sealed), lower },
      stacked: { root: relative(stacked), lower, upper },
      broken: { root: relative(broken), upper },
      amended: { root: relative(amended), amendment, upper: amendedUpper },
      reworded: { root: relative(reworded), content: rewordedContent, reword },
      transfer: { root: relative(transfer), lower: transferLower, upper: transferUpper },
      sibling: { root: relative(sibling), lower: siblingLower },
    };
  },
} satisfies GitTestFixtureSpec<object>;

export type StackFixtureState = Awaited<ReturnType<typeof STACK_OPERATIONS_FIXTURE.prepare>>;

/** Rewrite the top stack layer to seal `proposalId` again from its own stale tree, as deep stacks did while chain reads were capped. */
async function resealIntoTopLayer(root: string, proposalId: string) {
  const repository = await WorkbenchGitRepository.open(root);
  const store = new GitCheckpointStore(repository);
  const registry = new GitArcRegistry(repository);
  const entry = await registry.find({ threadId: "owner" });
  if (!entry?.stackTip) throw new Error("The fixture owner has no stack.");
  const chain = await new GitArcStackController(repository).readChain(entry.stackTip);
  const summary = chain.flatMap(({ layer }) => layer.proposals ?? []).find(candidate => candidate.proposalId === proposalId);
  const top = await store.readCheckpoint("owner", entry.stackTip);
  const layer = top.metadata?.stackLayer;
  if (!summary || !top.metadata || !layer) throw new Error("The fixture stack is missing its sealed proposal.");
  const proposal = await store.readProposal("owner", proposalId);
  const tree = await repository.writeTreeWithPathsFromSource(entry.stackTip, proposal.proposalCommit, proposal.metadata.paths);
  const prepared = await store.prepareCheckpoint("owner", tree, top.parent, {
    ...top.metadata,
    scopePaths: [...new Set([...proposal.metadata.paths, ...top.metadata.scopePaths])].sort(),
    stackLayer: { ...layer, proposalIds: [proposalId, ...layer.proposalIds], proposals: [summary, ...layer.proposals ?? []] },
  });
  await repository.updateRefs([prepared.update], [{ oldValue: entry.stackTip, ref: top.checkpointRef }]);
  await registry.set({ ...entry, stackTip: prepared.checkpointCommit }, entry.checkpointCommit);
}

export const STACK_EDITOR_FIXTURE = {
  commits: [{
    files: {
      "doc.txt": "intro\n1\n2\n3\n4\n5\n6\n7\noutro\n", "lock.txt": "base\n", "shared.txt": "a\nb\nc\nd\ne\n", "span.txt": "1\n2\n3\n4\n5\n6\n7\n8\n9\n",
    },
    message: "base",
  }],
  name: "stack-editor-states",
  revision: 6,
  prepare: async ({ bundleRoot, repositoryRoot }) => {
    const controller = new WorkbenchGitCheckpointController();
    const fork = async (name: string) => {
      const root = path.join(bundleRoot, `r/${name}`);
      await fs.cp(repositoryRoot, root, { recursive: true, errorOnExist: true, force: false });
      return root;
    };
    const propose = async (cwd: string, paths: string[], title: string) => (
      await controller.createProposal({ cwd, threadId: "owner", paths, title, description: "" })
    ).proposalId;

    // shared: two layers editing different lines of one file.
    const shared = await fork("shared");
    await controller.createAndStartPlan({ cwd: shared, threadId: "owner", intentName: "shared", paths: ["shared.txt"] });
    await write(shared, "shared.txt", "A\nb\nc\nd\ne\n");
    const lower = await propose(shared, ["shared.txt"], "lower");
    await controller.stackArc({ cwd: shared, threadId: "owner", title: "layer one" });
    await write(shared, "shared.txt", "A\nb\nc\nd\nE\n");
    const upper = await propose(shared, ["shared.txt"], "upper");
    await controller.stackArc({ cwd: shared, threadId: "owner", title: "layer two" });

    // mod: a mod layer, a feature layer editing the mod and a doc, then unsealed work removing the mod again.
    const mod = await fork("mod");
    await controller.createAndStartPlan({
      cwd: mod, threadId: "owner", intentName: "mod", paths: ["doc.txt", "feature.txt", "lock.txt", "mod"],
    });
    await write(mod, "mod/a.txt", "a\n");
    await write(mod, "mod/b.txt", "b\n");
    await write(mod, "lock.txt", "base\nmod\n");
    await controller.editArcClaims({ cwd: mod, threadId: "owner", inherit: true, addPaths: ["mod/a.txt", "mod/b.txt"] });
    const modProposal = await propose(mod, ["lock.txt", "mod"], "add mod");
    await controller.stackArc({ cwd: mod, threadId: "owner", title: "mod" });
    await write(mod, "mod/a.txt", "a\nfeature\n");
    await write(mod, "doc.txt", "intro\n1 feature\n2\n3\n4\n5\n6\n7\noutro\n");
    await write(mod, "feature.txt", "feature\n");
    const feature = await propose(mod, ["doc.txt", "feature.txt", "mod/a.txt"], "feature");
    await controller.stackArc({ cwd: mod, threadId: "owner", title: "feature" });
    await fs.rm(path.join(mod, "mod"), { recursive: true });
    await write(mod, "lock.txt", "base\n");
    await write(mod, "doc.txt", "intro\n1 feature\n2\n3\n4\n5\n6\n7 cleanup\noutro\n");
    const removal = await propose(mod, ["doc.txt", "lock.txt", "mod"], "remove mod");

    // ledger: four layers editing one line of shared.txt; all but the last also add their own file.
    const ledger = await fork("ledger");
    await controller.createAndStartPlan({
      cwd: ledger, threadId: "owner", intentName: "ledger", paths: ["shared.txt", "first.txt", "second.txt", "third.txt"],
    });
    const layer = async (name: string, line: string, ownFile: boolean) => {
      await write(ledger, "shared.txt", `${line}\nb\nc\nd\ne\n`);
      if (ownFile) await write(ledger, `${name}.txt`, `${name}\n`);
      const proposalId = await propose(ledger, ownFile ? ["shared.txt", `${name}.txt`] : ["shared.txt"], name);
      await controller.stackArc({ cwd: ledger, threadId: "owner", title: name });
      return proposalId;
    };
    const first = await layer("first", "1", true);
    const second = await layer("second", "2", true);
    const third = await layer("third", "3", true);
    const only = await layer("only", "4", false);

    // duplicate: layer one edits shared.txt, layer two edits it again, layer three adds extra.txt and re-seals layer one's
    // proposal, reverting shared.txt to layer one's content.
    const duplicate = await fork("duplicate");
    await controller.createAndStartPlan({ cwd: duplicate, threadId: "owner", intentName: "duplicate", paths: ["extra.txt", "shared.txt"] });
    await write(duplicate, "shared.txt", "A\nb\nc\nd\ne\n");
    const duplicateLower = await propose(duplicate, ["shared.txt"], "lower");
    await controller.stackArc({ cwd: duplicate, threadId: "owner", title: "layer one" });
    await write(duplicate, "shared.txt", "A\nb\nc\nd\nE\n");
    const duplicateUpper = await propose(duplicate, ["shared.txt"], "upper");
    await controller.stackArc({ cwd: duplicate, threadId: "owner", title: "layer two" });
    await write(duplicate, "extra.txt", "extra\n");
    const extra = await propose(duplicate, ["extra.txt"], "extra");
    await controller.stackArc({ cwd: duplicate, threadId: "owner", title: "layer three" });
    await resealIntoTopLayer(duplicate, duplicateLower);

    // span: layer one holds `target` (span line 1, target.txt) beside `sibling` (doc line 1); `middle` edits span line 2;
    // `source` edits span lines 3 and 6, doc line 7 and adds source.txt; `extra` edits span line 9 and adds extra.txt.
    // Line 3 touches middle's line 2, so moving it below middle conflicts; everything else merges cleanly.
    const spanStack = async (name: string) => {
      const cwd = await fork(name);
      await controller.createAndStartPlan({
        cwd, threadId: "owner", intentName: "span", paths: ["doc.txt", "extra.txt", "middle.txt", "source.txt", "span.txt", "target.txt"],
      });
      const lines = (edits: Record<number, string>) => Array.from({ length: 9 }, (_, index) => edits[index + 1] ?? String(index + 1)).join("\n") + "\n";
      await write(cwd, "span.txt", lines({ 1: "1 t" }));
      await write(cwd, "target.txt", "target\n");
      const target = await propose(cwd, ["span.txt", "target.txt"], "target");
      await write(cwd, "doc.txt", "intro\n1 sib\n2\n3\n4\n5\n6\n7\noutro\n");
      const sibling = await propose(cwd, ["doc.txt"], "sibling");
      await controller.stackArc({ cwd, threadId: "owner", title: "one" });
      await write(cwd, "span.txt", lines({ 1: "1 t", 2: "2 m" }));
      await write(cwd, "middle.txt", "middle\n");
      const middle = await propose(cwd, ["middle.txt", "span.txt"], "middle");
      await controller.stackArc({ cwd, threadId: "owner", title: "two" });
      await write(cwd, "span.txt", lines({ 1: "1 t", 2: "2 m", 3: "3 s", 6: "6 s" }));
      await write(cwd, "doc.txt", "intro\n1 sib\n2\n3\n4\n5\n6\n7 src\noutro\n");
      await write(cwd, "source.txt", "source\n");
      const source = await propose(cwd, ["doc.txt", "source.txt", "span.txt"], "source");
      await controller.stackArc({ cwd, threadId: "owner", title: "three" });
      await write(cwd, "span.txt", lines({ 1: "1 t", 2: "2 m", 3: "3 s", 6: "6 s", 9: "9 x" }));
      await write(cwd, "extra.txt", "extra\n");
      const extra = await propose(cwd, ["extra.txt", "span.txt"], "extra");
      await controller.stackArc({ cwd, threadId: "owner", title: "four" });
      return { extra, middle, root: relative(cwd), sibling, source, target };
    };

    // moved: layer one `target` adds old/a-c.txt, layer two `move` moves them to new/, layer three `source` adds new/d.txt.
    // Below the move, old/ looks like new/ renamed, so rename detection would relocate source's file to old/d.txt.
    const moved = await fork("moved");
    const movedFiles = ["a", "b", "c"];
    await controller.createAndStartPlan({
      cwd: moved, threadId: "owner", intentName: "moved",
      paths: ["target.txt", "new/d.txt", ...movedFiles.flatMap(name => [`old/${name}.txt`, `new/${name}.txt`])],
    });
    const movedContent = (name: string) => Array.from({ length: 8 }, (_, index) => `${name} line ${index}`).join("\n") + "\n";
    for (const name of movedFiles) await write(moved, `old/${name}.txt`, movedContent(name));
    await write(moved, "target.txt", "target\n");
    const movedTarget = await propose(moved, ["target.txt", ...movedFiles.map(name => `old/${name}.txt`)], "target");
    await controller.stackArc({ cwd: moved, threadId: "owner", title: "one" });
    await fs.rm(path.join(moved, "old"), { recursive: true });
    for (const name of movedFiles) await write(moved, `new/${name}.txt`, movedContent(name));
    await propose(moved, movedFiles.flatMap(name => [`old/${name}.txt`, `new/${name}.txt`]), "move");
    await controller.stackArc({ cwd: moved, threadId: "owner", title: "two" });
    await write(moved, "new/d.txt", movedContent("d"));
    const movedSource = await propose(moved, ["new/d.txt"], "source");
    await controller.stackArc({ cwd: moved, threadId: "owner", title: "three" });

    // swap: layer one `file` adds node.txt, layer two `folder` turns node.txt into node.txt/inner.txt.
    const swap = await fork("swap");
    await controller.createAndStartPlan({ cwd: swap, threadId: "owner", intentName: "swap", paths: ["node.txt"] });
    await write(swap, "node.txt", "file\n");
    const swapFile = await propose(swap, ["node.txt"], "file");
    await controller.stackArc({ cwd: swap, threadId: "owner", title: "file" });
    await fs.rm(path.join(swap, "node.txt"));
    await write(swap, "node.txt/inner.txt", "inner\n");
    await controller.editArcClaims({ cwd: swap, threadId: "owner", inherit: true, addPaths: ["node.txt/inner.txt"] });
    const swapFolder = await propose(swap, ["node.txt", "node.txt/inner.txt"], "folder");
    await controller.stackArc({ cwd: swap, threadId: "owner", title: "folder" });

    const relative = (root: string) => path.relative(bundleRoot, root);
    return {
      moved: { root: relative(moved), source: movedSource, target: movedTarget },
      swap: { file: swapFile, folder: swapFolder, root: relative(swap) },
      spanDown: await spanStack("span-down"),
      spanUp: await spanStack("span-up"),
      spanUpPartial: await spanStack("span-up-partial"),
      duplicate: { extra, lower: duplicateLower, root: relative(duplicate), upper: duplicateUpper },
      ledger: { first, only, root: relative(ledger), second, third },
      mod: { feature, mod: modProposal, removal, root: relative(mod) },
      shared: { lower, root: relative(shared), upper },
    };
  },
} satisfies GitTestFixtureSpec<object>;

export type StackEditorFixtureState = Awaited<ReturnType<typeof STACK_EDITOR_FIXTURE.prepare>>;
