/* No production exports. Tests protect scoped proposal reads and receipt-history semantics and read costs. */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  CHECKPOINT_METADATA_MARKER,
  checkpointMessage,
  checkpointNamespace,
  outcomeRef,
  proposalMessage,
  proposalNamespace,
  type ProposalMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";
import GitObjectReadSession from "./GitObjectReadSession";
import GitCheckpointStore from "./GitCheckpointStore";
import GitArcProposalController from "./GitArcProposalController";
import { COMMIT_REWRITE_MAP_REF } from "./GitArcHistoryRewriter";
import WorkbenchGitRepository from "./WorkbenchGitRepository";
import type { GitBlobBatch, GitCommitBatch, GitCommitIdentity } from "./WorkbenchGitRepository";
import { setGitArcStateEnabled } from "./arc-state/git-arc-state-switch";

// The stub repositories here answer legacy refs and the legacy alias blob.
setGitArcStateEnabled(false);

function proposalMetadata(
  proposalId: string,
  status: ProposalMetadata["status"],
  committedSha: string | null,
): ProposalMetadata {
  return {
    amendTargetSha: null,
    baseCommit: "b".repeat(40),
    committedSha,
    description: "",
    liveBaseCommit: "b".repeat(40),
    livePaths: ["changed.ts"],
    mode: "commit",
    paths: ["changed.ts"],
    proposalId,
    sourceCheckpoint: "c".repeat(40),
    status,
    supersededByProposalId: null,
    supersededBySha: null,
    title: proposalId,
    unavailableReason: null,
    version: 2,
  };
}

function commitIdentity(message: string, committerDate = "0 +0000"): GitCommitIdentity {
  return {
    authorDate: "0 +0000",
    authorEmail: "agent@example.com",
    authorName: "agent",
    committerDate,
    committerEmail: "agent@example.com",
    committerName: "agent",
    message,
    parents: [],
    signed: false,
    tree: "d".repeat(40),
  };
}

class FakeProposalRepository {
  readonly commitReads: string[][] = [];
  readonly namespaceReads: string[][] = [];
  readonly root = "C:/repo";

  constructor(
    private readonly refs: Array<{ ref: string; value: string }>,
    private readonly commits: ReadonlyMap<string, GitCommitIdentity>,
  ) {}

  async listRefsWithValues(...namespaces: string[]) {
    this.namespaceReads.push(namespaces);
    return this.refs.filter(({ ref }) => namespaces.some((namespace) => (
      ref === namespace || ref.startsWith(`${namespace}/`)
    ))).map((entry) => ({ ...entry, objectType: "commit" }));
  }

  async readCommits(commits: string[]): Promise<GitCommitBatch> {
    this.commitReads.push(commits);
    return {
      commits: new Map(commits.flatMap((commit) => {
        const identity = this.commits.get(commit);
        return identity ? [[commit, identity]] : [];
      })),
      errors: new Map(),
    };
  }

  refMemoPrefix() {
    return `refs:${this.root}:`;
  }
}

