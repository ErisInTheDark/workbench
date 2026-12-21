/*
 * No production exports. Tests protect thread Git validation, response compatibility, the user's approval gate on commits and
 * amends, and worktree-wide transition serialization.
 */
import assert from "node:assert/strict";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import test from "node:test";

import WorkbenchGitRepository from "../lib/workbench/git/WorkbenchGitRepository";
import type { WorkbenchThreadGitAmendRequest } from "../lib/workbench/git/WorkbenchThreadGit";
import type { McpToolRequestDecision } from "workbench-shared/workbench/mcp/mcp-tool-request";
import type { GitApprovalSubject, ThreadGitApprovalPorts } from "./thread-git-approval";
import WorkbenchThreadGitFeature, { findCommitThreadId, whileGitSignInMayWait } from "./WorkbenchThreadGitFeature";
import WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import { createThreadStateTestDatabase } from "./workbench-thread-state-test-database";

function threadGitIdentities() {
  const database = createThreadStateTestDatabase();
  for (const nativeId of ["thread-one", "thread-two", "thread-three"]) {
    database.admitThread(testProjectIds.project, `wb:${nativeId}`, "codex", nativeId);
  }
  return database.identities.threads;
}

test("finds one commit owner across permanent history and live proposal evidence", () => {
  const commit = "a".repeat(40);
  const proposal = {
    proposalId: "proposal", status: "committed" as const,
    summary: { committedSha: commit, description: "", mode: "commit" as const, title: "land change", totals: null },
  };
  const arc = {
    checkpointCommit: "b".repeat(40), claimedPaths: [], intentDescription: "", intentName: "lookup",
    phase: "resolved" as const, proposals: [proposal], stashedPaths: [], updatedAt: "2026-10-13T00:00:00.000Z",
  };
  assert.deepEqual(findCommitThreadId([
    { gitArc: arc, threadId: "thread-one" },
    { gitArc: arc, threadId: "thread-two" },
  ], [commit]), { kind: "ambiguous", threadIds: ["thread-one", "thread-two"] });
  assert.deepEqual(findCommitThreadId([
    { gitArc: arc, threadId: "thread-one" },
    { gitArc: arc, threadId: "thread-one" },
  ], [commit]), { kind: "found", threadId: "thread-one" });
  assert.deepEqual(findCommitThreadId(
    [{ gitArc: arc, threadId: "thread-one" }],
    ["c".repeat(40)],
  ), { kind: "missing" });
  assert.deepEqual(findCommitThreadId([{ gitArc: null, threadId: "thread-three" }], ["c".repeat(40)], ["thread-three"]),
    { kind: "found", threadId: "thread-three" });
  assert.deepEqual(findCommitThreadId([{ gitArc: arc, threadId: "thread-one" }], [commit], ["thread-three"]),
    { kind: "ambiguous", threadIds: ["thread-one", "thread-three"] });
  // A rewritten commit still finds the proposal accepted as one of the commits it was made from.
  assert.deepEqual(findCommitThreadId([{ gitArc: arc, threadId: "thread-one" }], ["d".repeat(40), commit]),
    { kind: "found", threadId: "thread-one" });
});

test("a commit's owner lookup names the turn at its author date and how to read it", async () => {
  const times: Array<[string, number]> = [];
  let turn: string | null = "turn-proposing";
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    selectionStore: {
      executeThreadGitSelection: async () => { throw new Error("Unexpected selection"); },
      findThreadGitCommitOwners: async () => ["thread-one"],
      readThreadStateProject: (async () => ({ records: [] })) as never,
    },
    readTurnAt: async (threadId, time) => { times.push([threadId, time]); return turn; },
    resolveProjectFromCwd: async cwd => ({ cwd, project: { id: testProjectIds.project } }),
    transitions: new WorkbenchThreadTransitionCoordinator(),
  });
  const lookup = async () => await (await feature.executeRequest({ action: "thread", commit: "HEAD", cwd: process.cwd() })).text();

  const found = await lookup();
  assert.equal(found.split("\n")[0], "thread-one");
  assert.match(found, /Proposing turn: turn-proposing/u);
  assert.ok(found.includes("wb thread recall --thread thread-one --turn turn-proposing"), found);
  const head = await (await WorkbenchGitRepository.open(process.cwd())).readCommitAt("HEAD");
  assert.deepEqual(times[0], ["thread-one", Number.parseInt(head!.identity.authorDate, 10) * 1000]);

  turn = null;
  assert.equal(await lookup(), "thread-one\n");
});

/** The user's answer to every Git ask, recording what each ask showed and the grants Always wrote. */
function gitApprovals(decision: McpToolRequestDecision = "approve") {
  const asked: GitApprovalSubject[] = [];
  const held = new Set<string>();
  const gitApproval: ThreadGitApprovalPorts = {
    holds: async (_threadId, grant) => held.has(grant.action),
    grant: async (_threadId, grant) => { held.add(grant.action); },
    ask: async (_caller, subject) => { asked.push(subject); return decision; },
  };
  return { asked, held, ports: { gitApproval } };
}

