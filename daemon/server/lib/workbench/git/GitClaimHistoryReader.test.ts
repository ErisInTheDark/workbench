/*
 * No production exports. Tests protect actual-claim checkpoint discovery and scope expansion. Keywords: Git, claims, import, test.
 */
import assert from "node:assert/strict";
import test from "node:test";

import {
  CHECKPOINT_METADATA_MARKER,
  checkpointMessage,
} from "workbench-shared/workbench/git/git-arc-storage";
import GitTestFixtureCache from "./GitTestFixtureCache.ts";
import GitClaimHistoryReader from "./GitClaimHistoryReader.ts";
import WorkbenchGitRepository from "./WorkbenchGitRepository.ts";
import { THREAD_GIT_BASE_FIXTURE } from "./WorkbenchGitTestFixtures.ts";

const fixtureCache = new GitTestFixtureCache();

test("claim history imports active scopes, excludes plans, and expands directories", async (context) => {
    const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
    context.after(fixture.dispose);
    const repository = await WorkbenchGitRepository.open(fixture.root);
    const head = await repository.currentHead();
    const tree = await repository.resolveTree(head);
    const active = await repository.createCommitFromTree(tree, head, checkpointMessage({
      amendedFrom: null, kind: "arc", scopePaths: ["nested", "deleted.ts"], version: 3,
    }));
    const plan = await repository.createCommitFromTree(tree, head, checkpointMessage({
      amendedFrom: null, kind: "plan", scopePaths: ["nested"], version: 3,
    }));
    const malformed = await repository.createCommitFromTree(tree, head, `${CHECKPOINT_METADATA_MARKER}\n{broken\n`);
    await repository.updateRef("refs/worktree/workbench/threads/thread/checkpoints/active", active);
    await repository.updateRef("refs/worktree/workbench/threads/thread/checkpoints/plan", plan);
    await repository.updateRef("refs/worktree/workbench/threads/thread/checkpoints/malformed", malformed);
    const reader = new GitClaimHistoryReader();
    const discovered = await reader.discover({
      projectId: "project",
      rootId: "root",
      workspaceRoot: fixture.root,
    });
    assert.equal(discovered.candidates.length, 1);
    assert.equal(discovered.unsupported, 1);
    const paths = await reader.hydrate(discovered.candidates[0]!);
    assert.deepEqual(paths, ["deleted.ts", "nested/one.txt", "nested/two.txt"]);
});

test("claim history skips checkpoints already imported at their current commit", async (context) => {
    const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
    context.after(fixture.dispose);
    const repository = await WorkbenchGitRepository.open(fixture.root);
    const head = await repository.currentHead();
    const tree = await repository.resolveTree(head);
    for (const [name, scopePaths] of [["first", ["nested"]], ["second", ["deleted.ts"]]] as const) {
      const commit = await repository.createCommitFromTree(tree, head, checkpointMessage({
        amendedFrom: null, kind: "arc", scopePaths: [...scopePaths], version: 3,
      }));
      await repository.updateRef(`refs/worktree/workbench/threads/thread/checkpoints/${name}`, commit);
    }
    const reader = new GitClaimHistoryReader();
    const input = { projectId: "project", rootId: "root", workspaceRoot: fixture.root };
    const [imported, pending] = (await reader.discover(input)).candidates;
    assert.ok(imported && pending);
    const rediscovered = await reader.discover({
      ...input,
      imported: new Map([
        [imported.checkpointRef, imported.checkpointCommit],
        // An import of an older commit at a ref does not cover the commit the ref holds now.
        [pending.checkpointRef, "f".repeat(40)],
      ]),
    });
    assert.deepEqual(rediscovered.candidates.map(({ checkpointCommit }) => checkpointCommit), [pending.checkpointCommit]);
    assert.equal(rediscovered.unsupported, 0);
});

test("claim history hydrates its discovered checkpoint after the ref is renamed", async (context) => {
    const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
    context.after(fixture.dispose);
    const repository = await WorkbenchGitRepository.open(fixture.root);
    const head = await repository.currentHead();
    const tree = await repository.resolveTree(head);
    const original = await repository.createCommitFromTree(tree, head, checkpointMessage({
      amendedFrom: null, kind: "arc", scopePaths: ["nested"], version: 3,
    }));
    const oldRef = "refs/worktree/workbench/threads/thread/checkpoints/old";
    await repository.updateRef(oldRef, original);
    const reader = new GitClaimHistoryReader();
    const discovered = await reader.discover({ projectId: "project", rootId: "root", workspaceRoot: fixture.root });
    const candidate = discovered.candidates[0]!;
    const replacement = await repository.createCommitFromTree(tree, head, checkpointMessage({
      amendedFrom: null, kind: "arc", scopePaths: ["deleted.ts"], version: 3,
    }));
    await repository.updateRef("refs/worktree/workbench/threads/thread/checkpoints/new", replacement);
    await repository.deleteRef(oldRef, original);
    assert.deepEqual(await reader.hydrate(candidate), ["nested/one.txt", "nested/two.txt"]);
    await assert.rejects(
      reader.hydrate({ ...candidate, checkpointCommit: "f".repeat(40) }),
      /missing|unavailable|unable/iu,
    );
});
