/*
 * No production exports. Wards for the Git arc state tree: claims, holder index and counters stay in step through
 * staged changes and publication; overlap queries see folder claims above and claims beneath a path; proposals keep
 * pending counts; state blobs are read once per process; malformed state fails closed.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";

import type { ProposalMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import operationUsage from "../../../operation-usage";
import WorkbenchTemporaryDirectory from "../../WorkbenchTemporaryDirectory";
import GitObjectReadSession from "../GitObjectReadSession";
import WorkbenchGitRepository from "../WorkbenchGitRepository";
import GitArcStateTransaction, { type GitArcStateEntryInput } from "./GitArcStateTransaction";
import GitArcStateTree from "./GitArcStateTree";
import { GIT_ARC_STATE_REF } from "./git-arc-state-paths";

const execFileAsync = promisify(execFile);

async function repository(context: TestContext) {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-arc-state-");
  context.after(async () => await temporary.dispose());
  const root = path.join(temporary.path, "repo");
  await fs.mkdir(root, { recursive: true });
  await execFileAsync("git", ["-C", root, "init", "-q"], { windowsHide: true });
  await execFileAsync("git", ["-C", root, "-c", "user.name=Test", "-c", "user.email=test@localhost", "commit", "-q", "--allow-empty", "-m", "base"], { windowsHide: true });
  const repo = new WorkbenchGitRepository(root);
  return { repo, head: (await repo.headOrNull())! };
}

function entry(checkpointCommit: string): GitArcStateEntryInput {
  return {
    acceptedVisibility: null, checkpointCommit, intentDescription: "", intentName: "work", lastAcceptedOutcome: null, phase: "active", proposalId: null,
    reloadScopes: [], retainedArc: null, savedStash: null, stackTip: null, updatedAt: new Date(0).toISOString(),
  };
}

async function publish(repo: WorkbenchGitRepository, transaction: GitArcStateTransaction) {
  const update = await transaction.commit("test");
  assert.ok(update);
  await repo.updateRefs([update], []);
  return await GitArcStateTree.read(repo);
}

test("claims, the holder index and counters stay in step through edits, moves and deletion", async (context) => {
  const { repo, head } = await repository(context);
  const first = await GitArcStateTransaction.begin(repo);
  await first.setEntry("alpha", entry(head));
  await first.setEntry("beta", entry(head));
  await first.setClaims("alpha", new Map([["src", "active"], ["docs/readme.md", "guard"]]));
  await first.setClaims("beta", new Map([["src/app/main.ts", "active"]]));
  // Staged reads see staged changes before publication.
  assert.deepEqual(await first.view.holders(["src"]), new Map([["src", ["alpha"]]]));
  const published = await publish(repo, first);

  assert.deepEqual(await published.claims("alpha"), new Map([["docs/readme.md", "guard"], ["src", "active"]]));
  assert.deepEqual((await published.entry("alpha"))?.counts, { active: 1, guard: 1, parked: 0, pendingProposals: 0 });
  assert.deepEqual(
    (await published.overlappingHolders("src/app")).sort((left, right) => left.path.localeCompare(right.path)),
    [{ holders: ["alpha"], path: "src" }, { holders: ["beta"], path: "src/app/main.ts" }],
  );

  const second = await GitArcStateTransaction.begin(repo);
  await second.setClaims("alpha", new Map([["src", null]]));
  await second.setClaims("beta", new Map([["src", "active"], ["docs/readme.md", "active"]]));
  await second.deleteThread("alpha");
  const moved = await publish(repo, second);
  assert.equal(await moved.entry("alpha"), null);
  assert.deepEqual(await moved.holders(["src", "docs/readme.md"]), new Map([["src", ["beta"]], ["docs/readme.md", ["beta"]]]));
  assert.deepEqual((await moved.entry("beta"))?.counts, { active: 3, guard: 0, parked: 0, pendingProposals: 0 });
  assert.deepEqual(await moved.threadIds(), ["beta"]);
});

test("plan scope, lifecycle order, outcomes, thread nodes and entry roots round-trip, and nodes replace whole", async (context) => {
  const { repo, head } = await repository(context);
  const transaction = await GitArcStateTransaction.begin(repo);
  await transaction.setEntry("alpha", { ...entry(head), stackTip: head });
  await transaction.setPlanScope("alpha", new Map([["src", true], ["docs/a.md", true]]));
  await transaction.setPlanScope("alpha", new Map([["docs/a.md", false]]));
  await transaction.setLifecycle("alpha", ["one", "two"]);
  await transaction.setOutcome("alpha", {
    acceptedProposals: [], committedSha: null, proposalId: null, sourceCheckpoint: head, status: "continued",
    successorCheckpoint: null, version: 1,
  });
  await transaction.setThreadNode("alpha", "stash", { data: Buffer.from("saved"), links: { base: head, work: head } });
  await transaction.setThreadNode("alpha", "stash", { links: { base: head } });
  const published = await publish(repo, transaction);
  assert.deepEqual(await published.planScope("alpha"), ["src"]);
  assert.deepEqual(await published.lifecycle("alpha"), ["one", "two"]);
  assert.equal((await published.outcome("alpha", head))?.status, "continued");
  assert.deepEqual(await published.threadNode("alpha", "stash"), { data: null, links: new Map([["base", head]]) });
  assert.equal((await published.node("threads/alpha/roots/stack-tip"))?.id, head);
  assert.equal(await published.node("threads/alpha/roots/saved-stash"), null);
});

test("an operation's staged state publishes with its next ref transaction, and a rejected one drops it", async (context) => {
  const { repo, head } = await repository(context);
  await GitObjectReadSession.run(async () => {
    await (await GitArcStateTransaction.forOperation(repo)).setEntry("alpha", entry(head));
    const applied = await repo.updateRefs([{ newValue: head, oldValue: null, ref: "refs/worktree/workbench/witness" }]);
    assert.deepEqual(applied.map(({ ref }) => ref).sort(), [GIT_ARC_STATE_REF, "refs/worktree/workbench/witness"]);
    assert.equal((await GitArcStateTree.read(repo)).commit, applied.find(({ ref }) => ref === GIT_ARC_STATE_REF)?.newValue);

    await (await GitArcStateTransaction.forOperation(repo)).setEntry("beta", entry(head));
    await assert.rejects(repo.updateRefs([{ newValue: head, oldValue: null, ref: "refs/worktree/workbench/witness" }]));
    const applied2 = await repo.updateRefs([{ newValue: head, oldValue: head, ref: "refs/worktree/workbench/witness" }]);
    assert.deepEqual(applied2.map(({ ref }) => ref), ["refs/worktree/workbench/witness"]);
  });
  assert.deepEqual(await (await GitArcStateTree.read(repo)).threadIds(), ["alpha"]);
});

test("state blobs are read from the store once per process, whichever view of the state asks", async (context) => {
  const { repo, head } = await repository(context);
  const transaction = await GitArcStateTransaction.begin(repo);
  await transaction.setEntry("alpha", entry(head));
  await transaction.setClaims("alpha", new Map([["src/main.ts", "active"]]));
  await transaction.setProposal("alpha", { proposalId: "proposal-one", status: "proposed", version: 2 } as ProposalMetadata, head);
  await publish(repo, transaction);
  const query = async () => {
    const view = await GitArcStateTree.read(repo);
    await Promise.all([
      view.entry("alpha"), view.claimKinds("alpha", ["src/main.ts"]), view.holders(["src/main.ts"]), view.proposal("alpha", "proposal-one"),
    ]);
  };
  await GitObjectReadSession.run(query);
  // Finding the state commit itself always reads the ref; everything below it is immutable and already read.
  const opening = operationUsage.track("open", async () => await GitObjectReadSession.run(async () => await GitArcStateTree.read(repo)));
  await opening.completion;
  const repeat = operationUsage.track("repeat", async () => await GitObjectReadSession.run(query));
  await repeat.completion;
  assert.equal(repeat.usage.objects.count, opening.usage.objects.count, "a fresh view must not re-read state blobs another view already read");
});

test("proposals keep the pending counter as their status changes, and malformed entries fail closed", async (context) => {
  const { repo, head } = await repository(context);
  const transaction = await GitArcStateTransaction.begin(repo);
  await transaction.setEntry("alpha", entry(head));
  const metadata = { proposalId: "proposal-one", status: "proposed", version: 2 } as ProposalMetadata;
  await transaction.setProposal("alpha", metadata, head);
  assert.equal((await transaction.view.entry("alpha"))?.counts.pendingProposals, 1);
  await transaction.setProposal("alpha", { ...metadata, status: "committed" }, head);
  const published = await publish(repo, transaction);
  assert.equal((await published.entry("alpha"))?.counts.pendingProposals, 0);
  assert.deepEqual(await published.proposalIds("alpha"), ["proposal-one"]);
  assert.equal((await published.proposal("alpha", "proposal-one"))?.contentCommit, head);

  const broken = await GitArcStateTransaction.begin(repo);
  await broken.setEntry("beta", { ...entry(head), phase: "unknown" as GitArcStateEntryInput["phase"] });
  await assert.rejects(broken.view.entry("beta"), /invalid/u);
});
