/*
 * Exports: none. Protect named dirt stashes: saved changes come back, a stash holds content and never claims, unstash
 * claims only free files, and stash operations keep the arc's claims matching its checkpoint.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import type { GitArcRejection } from "workbench-shared/workbench/git/git-arc-rejections";
import WorkbenchGitCheckpointController from "./WorkbenchGitCheckpointController";
import GitTestFixtureCache from "./GitTestFixtureCache";
import { CONTROLLER_BASE_FIXTURE } from "./GitArcControllerTestFixtures";
import GitArcRegistry, { GitArcCollisionError } from "./GitArcRegistry";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

const fixtures = new GitTestFixtureCache();

function rejectsWith(reason: GitArcRejection["reason"]) {
  return (error: unknown) => {
    assert.equal((error as { rejection?: GitArcRejection }).rejection?.reason, reason);
    return true;
  };
}

async function arc(context: test.TestContext) {
  const fixture = await fixtures.copy(CONTROLLER_BASE_FIXTURE);
  context.after(() => fixture.dispose());
  const cwd = fixture.root;
  const owner = { cwd, threadId: "owner" };
  const controller = new WorkbenchGitCheckpointController();
  await controller.createAndStartPlan({ ...owner, intentName: "perf", paths: ["one.txt", "two.txt"] });
  const read = async (file: string) => await fs.readFile(path.join(cwd, file), "utf8");
  const write = async (file: string, content: string) => await fs.writeFile(path.join(cwd, file), content);
  return { controller, cwd, owner, read, write };
}

test("a dirt stash resets its files to the baseline, keeps them claimed, and brings its changes back", async context => {
  const { controller, owner, read, write } = await arc(context);
  await write("one.txt", "experiment a\n");
  await write("two.txt", "kept live\n");
  const saved = await controller.stashDirt({ ...owner, name: "perf-a", paths: ["one.txt"] });
  assert.deepEqual(saved.paths, ["one.txt"]);
  assert.equal(await read("one.txt"), "one\n");
  assert.equal(await read("two.txt"), "kept live\n", "files outside the stash are untouched");
  const status = await controller.readStatus(owner);
  assert.deepEqual(status.dirtStashes, [{ fileCount: 1, name: "perf-a" }]);
  assert.deepEqual(status.dirtyClaims, ["two.txt"]);
  assert.ok(status.cleanClaims.includes("one.txt"), "the stashed file stays claimed");

  await assert.rejects(controller.stashDirt({ ...owner, name: "perf-a", paths: ["two.txt"] }), rejectsWith("dirtStashNameTaken"));
  await assert.rejects(controller.stashDirt({ ...owner, name: "perf-b", paths: ["one.txt"] }), rejectsWith("dirtStashPathsUnchanged"));

  const restored = await controller.unstashDirt({ ...owner, name: "perf-a" });
  assert.deepEqual(restored.conflictedPaths, []);
  assert.equal(await read("one.txt"), "experiment a\n");
  assert.equal((await controller.readStatus(owner)).dirtStashes, undefined);
  await assert.rejects(controller.unstashDirt({ ...owner, name: "perf-a" }), rejectsWith("dirtStashNotFound"));
});

test("a stashed file sealed into a stack layer stays the arc's claim, so compare and propose keep working", async context => {
  const { controller, owner, write } = await arc(context);
  await write("one.txt", "experiment a\n");
  await controller.stashDirt({ ...owner, name: "perf-a", paths: ["one.txt"] });
  await write("one.txt", "sealed\n");
  await controller.createProposal({ ...owner, title: "seal one", description: "" });
  await controller.stackArc({ ...owner, title: "one layer" });
  assert.ok(await controller.compare(owner));
  await write("two.txt", "after the layer\n");
  assert.ok(await controller.createProposal({ ...owner, title: "change two", description: "" }));
});

test("a stash holds no claims: released files go to siblings, and unstash claims them back only once free", async context => {
  const { controller, cwd, owner, read, write } = await arc(context);
  const sibling = { cwd, threadId: "sibling" };
  await write("one.txt", "experiment a\n");
  await write("two.txt", "kept live\n");
  await controller.stashDirt({ ...owner, name: "perf-a", paths: ["one.txt"] });
  await controller.releaseArc({ ...owner, disown: false });
  const released = await controller.readStatus(owner);
  assert.ok(!released.cleanClaims.includes("one.txt") && !released.dirtyClaims.includes("one.txt"), "release let go of the clean claim");

  await controller.createAndStartPlan({ ...sibling, intentName: "grab", paths: ["one.txt"] });
  await assert.rejects(controller.unstashDirt({ ...owner, name: "perf-a" }), GitArcCollisionError);
  assert.equal(await read("one.txt"), "one\n", "a refused unstash leaves files alone");
  await controller.releaseArc({ ...sibling, disown: false });

  await controller.unstashDirt({ ...owner, name: "perf-a" });
  assert.equal(await read("one.txt"), "experiment a\n");
  assert.ok((await controller.readStatus(owner)).dirtyClaims.includes("one.txt"), "unstash claimed the free file");
  assert.ok(await controller.compare(owner));
});

test("changes made after stashing merge with the restored ones, overlapping lines as markers", async context => {
  const { controller, owner, read, write } = await arc(context);
  await write("one.txt", "experiment a\n");
  await write("two.txt", "two\nsaved tail\n");
  await controller.stashDirt({ ...owner, name: "perf-a", paths: ["one.txt", "two.txt"] });
  await write("one.txt", "experiment b\n");
  await write("two.txt", "new head\ntwo\n");
  const restored = await controller.unstashDirt({ ...owner, name: "perf-a" });
  assert.deepEqual(restored.conflictedPaths, ["one.txt"]);
  const one = await read("one.txt");
  assert.ok(one.includes("<<<<<<<") && one.includes("experiment a") && one.includes("experiment b"));
  assert.equal(await read("two.txt"), "new head\ntwo\nsaved tail\n", "independent edits merge cleanly");
});

test("named stashes coexist, and discard drops one without touching files", async context => {
  const { controller, owner, read, write } = await arc(context);
  await write("one.txt", "experiment a\n");
  await controller.stashDirt({ ...owner, name: "perf-a", paths: ["one.txt"] });
  await write("two.txt", "experiment b\n");
  await controller.stashDirt({ ...owner, name: "perf-b", paths: ["two.txt"] });
  assert.deepEqual((await controller.readStatus(owner)).dirtStashes?.map(({ name }) => name), ["perf-a", "perf-b"]);
  await write("one.txt", "rewritten\n");
  const claimed = (await new GitArcRegistry(new WorkbenchGitRepository(owner.cwd)).find(owner))?.claimedPaths;
  const dropped = await controller.unstashDirt({ ...owner, discard: true, name: "perf-a" });
  assert.equal(dropped.operation, "discard");
  assert.equal(await read("one.txt"), "rewritten\n");
  assert.deepEqual((await new GitArcRegistry(new WorkbenchGitRepository(owner.cwd)).find(owner))?.claimedPaths, claimed, "discard never touches claims");
  assert.ok(await controller.compare(owner));
  await controller.unstashDirt({ ...owner, name: "perf-b" });
  assert.equal(await read("two.txt"), "experiment b\n");
});

test("files in unsealed pending proposals cannot be stashed", async context => {
  const { controller, owner, write } = await arc(context);
  await write("one.txt", "proposed\n");
  await controller.createProposal({ ...owner, title: "proposed work", description: "" });
  await assert.rejects(controller.stashDirt({ ...owner, name: "perf-a", paths: ["one.txt"] }), rejectsWith("pathsInPendingProposal"));
});

test("eviction drops dirt stashes of a thread with no claims left, without touching files", async context => {
  const { controller, owner, read, write } = await arc(context);
  await write("one.txt", "experiment a\n");
  await controller.stashDirt({ ...owner, name: "perf-a", paths: ["one.txt"] });
  await controller.releaseArc({ ...owner, disown: false });
  assert.equal(await controller.hasLiveClaimsAtRepoRoot(owner), false, "a stash alone holds no claims");
  const eviction = await controller.prepareDirtStashEviction(owner);
  assert.ok(eviction);
  await eviction.apply();
  assert.equal((await controller.readStatus(owner)).dirtStashes, undefined);
  assert.equal(await read("one.txt"), "one\n", "eviction never touches files");
  assert.equal(await controller.prepareDirtStashEviction(owner), null);
});