test("proposal summary groups read only the requested thread proposal namespace", async () => {
  const target = proposalNamespace("target-thread");
  const proposedCommit = "1".repeat(40);
  const committedCommit = "2".repeat(40);
  const committedSha = "3".repeat(40);
  const repository = new FakeProposalRepository([
    { ref: `${target}/proposal-one`, value: proposedCommit },
    { ref: `${target}/proposal-two`, value: committedCommit },
    { ref: `${proposalNamespace("unrelated-thread")}/unrelated`, value: "4".repeat(40) },
  ], new Map([
    [proposedCommit, commitIdentity(proposalMessage(proposalMetadata("proposal-one", "proposed", null)), "1792200000 +1300")],
    // The committed state commit is written at acceptance, so its committer date is the acceptance time.
    [committedCommit, commitIdentity(proposalMessage({
      ...proposalMetadata("proposal-two", "committed", committedSha), description: "why", mode: "amend", paths: ["two.ts"],
      changes: [{ additions: 3, deletions: 1, kind: "update", path: "two.ts" }],
    }), "1792200000 +1300")],
  ]));
  const store = new GitCheckpointStore(repository as unknown as WorkbenchGitRepository);

  const summaries = await store.readProposalSummaryGroups([{
    proposalIds: ["proposal-one", "proposal-two", "proposal-one"],
    threadId: "target-thread",
  }]);

  assert.deepEqual(repository.namespaceReads, [[target]]);
  assert.deepEqual(repository.commitReads, [[proposedCommit, committedCommit]], "one batched commit read, no diffs");
  assert.deepEqual(summaries, [[
    // Proposals written before totals were recorded summarise without them.
    {
      changes: null, committedAt: null, committedSha: null, description: "", livePaths: ["changed.ts"], mode: "commit",
      paths: ["changed.ts"], proposalId: "proposal-one", status: "proposed", title: "proposal-one",
    },
    {
      changes: [{ additions: 3, deletions: 1, kind: "update", path: "two.ts" }],
      committedAt: new Date(1792200000 * 1000).toISOString(), committedSha, description: "why", livePaths: ["changed.ts"], mode: "amend", paths: ["two.ts"],
      proposalId: "proposal-two", status: "committed", title: "proposal-two",
    },
  ]]);
});

test("proposal summary groups reuse one ref-scoped snapshot until publication invalidates it", async () => {
  const namespace = proposalNamespace("thread");
  const commit = "1".repeat(40);
  const repository = new FakeProposalRepository(
    [{ ref: `${namespace}/proposal`, value: commit }],
    new Map([[commit, commitIdentity(proposalMessage(proposalMetadata("proposal", "proposed", null)))]]),
  );
  const store = new GitCheckpointStore(repository as unknown as WorkbenchGitRepository);
  const request = [{ proposalIds: ["proposal"], threadId: "thread" }];

  await GitObjectReadSession.run(async () => {
    await store.readProposalSummaryGroups(request);
    await store.readProposalSummaryGroups(request);
    assert.deepEqual([repository.namespaceReads.length, repository.commitReads.length], [1, 1]);

    GitObjectReadSession.forget(repository.refMemoPrefix());
    await store.readProposalSummaryGroups(request);
    assert.deepEqual([repository.namespaceReads.length, repository.commitReads.length], [2, 2]);
  });
});

test("proposal summary groups with no proposal ids do not enumerate refs", async () => {
  const repository = new FakeProposalRepository([], new Map());
  const store = new GitCheckpointStore(repository as unknown as WorkbenchGitRepository);

  assert.deepEqual(await store.readProposalSummaryGroups([
    { proposalIds: [], threadId: "one" },
    { proposalIds: [], threadId: "two" },
  ]), [[], []]);
  assert.deepEqual(repository.namespaceReads, []);
  assert.deepEqual(repository.commitReads, []);
});

test("committed proposal history reads every surviving thread proposal in acceptance order", async () => {
  const namespace = proposalNamespace("thread");
  const older = "1".repeat(40);
  const newer = "2".repeat(40);
  const superseded = "3".repeat(40);
  const repository = new FakeProposalRepository([
    { ref: `${namespace}/newer`, value: newer },
    { ref: `${namespace}/superseded`, value: superseded },
    { ref: `${namespace}/older`, value: older },
  ], new Map([
    [older, { ...commitIdentity(proposalMessage(proposalMetadata("older", "committed", "a".repeat(40)))), committerDate: "1 +0000" }],
    [newer, { ...commitIdentity(proposalMessage(proposalMetadata("newer", "committed", "b".repeat(40)))), committerDate: "2 +0000" }],
    [superseded, { ...commitIdentity(proposalMessage(proposalMetadata("superseded", "superseded", "c".repeat(40)))), committerDate: "3 +0000" }],
  ]));
  const store = new GitCheckpointStore(repository as unknown as WorkbenchGitRepository);

  assert.deepEqual(
    (await store.readCommittedProposalHistory("thread")).map(({ proposalId }) => proposalId),
    ["older", "newer"],
  );
});

