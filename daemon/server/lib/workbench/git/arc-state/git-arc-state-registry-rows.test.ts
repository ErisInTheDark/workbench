/*
 * No production exports. With the state tree enabled, the registry keeps its row API over these rows: claims,
 * collisions, transfers between owners and release publish through the state ref alone, and never touch the legacy
 * registry blob; claim sets checked against checkpoints compare as sets, whatever order the trie lists them in.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import WorkbenchTemporaryDirectory from "../../WorkbenchTemporaryDirectory";
import GitArcRegistry, { GitArcCollisionError, REGISTRY_REF, type GitArcRegistryEntry } from "../GitArcRegistry";
import GitObjectReadSession from "../GitObjectReadSession";
import WorkbenchGitCheckpointController from "../WorkbenchGitCheckpointController";
import WorkbenchGitRepository from "../WorkbenchGitRepository";
import GitArcStateTree from "./GitArcStateTree";
import { setGitArcStateEnabled } from "./git-arc-state-switch";

const execFileAsync = promisify(execFile);
setGitArcStateEnabled(true);

async function repository(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-arc-state-registry-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root, { recursive: true });
  await execFileAsync("git", ["-C", root, "init", "-q"], { windowsHide: true });
  await execFileAsync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-q", "--allow-empty", "-m", "base"], { windowsHide: true });
  const repo = new WorkbenchGitRepository(root);
  return { repo, head: (await repo.headOrNull())! };
}

function row(threadId: string, checkpointCommit: string, claimedPaths: string[]): Omit<GitArcRegistryEntry, "updatedAt"> {
  return { checkpointCommit, claimedPaths, intentDescription: "", intentName: threadId, phase: "active", proposalIds: [], threadId };
}

test("an arc whose claims sort differently by code unit and locale still compares against its checkpoint", async (context) => {
  const { repo } = await repository(context);
  const controller = new WorkbenchGitCheckpointController();
  // Locale order puts a.txt first; code-unit order (how a trie lists them) puts B.txt first.
  await controller.createAndStartPlan({ cwd: repo.root, threadId: "owner", intentName: "order", paths: ["a.txt", "B.txt"] });
  await fs.writeFile(path.join(repo.root, "a.txt"), "changed\n");
  const compared = await controller.compare({ cwd: repo.root, threadId: "owner" });
  assert.ok(compared);
});

test("registry rows claim, collide, transfer and release through the state tree", async (context) => {
  const { repo, head } = await repository(context);
  await GitObjectReadSession.run(async () => {
    const registry = new GitArcRegistry(repo);
    await registry.claim(row("alpha", head, ["src/a.ts", "src/b.ts"]));
    await assert.rejects(registry.claim(row("beta", head, ["src"])), GitArcCollisionError);
    const mutation = await registry.prepareOwners([
      { expectedCheckpointCommit: head, identity: { threadId: "alpha" }, next: row("alpha", head, ["src/a.ts"]) },
      { expectedCheckpointCommit: null, identity: { threadId: "beta" }, next: row("beta", head, ["src/b.ts"]) },
    ]);
    await repo.updateRefs(mutation.updates);
    assert.deepEqual((await registry.find({ threadId: "beta" }))?.claimedPaths, ["src/b.ts"]);
    await registry.release({ threadId: "alpha" });
  });
  const state = await GitArcStateTree.read(repo);
  // Releasing the last claims keeps the loss boundary, as the legacy claim-loss ref did.
  assert.equal(await state.entry("alpha"), null);
  assert.ok((await state.threadNode("alpha", "claim-loss"))?.links.get("tip"));
  assert.ok(await state.entry("beta"));
  assert.deepEqual(await state.holders(["src/a.ts", "src/b.ts"]), new Map([["src/a.ts", []], ["src/b.ts", ["beta"]]]));
  assert.equal(await repo.readRef(REGISTRY_REF), null);
});
