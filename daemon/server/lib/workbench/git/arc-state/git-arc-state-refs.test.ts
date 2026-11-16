/*
 * No production exports. With the state tree enabled, checkpoint, proposal and outcome refs keep their legacy names at
 * the repository boundary: writes land in the state tree inside the caller's transaction, reads and listings answer
 * from it, and Git itself never holds those refs. A checkpoint's owning ref is found by commit, without listing.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import { checkpointNamespace, outcomeRef, proposalMessage, proposalNamespace, type ProposalMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import WorkbenchTemporaryDirectory from "../../WorkbenchTemporaryDirectory";
import GitObjectReadSession from "../GitObjectReadSession";
import WorkbenchGitRepository from "../WorkbenchGitRepository";
import { setGitArcStateEnabled } from "./git-arc-state-switch";

const execFileAsync = promisify(execFile);
setGitArcStateEnabled(true);

async function repository(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-arc-state-refs-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root, { recursive: true });
  await execFileAsync("git", ["-C", root, "init", "-q"], { windowsHide: true });
  await execFileAsync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-q", "--allow-empty", "-m", "base"], { windowsHide: true });
  const repo = new WorkbenchGitRepository(root);
  return { repo, head: (await repo.headOrNull())! };
}

test("virtual arc refs write into the state tree, read back by name, and never reach Git's ref store", async (context) => {
  const { repo, head } = await repository(context);
  const proposalId = "proposal-one";
  const metadata = { proposalId, status: "proposed", version: 2 } as ProposalMetadata;
  const proposal = await repo.createCommitFromTree(await repo.resolveTree(head), head, proposalMessage(metadata));
  const outcome = await repo.writeBlob(`${JSON.stringify({ sourceCheckpoint: head, status: "continued", version: 1 })}\n`);
  const refs = {
    checkpoint: `${checkpointNamespace("alpha")}/20261115T000000000Z-${head}`,
    outcome: outcomeRef("alpha", head),
    proposal: `${proposalNamespace("alpha")}/${proposalId}`,
  };
  await GitObjectReadSession.run(async () => {
    await repo.updateRefs([
      { newValue: head, oldValue: null, ref: refs.checkpoint },
      { newValue: proposal, oldValue: null, ref: refs.proposal },
      { newValue: outcome, oldValue: null, ref: refs.outcome },
    ]);
  });
  await GitObjectReadSession.run(async () => {
    assert.equal(await repo.readRef(refs.proposal), proposal);
    assert.equal(await repo.readRef(refs.outcome), outcome);
    assert.equal((await repo.readCommitAt(refs.proposal))?.commit, proposal);
    assert.deepEqual((await repo.listRefsWithValues(checkpointNamespace("alpha"))).map(({ value }) => value), [head]);
    assert.deepEqual(await repo.refsPointingAt(proposal, proposalNamespace("alpha")), [refs.proposal]);
  });
  const stored = await repo.run(["for-each-ref", "--format=%(refname)", "refs/worktree/workbench/threads/"]);
  assert.equal(stored.trim(), "");

  await GitObjectReadSession.run(async () => {
    await repo.updateRefs([], [{ oldValue: proposal, ref: refs.proposal }]);
    assert.equal(await repo.readRef(refs.proposal), null);
  });
});

test("a checkpoint's owning ref is one lookup, never a listing of the thread's whole timeline", async (context) => {
  const { repo, head } = await repository(context);
  const checkpoint = `${checkpointNamespace("alpha")}/${head}`;
  await GitObjectReadSession.run(async () => {
    await repo.updateRefs([{ newValue: head, oldValue: null, ref: checkpoint }]);
  });
  const other = await repo.createCommitFromTree(await repo.resolveTree(head), head, "other");
  repo.listRefsWithValues = async () => { throw new Error("listed the checkpoint timeline"); };
  await GitObjectReadSession.run(async () => {
    assert.equal((await repo.readCommitRef(head, checkpointNamespace("alpha")))?.ref, checkpoint);
    assert.equal(await repo.readCommitRef(other, checkpointNamespace("alpha")), null);
    assert.equal(await repo.readCommitRef(head, checkpointNamespace("beta")), null);
  });
});