test("committed histories of many threads come from one ref listing and one commit read, each keeping its own exclusions", async () => {
  const first = proposalNamespace("first");
  const second = proposalNamespace("second");
  const [kept, excluded, other] = ["1", "2", "3"].map(digit => digit.repeat(40)) as [string, string, string];
  const committed = (proposalId: string, sha: string) => commitIdentity(proposalMessage(proposalMetadata(proposalId, "committed", sha)));
  const repository = new FakeProposalRepository([
    { ref: `${first}/kept`, value: kept },
    { ref: `${first}/excluded`, value: excluded },
    { ref: `${second}/other`, value: other },
  ], new Map([
    [kept, committed("kept", "a".repeat(40))],
    [excluded, committed("excluded", "b".repeat(40))],
    [other, committed("other", "c".repeat(40))],
  ]));
  const store = new GitCheckpointStore(repository as unknown as WorkbenchGitRepository);

  const histories = await store.readCommittedProposalHistories([
    { threadId: "first", exclude: new Set(["excluded"]) },
    { threadId: "second" },
  ]);

  assert.deepEqual(histories.map(history => history.map(({ proposalId }) => proposalId)), [["kept"], ["other"]]);
  assert.equal(repository.namespaceReads.length, 1);
  assert.deepEqual(repository.commitReads, [[kept, other]], "excluded proposals are never read");
});

class HistoryRepository extends WorkbenchGitRepository {
  readonly identities = new Map<string, GitCommitIdentity>();
  readonly refs = new Map<string, string>();
  readonly outcomes = new Map<string, string>();
  reads = 0;
  /** Commits and blobs read, however they were batched. */
  objectReads = 0;

  /** `length` checkpoints amending one another from a plan, beside `unrelated` checkpoints of other lineages. */
  constructor(length: number, unrelated = 0) {
    super(pathForHistory);
    for (let index = 1; index <= length; index += 1) {
      const commit = historyCommit(index);
      this.refs.set(`${checkpointNamespace("history")}/${index}`, commit);
      this.identities.set(commit, commitIdentity(checkpointMessage({
          amendedFrom: index > 1 ? historyCommit(index - 1) : null,
          kind: index === 1 ? "plan" : "arc",
          scopePaths: ["selected.txt"],
          version: 3,
      })));
    }
    for (let index = 1; index <= unrelated; index += 1) {
      const commit = historyCommit(1_000_000 + index);
      this.refs.set(`${checkpointNamespace("history")}/unrelated-${index}`, commit);
      this.identities.set(commit, commitIdentity(checkpointMessage({ amendedFrom: null, kind: "plan", scopePaths: [], version: 3 })));
    }
  }

  async readCommitAt(commit: string) {
    this.reads += 1;
    this.objectReads += 1;
    const identity = this.identities.get(commit);
    return identity ? { commit, identity } : null;
  }

  async readCommitRef(commit: string, ...namespaces: string[]) {
    this.reads += 1;
    this.objectReads += 1;
    const ref =[...this.refs].find(([ref, value]) => (
      value === commit && namespaces.some((namespace) => ref.startsWith(`${namespace}/`))
    ))?.[0];
    const identity = this.identities.get(commit);
    return ref && identity ? { commit, identity, ref } : null;
  }

  async refsPointingAt(commit: string, ...namespaces: string[]) {
    this.reads += 1;
    return [...this.refs].filter(([ref, value]) => (
      value === commit && namespaces.some((namespace) => ref.startsWith(`${namespace}/`))
    )).map(([ref]) => ref);
  }

  async readBlobAtRef(ref: string) {
    this.reads += 1;
    this.objectReads += 1;
    const contents = this.outcomes.get(ref);
    return contents === undefined ? null : { blob: "f".repeat(40), contents };
  }

  async currentHead() {
    this.reads += 1;
    return "e".repeat(40);
  }

  async listRefsWithValues(...namespaces: string[]) {
    this.reads += 1;
    return [...this.refs].filter(([ref]) => namespaces.some((namespace) => (
      ref.startsWith(`${namespace}/`)
    ))).map(([ref, value]) => ({ objectType: "commit", ref, value }));
  }