const PREVIEWED_COMMIT = {
  branch: "refs/heads/main", head: "1".repeat(40), tree: "2".repeat(40),
  commit: { sha: null, title: "commit one", description: "", changes: [{ path: "src/one.ts", kind: "update" as const, additions: 1, deletions: 0 }] },
};

const UNUSED_PREVIEWS = {
  previewAmend: async () => { throw new Error("Unexpected amend"); },
  previewCommit: async () => PREVIEWED_COMMIT,
};

test("preserves thread Git selection and commit responses behind the daemon boundary", async () => {
  const commits: unknown[][] = [];
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    createThreadGit: async () => ({
      add: async () => ({ changedPaths: ["src/one.ts"], selectedPaths: ["src/one.ts"] }),
      amend: async () => { throw new Error("Unexpected amend"); },
      commit: async (...args) => {
        commits.push(args);
        return { commit: "a".repeat(40), committedPaths: ["src/one.ts"], selectedPaths: ["src/one.ts"] };
      },
      repoRoot: "C:/Git/Project",
      unstage: async () => ({ changedPaths: ["src/one.ts"], selectedPaths: [] }),
      ...UNUSED_PREVIEWS,
    }),
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project" }),
    transitions: new WorkbenchThreadTransitionCoordinator(),
  });

  const selected = await feature.executeRequest({
    action: "add", cwd: "C:/Git/Project", paths: ["src/one.ts"], threadId: "thread-one",
  });
  assert.equal(selected.status, 200);
  assert.equal(await selected.text(), "Selected 1 file.\nThread selection (1):\n  src/one.ts\n");

  const { asked, ports } = gitApprovals();
  const committed = await feature.executeRequest({
    action: "commit", cwd: "C:/Git/Project", message: "commit one", threadId: "thread-one",
  }, ports);
  assert.deepEqual(asked.map(({ action, summary, commits: shown }) => ({ action, summary, shown })),
    [{ action: "commit", summary: "Commit to main", shown: [PREVIEWED_COMMIT.commit] }]);
  // The commit lands only the HEAD and tree the user saw.
  assert.deepEqual(commits, [["commit one", undefined, { head: PREVIEWED_COMMIT.head, tree: PREVIEWED_COMMIT.tree }]]);
  assert.equal(committed.status, 200);
  assert.match(await committed.text(), new RegExp(`^Committed ${"a".repeat(40)}\\nCommitted files \\(1\\):\\n  src/one\\.ts`, "u"));

  const invalid = await feature.executeRequest({ action: "commit", cwd: "C:/Git/Project" });
  assert.equal(invalid.status, 400);
  assert.match(JSON.stringify(await invalid.json()), /managed Workbench thread id is required/u);
});

test("gated Git actions land nothing the user did not allow", async () => {
  let committed = 0;
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    createThreadGit: async () => ({
      add: async () => ({ changedPaths: [], selectedPaths: [] }),
      amend: async () => { throw new Error("Unexpected amend"); },
      commit: async () => { committed += 1; return { commit: "a".repeat(40), committedPaths: [], selectedPaths: [] }; },
      repoRoot: "C:/Git/Project",
      unstage: async () => ({ changedPaths: [], selectedPaths: [] }),
      ...UNUSED_PREVIEWS,
    }),
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project" }),
    transitions: new WorkbenchThreadTransitionCoordinator(),
  });
  const request = { action: "commit", cwd: "C:/Git/Project", message: "commit one", threadId: "thread-one" };

  const denied = await feature.executeRequest(request, gitApprovals("deny").ports);
  assert.equal(await denied.text(), "The user did not let this thread commit.\n");
  // Raw HTTP callers have nobody to ask, so the action refuses rather than skipping the ask.
  const unasked = await feature.executeRequest(request);
  assert.equal(unasked.status, 400);
  assert.equal(committed, 0);

  const always = gitApprovals("always");
  await feature.executeRequest(request, always.ports);
  await feature.executeRequest(request, always.ports);
  assert.equal(always.asked.length, 1);
  assert.equal(committed, 2);
});

