/*
 * No production exports. Tests protect claim scope expansion: folders become the files the checkpoint's tree holds, and a
 * scope naming nothing in the tree stays as claimed.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { checkpointMessage } from "workbench-shared/workbench/git/git-arc-storage";
import GitTestFixtureCache from "./GitTestFixtureCache.ts";
import { expandClaimScopes } from "./git-claim-scopes.ts";
import WorkbenchGitRepository from "./WorkbenchGitRepository.ts";
import { THREAD_GIT_BASE_FIXTURE } from "./WorkbenchGitTestFixtures.ts";

const fixtureCache = new GitTestFixtureCache();

test("claimed folders expand to their files while a missing scope stays claimed", async (context) => {
  const fixture = await fixtureCache.copy(THREAD_GIT_BASE_FIXTURE);
  context.after(fixture.dispose);
  const repository = await WorkbenchGitRepository.open(fixture.root);
  const head = await repository.currentHead();
  const checkpoint = await repository.createCommitFromTree(await repository.resolveTree(head), head, checkpointMessage({
    amendedFrom: null, kind: "arc", scopePaths: ["nested", "deleted.ts"], version: 3,
  }));
  assert.deepEqual(
    await expandClaimScopes({ checkpointCommit: checkpoint, repositoryRoot: fixture.root, scopePaths: ["nested", "deleted.ts"] }),
    ["deleted.ts", "nested/one.txt", "nested/two.txt"],
  );
});