  async readCommits(commits: string[]): Promise<GitCommitBatch> {
    this.reads += 1;
    this.objectReads += commits.length;
    return {
      commits: new Map(commits.flatMap((commit) => {
        const identity = this.identities.get(commit);
        return identity ? [[commit, identity]] : [];
      })),
      errors: new Map(),
    };
  }

  async readBlobs(refs: string[]): Promise<GitBlobBatch> {
    this.reads += 1;
    this.objectReads += refs.length;
    return {
      blobs: new Map(refs.map((ref) => {
        const contents = this.outcomes.get(ref);
        return [ref, contents === undefined ? null : { blob: "f".repeat(40), contents }];
      })),
      errors: new Map(),
    };
  }
}

const pathForHistory = process.cwd();
const historyCommit = (index: number) => index.toString(16).padStart(40, "0");

test("owned checkpoint metadata uses one repository lookup", async () => {
  const repository = new HistoryRepository(1);
  const checkpoint = await new GitCheckpointStore(repository).readCheckpoint("history",historyCommit(1));
  assert.equal(checkpoint.checkpointCommit, historyCommit(1));
  assert.equal(checkpoint.metadata?.kind, "plan");
  assert.ok(repository.reads <= 1, `owned checkpoint needed ${repository.reads} reads`);
});

test("lineage walks read only the checkpoints they visit, however long the thread's timeline", async (context) => {
  // Long-lived coordinators hold thousands of checkpoints of ~100KB each; reading them all made acceptances take minutes.
  let repository = new HistoryRepository(0);
  context.mock.method(WorkbenchGitRepository, "open", async () => repository);
  const objectsRead = async (unrelated: number) => {
    repository = new HistoryRepository(99, unrelated);
    assert.deepEqual(await new GitArcProposalController().readAcceptedOutcomes({
      cwd: pathForHistory, threadId: "history", checkpointCommit: historyCommit(99),
    }), []);
    const store = new GitCheckpointStore(repository);
    const start = await store.readCheckpoint("history", historyCommit(99));
    assert.equal(await store.lineageContains("history", start, historyCommit(1)), true);
    return repository.objectReads;
  };
  assert.equal(await objectsRead(1_000), await objectsRead(0));
});

test("a lineage ends where retention pruned its next checkpoint", async () => {
  const repository = new HistoryRepository(99);
  const store = new GitCheckpointStore(repository);
  const start = await store.readCheckpoint("history", historyCommit(99));
  repository.refs.delete(`${checkpointNamespace("history")}/50`);
  assert.equal(await store.lineageContains("history", start, historyCommit(60)), true);
  assert.equal(await store.lineageContains("history", start, historyCommit(1)), false);
  repository.identities.delete(historyCommit(50));
  assert.equal(await store.lineageContains("history", start, historyCommit(1)), false, "maintenance may also delete its object");
});

test("receipt history preserves nearest ledgers through empty outcomes and ignores unvisited corruption", async (context) => {
  const repository = new HistoryRepository(8);
  context.mock.method(WorkbenchGitRepository, "open", async () => repository);
  const receipt = { commitSha: "a".repeat(40), headSha: "b".repeat(40), proposalId: "accepted" };
  for (const index of [3, 6, 7]) {
    repository.outcomes.set(outcomeRef("history", historyCommit(index)), JSON.stringify({
      acceptedProposals: index === 3 ? [receipt] : [],
      committedSha: null, proposalId: null, sourceCheckpoint: historyCommit(index),
      status: "continued", successorCheckpoint: historyCommit(index + 1), version: 1,
    }));
  }
  repository.outcomes.set(outcomeRef("history", historyCommit(1)), "invalid older outcome");
  const corrupt = historyCommit(90);
  repository.refs.set(`${checkpointNamespace("history")}/unvisited`, corrupt);
  repository.identities.set(corrupt, { ...repository.identities.get(historyCommit(1))!, message: `${CHECKPOINT_METADATA_MARKER}\n{` });
  repository.outcomes.set(outcomeRef("history", corrupt), "invalid unrelated outcome");

  const controller = new GitArcProposalController();
  const input = { cwd: pathForHistory, threadId: "history", checkpointCommit: historyCommit(8) };
  assert.deepEqual(await controller.readAcceptedOutcomes(input), [receipt]);
  const newer = { ...receipt, proposalId: "newer" };
  repository.outcomes.set(outcomeRef("history", historyCommit(7)), JSON.stringify({
    acceptedProposals: [newer], committedSha: null, proposalId: null, sourceCheckpoint: historyCommit(7),
    status: "continued", successorCheckpoint: historyCommit(8), version: 1,
  }));
  assert.deepEqual(await controller.readAcceptedOutcomes(input), [newer]);
  await assert.rejects(controller.readAcceptedOutcomes({ ...input, checkpointCommit: corrupt }), /metadata is invalid/u);
});