test("amend requests forward identity rewrites and reject contradictory co-author changes", async () => {
  const requests: WorkbenchThreadGitAmendRequest[] = [];
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    createThreadGit: async () => ({
      add: async () => ({ changedPaths: [], selectedPaths: [] }),
      amend: async (request) => {
        requests.push(request);
        return {
          amendedCommit: "b".repeat(40),
          amendedCommits: [{ commit: "b".repeat(40), original: "1".repeat(40) }, { commit: "c".repeat(40), original: "2".repeat(40) }],
          commit: "c".repeat(40), committedPaths: [], rewrittenCommitCount: 2, selectedPaths: [],
        };
      },
      commit: async () => { throw new Error("Unexpected commit"); },
      repoRoot: "C:/Git/Project",
      unstage: async () => ({ changedPaths: [], selectedPaths: [] }),
      previewAmend: async () => ({ branch: "refs/heads/main", newHead: "c".repeat(40), commits: [], replaced: [] }),
      previewCommit: async () => { throw new Error("Unexpected commit"); },
    }),
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project" }),
    transitions: new WorkbenchThreadTransitionCoordinator(),
  });
  const base = { action: "amend", cwd: "C:/Git/Project", threadId: "thread-one" };

  const amended = await feature.executeRequest({ ...base, author: "Ada <ada@example.com>", ranges: ["main..HEAD"] }, gitApprovals().ports);
  assert.equal(amended.status, 200);
  const text = await amended.text();
  assert.match(text, new RegExp(`Amended ${"1".repeat(40)} as ${"b".repeat(40)}\\nAmended ${"2".repeat(40)} as ${"c".repeat(40)}`, "u"));
  assert.doesNotMatch(text, /Committed files/u);
  assert.deepEqual(requests, [{
    author: "Ada <ada@example.com>", authorDate: undefined, coAuthors: undefined, commits: [], committer: undefined,
    committerDate: undefined, includeSelection: false, message: undefined, ranges: ["main..HEAD"],
  }]);

  const contradictory = await feature.executeRequest({ ...base, clearCoAuthors: true, coAuthors: ["Bo <bo@example.com>"] });
  assert.equal(contradictory.status, 400);
  assert.equal(requests.length, 1);
});

test("serializes sibling thread Git operations per worktree while unrelated worktrees proceed", async () => {
  const transitions = new WorkbenchThreadTransitionCoordinator();
  const events: string[] = [];
  let releaseFirst: () => void = () => {};
  let announceFirst: () => void = () => {};
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const firstStarted = new Promise<void>((resolve) => { announceFirst = resolve; });
  const feature = new WorkbenchThreadGitFeature({
    identities: threadGitIdentities(),
    createThreadGit: async ({ targetWorktree, threadId }) => ({
      add: async () => ({ changedPaths: [], selectedPaths: [] }),
      amend: async () => { throw new Error("Unexpected amend"); },
      commit: async () => {
        events.push(`${threadId}:start`);
        if (threadId === "wb:thread-one") {
          announceFirst();
          await firstGate;
        }
        events.push(`${threadId}:end`);
        return { commit: "a".repeat(40), committedPaths: [], selectedPaths: [] };
      },
      repoRoot: targetWorktree ?? "C:/Git/Project",
      unstage: async () => ({ changedPaths: [], selectedPaths: [] }),
      ...UNUSED_PREVIEWS,
    }),
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project" }),
    transitions,
  });
  const request = (threadId: string, targetWorktree?: string) => feature.executeRequest({
    action: "commit", cwd: "C:/Git/Project", message: threadId, ...(targetWorktree ? { targetWorktree } : {}), threadId,
  }, gitApprovals().ports);

  const first = request("thread-one");
  await firstStarted;
  const sibling = request("thread-two");
  const unrelated = request("thread-three", "D:/Git/Other");
  await unrelated;
  assert.deepEqual(events, ["wb:thread-one:start", "wb:thread-three:start", "wb:thread-three:end"]);

  releaseFirst();
  await Promise.all([first, sibling]);
  assert.deepEqual(events, [
    "wb:thread-one:start", "wb:thread-three:start", "wb:thread-three:end", "wb:thread-one:end", "wb:thread-two:start", "wb:thread-two:end",
  ]);
});

test("a Git network call reports a likely sign-in wait only once it runs long, then its end", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const reports: boolean[] = [];
  const report = async (waiting: boolean) => { reports.push(waiting); };
  assert.equal(await whileGitSignInMayWait(report, async () => "fast"), "fast");
  context.mock.timers.tick(60_000);
  assert.deepEqual(reports, []);
  let finish!: (value: string) => void;
  const slow = whileGitSignInMayWait(report, () => new Promise<string>((resolve) => { finish = resolve; }));
  context.mock.timers.tick(29_999);
  assert.deepEqual(reports, []);
  context.mock.timers.tick(1);
  assert.deepEqual(reports, [true]);
  finish("slow");
  assert.equal(await slow, "slow");
  assert.deepEqual(reports, [true, false]);
});

test("a failing sign-in wait report never fails the Git call", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const logged = context.mock.method(console, "error", () => {});
  let finish!: (value: string) => void;
  const call = whileGitSignInMayWait(async () => { throw new Error("state unavailable"); },
    () => new Promise<string>((resolve) => { finish = resolve; }));
  context.mock.timers.tick(30_000);
  finish("pushed");
  assert.equal(await call, "pushed");
  assert.equal(logged.mock.callCount(), 2);
});