test("an outcome holding its whole lineage's acceptances answers there, even empty, without reading the timeline", async (context) => {
  const repository = new HistoryRepository(8);
  context.mock.method(WorkbenchGitRepository, "open", async () => repository);
  const receipt = { commitSha: "a".repeat(40), headSha: "b".repeat(40), proposalId: "accepted" };
  const outcome = (index: number, acceptedProposals: typeof receipt[], acceptedLineage: boolean) => JSON.stringify({
    acceptedProposals, ...acceptedLineage ? { acceptedLineage: true } : {}, committedSha: null, proposalId: null,
    sourceCheckpoint: historyCommit(index), status: "continued", successorCheckpoint: historyCommit(index + 1), version: 1,
  });
  // 7's marked outcome is the lineage's answer, so the walk never reaches the older receipt at 3.
  repository.outcomes.set(outcomeRef("history", historyCommit(3)), outcome(3, [receipt], false));
  repository.outcomes.set(outcomeRef("history", historyCommit(7)), outcome(7, [], true));
  const controller = new GitArcProposalController();
  const input = { cwd: pathForHistory, threadId: "history", checkpointCommit: historyCommit(8) };
  repository.reads = 0;
  assert.deepEqual(await controller.readAcceptedOutcomes(input), []);
  assert.ok(repository.reads <= 4, `a lineage outcome one step back took ${repository.reads} reads`);
});

test("receipt history retains ownership, alias resolution, plan boundaries and failures", async (context) => {
  const repository = new HistoryRepository(4);
  context.mock.method(WorkbenchGitRepository, "open", async () => repository);
  const controller = new GitArcProposalController();
  const input = { cwd: pathForHistory, threadId: "history", checkpointCommit: historyCommit(4) };
  repository.outcomes.set(outcomeRef("history", historyCommit(2)), JSON.stringify({
    committedSha: "a".repeat(40), proposalId: "legacy", sourceCheckpoint: historyCommit(2),
    status: "committed", successorCheckpoint: null, version: 1,
  }));
  const expected = [{ commitSha: "a".repeat(40), headSha: "e".repeat(40), proposalId: "legacy" }];
  assert.deepEqual(await controller.readAcceptedOutcomes(input), expected);

  const alias = historyCommit(99);
  repository.identities.set(alias, repository.identities.get(historyCommit(4))!);
  repository.outcomes.set(COMMIT_REWRITE_MAP_REF, JSON.stringify({ [alias]: historyCommit(4) }));
  assert.deepEqual(await controller.readAcceptedOutcomes({ ...input, checkpointCommit: alias }), expected);

  repository.refs.delete(`${checkpointNamespace("history")}/2`);
  await assert.rejects(controller.readAcceptedOutcomes(input), /not in this thread\/worktree checkpoint timeline/u);
  repository.identities.delete(historyCommit(2));
  await assert.rejects(controller.readAcceptedOutcomes(input), /missing/u);
  repository.identities.set(historyCommit(3), {
    ...repository.identities.get(historyCommit(3))!,
    message: checkpointMessage({ amendedFrom: historyCommit(2), kind: "plan", scopePaths: [], version: 3 }),
  });
  assert.deepEqual(await controller.readAcceptedOutcomes(input), []);
});
