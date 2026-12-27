/*
 * Exports:
 * - No production exports; feature tests prove repository-wide Git arc transition serialization, thread timestamp injection, card-read coalescing, HTTP caller disconnect cancellation, typed failures including unmanaged repositories, nested worktree owner resolution, held-path write stamps, thread-less base view reads, the view listing of claim holders and unsettled threads, and machine claim approval.
 */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, realpath } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";

import {
  type GitArcFailureEnvelope,
  GitArcMissingClaimSetError,
  GitArcProposalAlreadyCommittedError,
} from "workbench-shared/workbench/git/git-arc-failures";
import { GitArcAcceptedProposalsError } from "../lib/workbench/git/GitArcProposalController";
import { GitCheckpointIgnoredPathsError } from "../lib/workbench/git/GitArcPlanController";
import { GitArcCollisionError } from "../lib/workbench/git/GitArcRegistry";
import { GitCheckpointMissingObjectError } from "../lib/workbench/git/GitCheckpointStore";
import { decodeArcHeldFrame } from "../../../package/arc-held-wire.mjs";
import WorkbenchGitArcFeature from "./WorkbenchGitArcFeature";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import { WorkspaceGitArcMemberError } from "./WorkbenchWorkspaceGitArcController";
import WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";
import { createWorktreeGitTransitions } from "./worktree-git-transitions";
import { GitArcStartDiagnosticError } from "../lib/workbench/git/git-arc-start-diagnostics";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import WorkbenchThreadIdentityController from "../thread/WorkbenchThreadIdentityController";
import type { WorkbenchThreadIdentityRecord } from "../database/thread-identity/workbench-thread-identity-types";

const execFileAsync = promisify(execFile);

function wbThreadId(harness: string, threadId: string, projectId = "project") {
  return `wb:${projectId}:${harness}:${threadId}`;
}

function gitFixtureIdentities() {
  const records: WorkbenchThreadIdentityRecord[] = ["project", "workspace"].flatMap(projectId =>
    ["codex", "opencode"].flatMap(harness =>
      ["thread", "thread-one", "thread-two", "sibling", "owner-thread", "starting-thread"].map(nativeThreadId => ({
        threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(`wb:${projectId}:${harness}:${nativeThreadId}`),
        projectId: fixtureIdentitySchemas.ProjectIdSchema.parse(projectId),
        projectRoot: "C:/Git/Project",
        bindings: [{
          harness, nativeLocation: "C:/Git/Project",
          nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId),
          pending: true, turnIndex: null,
        }],
      }))));
  return new WorkbenchThreadIdentityController({
    listThreadIdentities: async () => records,
    readNativeLocationRelocations: async () => [],
    settleThreadRelocation: async () => { throw new Error("Git fixtures never relocate."); },
    resolveThreadIdentity: async input => records.find(record =>
      (!input.projectId || record.projectId === input.projectId)
      && (!input.harness || record.bindings[0].harness === input.harness)
      && (record.threadId === input.threadId || record.bindings[0].nativeThreadId === input.threadId)) ?? null,
    resolveNativeThreadIdentity: async input => records.find(record =>
      record.bindings[0].harness === input.harness && record.bindings[0].nativeThreadId === input.nativeThreadId) ?? null,
    resolveTurnIdentity: async () => { throw new Error("Git fixtures do not resolve turns."); },
    observeThreadIdentities: async () => { throw new Error("Git fixtures do not admit threads."); },
    observeTurnIdentities: async () => { throw new Error("Git fixtures do not admit turns."); },
  });
}

/** A single-root catalogue project, as the catalogue resolves it by id. */
function projectById(rootPath = "C:/Git/Project") {
  return async (projectId: fixtureIdentitySchemas.ProjectId) => ({
    id: projectId, kind: "git" as const, root: rootPath, rootPath,
    roots: [{ id: projectId, name: projectId, root: rootPath, rootPath }],
  });
}

function waitFeature(extraOptions: object = {}) {
  return new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => ({
      lifecycle: { agent: { agentStatus: "working", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }, kind: "working", reason: "acceptedIntent", settled: false },
      title: "Waiting thread",
      parentThreadId: null,
    }),
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
    ...extraOptions,
  });
}

function proposalWaitStatus(overrides: Partial<{
  accepted: Array<{ commitSha: string; proposalId: string; title: string }>;
  pending: Array<{ proposalId: string; title: string }>;
  stacked: Array<{ pending: Array<{ proposalId: string; title: string }>; title: string }>;
  unavailable: Array<{ proposalId: string; reason: string; title: string }>;
}> = {}) {
  return {
    accepted: [],
    cleanClaims: [],
    dirtyClaims: [],
    pending: [],
    recovery: [],
    stashedClaims: [],
    unavailableRecovery: [],
    unclaimedDirt: [],
    ...overrides,
  };
}

const passthroughTransitions = {
  run: async <T>(_key: string, operation: () => Promise<T>) => await operation(),
  ownership: async <T>(_threadIds: readonly string[], operation: () => Promise<T>) => await operation(),
};

/** Records which thread ownership leases are held while transfers run. */
function ownershipRecorder() {
  let held: readonly string[] | null = null;
  return {
    held: () => held,
    transitions: {
      ...passthroughTransitions,
      ownership: async <T>(threadIds: readonly string[], operation: () => Promise<T>) => {
        held = threadIds;
        try {
          return await operation();
        } finally {
          held = null;
        }
      },
    },
  };
}

const childIdentity = (threadId: string, name = "mira") => ({ directSubagentIndex: 0, name, parentThreadId: wbThreadId("codex", "thread"), threadId });

test("adoption resolves admitted source ids and preserves explicit stash intent", async () => {
  const captured: Array<{ threadId: string; source: { threadId: string }; transferStash?: boolean }> = [];
  const ownership = ownershipRecorder();
  const heldDuringAdoption: Array<readonly string[] | null> = [];
  const feature = waitFeature({
    publishAgentContext: async () => "admitted",
    resolveSubagentPeer: async () => ({
      identity: childIdentity(wbThreadId("opencode", "sibling")),
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(wbThreadId("opencode", "sibling")),
    }),
    transitions: ownership.transitions,
  });
  const internal = feature as unknown as {
    workspaceController: { adopt: (project: object, input: { threadId: string; source: { threadId: string }; transferStash?: boolean }) => Promise<object> };
  };
  internal.workspaceController.adopt = async (_project, input) => {
    heldDuringAdoption.push(ownership.held());
    captured.push(input);
    return {};
  };
  for (const [source, transferStash] of [
    [{ kind: "thread", threadId: wbThreadId("codex", "sibling") }, false],
    [{ kind: "subagent", name: "mira" }, true],
  ] as const) {
    const response = await feature.executeRequest({
      action: "arcAdoptSource", cwd: "C:/Git/Project", threadId: "thread", source, transferStash,
    });
    assert.equal(response.ok, true, await response.text());
  }
  assert.deepEqual(captured, [
    { cwd: "C:/Git/Project", threadId: wbThreadId("codex", "thread"), source: { threadId: wbThreadId("codex", "sibling") }, transferStash: false },
    { cwd: "C:/Git/Project", threadId: wbThreadId("codex", "thread"), source: { threadId: wbThreadId("opencode", "sibling") }, transferStash: true },
  ]);
  assert.deepEqual(heldDuringAdoption, [
    [wbThreadId("codex", "sibling"), wbThreadId("codex", "thread")],
    [wbThreadId("opencode", "sibling"), wbThreadId("codex", "thread")],
  ]);
});

test("adoptions record the children they involve, by name or by id, and nothing for other threads", async () => {
  const named = childIdentity(wbThreadId("opencode", "thread-one"));
  const recipient = childIdentity(wbThreadId("opencode", "thread-two"), "juno");
  const byId = childIdentity(wbThreadId("codex", "sibling"), "iris");
  let siblingIsChild = false;
  const feature = waitFeature({
    publishAgentContext: async () => "admitted",
    findOwnedSubagentIdentity: async () => siblingIsChild ? byId : null,
    resolveSubagentPeer: async ({ name }: { name: string }) => {
      const identity = name === "juno" ? recipient : named;
      return { identity, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(identity.threadId) };
    },
    transitions: ownershipRecorder().transitions,
  });
  (feature as unknown as { workspaceController: { adopt: () => Promise<object> } }).workspaceController.adopt = async () => ({ adopted: true });
  const identities = async (source: object, extra: object = {}) => {
    const response = await feature.executeRequest({
      action: "arcAdoptSource", cwd: "C:/Git/Project", threadId: "thread", source, transferStash: false, ...extra,
    });
    const body = await response.text();
    assert.equal(response.ok, true, body);
    return (JSON.parse(body) as { subagentIdentities?: unknown }).subagentIdentities ?? null;
  };
  const sibling = { kind: "thread", threadId: wbThreadId("codex", "sibling") };
  assert.equal(await identities(sibling), null);
  siblingIsChild = true;
  assert.deepEqual(await identities(sibling), [byId]);
  assert.deepEqual(await identities({ kind: "subagent", name: "mira" }, {
    paths: ["one.txt"], releaseToSubagent: { kind: "subagent", name: "juno" },
  }), [named, recipient]);
});

test("release to a named child keeps the parent as source and refreshes both owners", async () => {
  const refreshed: string[] = [];
  const notices: string[] = [];
  const childId = wbThreadId("opencode", "sibling");
  const ownership = ownershipRecorder();
  const feature = waitFeature({
    refreshThreadGitArcState: async (_project: string, threadId: string) => { refreshed.push(threadId); },
    publishAgentContext: async (target: { threadId: string }) => { notices.push(target.threadId); return "admitted"; },
    resolveSubagentPeer: async () => ({
      identity: childIdentity(childId),
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(childId),
    }),
    transitions: ownership.transitions,
  });
  let captured: object | null = null;
  let heldDuringTransfer: readonly string[] | null = null;
  const internal = feature as unknown as {
    workspaceController: {
      releaseToChild: (project: object, input: object, beforeTransfer: () => Promise<void>) => Promise<object>;
    };
  };
  internal.workspaceController.releaseToChild = async (_project, input, beforeTransfer) => {
    await beforeTransfer();
    heldDuringTransfer = ownership.held();
    captured = input;
    return { checkpointCommit: "a".repeat(40), intentName: "parent", kind: "arc", phase: "resolved", scopePaths: [], releasedClaims: ["one.txt"] };
  };
  const response = await feature.executeRequest({
    action: "arcTransferClaims", cwd: "C:/Git/Project", threadId: "thread",
    destination: { kind: "subagent", name: "mira" }, paths: ["one.txt"], transferStash: false,
  });
  const body = await response.text();
  assert.equal(response.ok, true, body);
  assert.deepEqual((JSON.parse(body) as { subagentIdentities?: unknown }).subagentIdentities, [childIdentity(childId)]);
  assert.deepEqual(captured, {
    cwd: "C:/Git/Project", threadId: wbThreadId("codex", "thread"),
    destination: { threadId: childId }, paths: ["one.txt"], transferStash: false,
  });
  assert.deepEqual(refreshed, [wbThreadId("codex", "thread"), childId]);
  assert.deepEqual(notices, [childId]);
  assert.deepEqual(heldDuringTransfer, [wbThreadId("codex", "thread"), childId]);
});

test("plan-selected release passes its edits to the workspace owner and tells the child how her plan changed", async () => {
  const notices: string[] = [];
  const childId = wbThreadId("opencode", "sibling");
  const feature = waitFeature({
    publishAgentContext: async (_target: { threadId: string }, text: string) => { notices.push(text); return "admitted"; },
    resolveSubagentPeer: async () => ({
      identity: childIdentity(childId),
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(childId),
    }),
    transitions: ownershipRecorder().transitions,
  });
  let captured: { fromPlan?: object; paths?: string[] } | null = null;
  const internal = feature as unknown as {
    workspaceController: {
      releaseToChild: (project: object, input: { fromPlan?: object; paths?: string[] }, beforeTransfer: () => Promise<void>) => Promise<object>;
    };
  };
  internal.workspaceController.releaseToChild = async (_project, input) => {
    captured = input;
    return { checkpointCommit: "a".repeat(40), intentName: "parent", kind: "arc", phase: "resolved", scopePaths: [], releasedClaims: ["one.txt"] };
  };
  const fromPlan = { addPaths: ["extra.txt"], removePaths: ["keep.txt"] };
  const response = await feature.executeRequest({
    action: "arcTransferClaims", cwd: "C:/Git/Project", threadId: "thread",
    destination: { kind: "subagent", name: "mira" }, paths: [], fromPlan,
  });
  assert.equal(response.ok, true, await response.text());
  assert.deepEqual(captured!.fromPlan, fromPlan);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /extra\.txt/u);
  assert.match(notices[0], /keep\.txt/u);
});

test("a thread with no Git arc identity for the repository gets a typed rejection tools can match", async () => {
  const response = await waitFeature().executeRequest({ action: "arcHeld", cwd: "C:/Git/Project", threadId: "stranger" });
  const { gitArcFailure } = await response.json() as GitArcFailureEnvelope;
  assert.deepEqual([response.ok, gitArcFailure.action, gitArcFailure.code === "rejection" && gitArcFailure.rejection.reason],
    [false, "arcHeld", "unmanagedRepository"]);
});

test("requests naming no thread read only the base or a ref view and the titled, parented listing", async () => {
  const parent = wbThreadId("codex", "parent");
  const unsettled: Array<{ parentThreadId: string | null; threadId: string; title: string }> = [];
  const feature = waitFeature({
    listUnsettledThreads: async () => unsettled,
    getThreadClaimContext: async () => ({
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
      parentThreadId: parent,
      title: "Child thread",
    }),
  });
  const internal = feature as unknown as {
    controller: {
      readHeldPaths: (input: { threadId: string | null; include: string }) => Promise<object>;
      readRefHeldPaths: (input: { ref: string }) => Promise<object>;
      listViews: () => Promise<Array<{ heldPaths: number; intent: string | null; threadId: string }>>;
    };
  };
  const viewers: Array<{ threadId: string | null; include: string }> = [];
  internal.controller.readHeldPaths = async ({ threadId, include }) => {
    viewers.push({ threadId, include });
    return { repoRoot: "C:/Git/Project", baseline: "b".repeat(40), head: null, held: [] };
  };
  const refs: string[] = [];
  internal.controller.readRefHeldPaths = async ({ ref }) => {
    refs.push(ref);
    return { repoRoot: "C:/Git/Project", baseline: "c".repeat(40), head: null, held: [{ paths: ["one.txt"], threadId: null }] };
  };
  const owner = wbThreadId("codex", "owner");
  const planner = wbThreadId("codex", "planner");
  const fresh = wbThreadId("codex", "fresh");
  const settled = wbThreadId("codex", "settled");
  internal.controller.listViews = async () => [
    { heldPaths: 0, intent: "finished", threadId: settled },
    { heldPaths: 0, intent: "later work", threadId: planner },
    { heldPaths: 2, intent: "work", threadId: owner },
  ];
  unsettled.push(
    { parentThreadId: null, threadId: planner, title: "Planner" },
    { parentThreadId: parent, threadId: fresh, title: "Fresh child" },
  );

  const held = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project" });
  assert.equal(held.ok, true, await held.clone().text());
  assert.deepEqual(viewers, [{ threadId: null, include: "live" }]);
  const sealed = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project", include: "sealed" });
  assert.equal(sealed.ok, true, await sealed.clone().text());
  assert.deepEqual(viewers.splice(0), [{ threadId: null, include: "live" }, { threadId: null, include: "sealed" }], "the base view includes every thread's work");

  // A commit never gains claims, so its view names no write stamps to watch.
  const ref = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project", ref: "HEAD~1" });
  assert.deepEqual([refs, viewers.length, await ref.json()], [["HEAD~1"], 0, {
    repositories: [{ repoRoot: "C:/Git/Project", baseline: "c".repeat(40), head: null, held: [{ paths: ["one.txt"], threadId: null }] }],
  }]);

  const views = await feature.executeRequest({ action: "arcViews", cwd: "C:/Git/Project" });
  assert.deepEqual(await views.json(), { views: [
    { heldPaths: 2, intent: "work", parentThreadId: parent, threadId: owner, title: "Child thread" },
    { heldPaths: 0, intent: "later work", parentThreadId: null, threadId: planner, title: "Planner" },
    { heldPaths: 0, intent: null, parentThreadId: parent, threadId: fresh, title: "Fresh child" },
  ] }, "claim holders, then every unsettled thread with or without an arc; settled claimless threads drop out");

  for (const request of [{ action: "arcStatus", cwd: "C:/Git/Project" }, { action: "arcHeld", cwd: "C:/Git/Project", ref: "HEAD~1", include: "sealed" }]) {
    const rejected = await feature.executeRequest(request);
    assert.equal(rejected.ok, false, `${JSON.stringify(request)} names no thread's view, so it reads no thread's work`);
  }
});

test("a caller in a repository subfolder reaches its arc at the repository root", async () => {
  const root = { id: "project", name: "project", root: "C:/Git/Project", rootPath: "C:/Git/Project" };
  const feature = waitFeature({
    resolveProjectFromCwd: async (cwd: string) => ({
      cwd, root, project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), kind: "git", root: root.root, rootPath: root.rootPath, roots: [root] },
    }),
  });
  const internal = feature as unknown as { controller: { readHeldPaths: (input: { cwd: string }) => Promise<object> } };
  const reads: string[] = [];
  internal.controller.readHeldPaths = async input => { reads.push(input.cwd); return { repoRoot: root.root, paths: [] }; };
  const response = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project/fixtures/probe", threadId: "thread" });
  assert.equal(response.ok, true, await response.clone().text());
  assert.deepEqual(reads, [root.root]);
});

test("a caller's arc owner is its thread alone, whatever provider runs it or a stale caller names", async () => {
  const feature = waitFeature();
  const internal = feature as unknown as { controller: { readHeldPaths: (input: { threadId: string }) => Promise<object> } };
  const owners: string[] = [];
  internal.controller.readHeldPaths = async input => { owners.push(input.threadId); return { repoRoot: "C:/Git/Project", paths: [] }; };
  const threadId = wbThreadId("opencode", "thread-one");
  // A project MCP server knows only the thread id; older packages and clients still name a provider, sometimes wrongly.
  for (const caller of [{}, { harness: "codex" }, { harness: "opencode" }]) {
    const response = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project", threadId, ...caller });
    assert.equal(response.ok, true, await response.clone().text());
  }
  assert.deepEqual(owners, [threadId, threadId, threadId]);
});

test("held contents stream as the same JSON a single serialisation would give, every file's bytes included", async () => {
  const feature = waitFeature();
  const internal = feature as unknown as {
    controller: {
      readHeldPaths: () => Promise<object>;
      readHeldContents: () => Promise<Map<string, Buffer | null>>;
    };
  };
  const repository = { repoRoot: "C:/Git/Project", baseline: "b".repeat(40), held: [{ threadId: "other", paths: ["a \"quoted\".txt", "gone.txt", "ü.txt"] }] };
  internal.controller.readHeldPaths = async () => repository;
  internal.controller.readHeldContents = async () => new Map([
    ["a \"quoted\".txt", Buffer.from("one\n")], ["gone.txt", null], ["ü.txt", Buffer.from([0, 255])],
  ]);
  const response = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project", threadId: "thread", contents: true });
  assert.equal(response.ok, true, await response.clone().text());
  assert.deepEqual(await response.json(), { repositories: [{
    ...repository,
    contents: { "a \"quoted\".txt": Buffer.from("one\n").toString("base64"), "gone.txt": null, "ü.txt": Buffer.from([0, 255]).toString("base64") },
  }] });
});

test("held listings and digest frames name the write stamps of the project and every repository they list", async () => {
  const feature = waitFeature({ writeStamps: { stampPath: (worktreePath: string) => `stamp of ${worktreePath}` } });
  const internal = feature as unknown as {
    controller: { readHeldPaths: () => Promise<object>; readHeldContents: () => Promise<Map<string, Buffer | null>> };
  };
  const repository = { repoRoot: "C:/Git/Project/nested", baseline: "b".repeat(40), held: [{ threadId: "other", paths: ["a.txt"] }] };
  internal.controller.readHeldPaths = async () => repository;
  internal.controller.readHeldContents = async () => new Map();
  const expected = ["stamp of C:/Git/Project", "stamp of C:/Git/Project/nested"];
  const listing = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project", threadId: "thread" });
  assert.deepEqual((await listing.json() as { writeStamps?: string[] }).writeStamps, expected);
  const contents = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project", threadId: "thread", contents: true });
  assert.deepEqual((await contents.json() as { writeStamps?: string[] }).writeStamps, expected);
  const frame = await feature.executeRequest({ action: "arcHeld", cwd: "C:/Git/Project", threadId: "thread", diskDigests: {} });
  assert.deepEqual(decodeArcHeldFrame(Buffer.from(await frame.arrayBuffer())).header.writeStamps, expected);
});

test("conflicted unstash passively informs the owner without changing the successful result", async () => {
  const admitted: Array<{ threadId: string; text: string }> = [];
  let admission: "admitted" | "failed" = "admitted";
  const feature = waitFeature({
    publishAgentContext: async (target: { threadId: string }, text: string) => {
      admitted.push({ ...target, text });
      return admission;
    },
  });
  const internal = feature as unknown as {
    controller: { unstashArc: (input: object) => Promise<object> };
  };
  let conflictedPaths: string[] = [];
  internal.controller.unstashArc = async () => ({
    checkpointCommit: "a".repeat(40), checkpointRef: "refs/test",
    conflictedPaths, intentName: "test", kind: "plan", phase: "active",
    repoRoot: "C:/Git/Project", scopePaths: ["selected.txt"], stashedPaths: [],
  });
  const request = { action: "arcUnstash", cwd: "C:/Git/Project", threadId: "thread" };
  assert.equal((await feature.executeRequest(request)).ok, true);
  assert.equal(admitted.length, 0);

  conflictedPaths = ["selected.txt"];
  const response = await feature.executeRequest(request);
  assert.equal(response.ok, true);
  assert.equal((await response.json() as { conflictedPaths: string[] }).conflictedPaths.length, 1);
  assert.equal(admitted.length, 1);
  assert.equal(admitted[0]?.threadId, wbThreadId("codex", "thread"));
  assert.match(admitted[0].text, /conflict/u);
  assert.doesNotMatch(admitted[0].text, /selected\.txt/u);

  admission = "failed";
  assert.equal((await feature.executeRequest(request)).ok, true);
  assert.equal(admitted.length, 2);

  internal.controller.unstashArc = async () => { throw new Error("unstash failed"); };
  assert.equal((await feature.executeRequest(request)).ok, false);
  assert.equal(admitted.length, 2);
});

test("proposal dispatch preserves on-demand inspection and inspected selection", async () => {
  const feature = waitFeature();
  const internal = feature as unknown as {
    controller: {
      getProposal: (input: object) => Promise<object>;
      commitProposal: (input: object) => Promise<object>;
    };
  };
  internal.controller.getProposal = async input => input;
  internal.controller.commitProposal = async input => input;
  const common = {
    cwd: "C:/Git/Project", threadId: "thread",
    proposalId: "proposal-one", includeNewer: false,
  };
  const response = await feature.executeRequest({ ...common, action: "proposalState", includeUnclaimed: true });
  assert.equal((await response.json() as { includeUnclaimed?: boolean }).includeUnclaimed, true);
  const unclaimedSelection = { paths: ["loose.txt"], tree: "a".repeat(40) };
  const committed = await feature.executeRequest({
    ...common, action: "proposalCommit", description: "", title: "commit",
    mode: "commit", unclaimedSelection,
  });
  const result = await committed.json() as { unclaimedSelection?: typeof unclaimedSelection; mode?: string };
  assert.deepEqual(result.unclaimedSelection, unclaimedSelection);
  assert.equal(result.mode, "commit");
});

test("a batched acceptance durably refreshes only at its boundaries and publishes lightweight progress as it passes each proposal", async () => {
  const durable: Array<object | null> = [];
  const progress: Array<{ landingId: string | null; queuedIds: string[] }> = [];
  let feature!: WorkbenchGitArcFeature;
  feature = waitFeature({
    publishGitArcAcceptance: async (
      _project: string,
      _threadId: string,
      acceptance: { landingId: string | null; queuedIds: string[] },
    ) => { progress.push(acceptance); },
    refreshThreadGitArcState: async (_project: string, threadId: string) => {
      const state = await feature.findLifecycleState(fixtureIdentitySchemas.ProjectIdSchema.parse("project"), fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId));
      durable.push(state?.acceptance ?? null);
    },
  });
  const internal = feature as unknown as {
    workspaceController: {
      commitProposals: (project: object, request: { entries: Array<{ proposalId: string }> }, onAdvance: (proposalId: string) => void) => Promise<object>;
      findLifecycleState: () => Promise<object>;
    };
  };
  internal.workspaceController.findLifecycleState = async () => ({
    checkpointCommit: "a".repeat(40), claimedPaths: [], intentDescription: "", intentName: "work",
    members: [], phase: "resolved", proposals: [], threadId: wbThreadId("codex", "thread"), updatedAt: "now",
  });
  internal.workspaceController.commitProposals = async (_project, request, onAdvance) => {
    for (const { proposalId } of request.entries) onAdvance(proposalId);
    return { failed: null, landed: [] };
  };
  const response = await feature.executeRequest({
    action: "proposalCommitMany", cwd: "C:/Git/Project", threadId: "thread",
    entries: ["one", "two"].map(proposalId => ({ proposalId, title: proposalId, description: "", includeNewer: false })),
  });
  assert.equal(response.ok, true, await response.text());
  assert.deepEqual(durable, [
    { landingId: "one", queuedIds: ["two"] },
    null,
  ]);
  assert.deepEqual(progress, [
    { landingId: "two", queuedIds: [] },
    { landingId: null, queuedIds: [] },
  ]);
});

test("a failed lightweight acceptance publication never falsifies landed Git results", async context => {
  const reported = context.mock.method(console, "error", () => undefined);
  const feature = waitFeature({
    publishGitArcAcceptance: async () => { throw new Error("progress exploded"); },
  });
  const internal = feature as unknown as {
    workspaceController: {
      commitProposals: (
        project: object,
        request: { entries: Array<{ proposalId: string }> },
        onAdvance: (proposalId: string) => void,
      ) => Promise<object>;
    };
  };
  internal.workspaceController.commitProposals = async (_project, request, onAdvance) => {
    for (const { proposalId } of request.entries) onAdvance(proposalId);
    return { failed: null, landed: [] };
  };

  const response = await feature.executeRequest({
    action: "proposalCommitMany", cwd: "C:/Git/Project", threadId: "thread",
    entries: [{ proposalId: "one", title: "one", description: "", includeNewer: false }],
  });

  assert.equal(response.ok, true, await response.text());
  assert.equal(reported.mock.callCount(), 1);
  assert.match(String(reported.mock.calls[0]?.arguments[0]), /acceptance publication [\s\S]*progress exploded/u);
});

for (const driftAfterRelease of [false, true]) test(`competing Git arc waits revalidate after release with drift=${driftAfterRelease}`, async () => {
  const transitions = new WorkbenchThreadTransitionCoordinator();
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async (_projectId, threadId) => ({
      lifecycle: { agent: { agentStatus: "working", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }, kind: "working", reason: "acceptedIntent", settled: false },
      title: threadId,
      parentThreadId: null,
    }),
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: createWorktreeGitTransitions(transitions),
  });
  const internal = feature as unknown as {
    controller: {
      findPlanClaimCollisions: (input: { checkpointCommit?: string; threadId: string }) => Promise<object>;
      releaseArc: (input: { threadId: string }) => Promise<object>;
      startArc: (input: { checkpointCommit?: string; threadId: string }) => Promise<object>;
    };
  };
  let owner: string | null = null;
  const comparison = Array.from({ length: 30 }, (_, index) => ({
    additions: index + 1, deletions: index, binary: false,
    kind: "update" as const,
    path: `src/${"long-path/".repeat(30)}file-${index}.ts`,
  }));
  let reportSecondBlocked!: () => void;
  const secondBlocked = new Promise<void>((resolve) => { reportSecondBlocked = resolve; });
  internal.controller.findPlanClaimCollisions = async ({ checkpointCommit, threadId }) => {
    if (owner && owner !== threadId && threadId === wbThreadId("codex", "thread-two")) reportSecondBlocked();
    return {
      checkpointCommit: checkpointCommit ?? "a".repeat(40),
      collisions: owner && owner !== threadId ? [{
        entry: {
          checkpointCommit: "f".repeat(40), claimedPaths: ["src/a.ts"], intentDescription: "",
          intentName: "Competing wait", threadId: owner, updatedAt: "2026-08-27T00:00:00.000Z",
        },
        overlaps: [{ claimedPath: "src/a.ts", requestedPath: "src/a.ts" }],
      }] : [],
      repoRoot: "C:/Git/Project",
      scopePaths: ["src/a.ts"],
    };
  };
  internal.controller.startArc = async ({ checkpointCommit, threadId }) => {
    if (driftAfterRelease && threadId === wbThreadId("codex", "thread-two")) {
      throw new GitArcStartDiagnosticError("Plan changed after publication.", {
        comparison,
        collisions: [], commitChanges: [], dirtyUnclaimedPaths: ["src/a.ts"], headMovement: "same",
        planCheckpointCommit: checkpointCommit!, snapshotDrift: ["src/a.ts"],
      });
    }
    owner = threadId;
    return {
      acquiredClaims: ["src/a.ts"],
      changes: [],
      checkpointCommit: checkpointCommit ?? "a".repeat(40),
      intentName: threadId,
      releasedClaims: [],
      repoRoot: "C:/Git/Project",
      scopePaths: ["src/a.ts"],
    };
  };
  internal.controller.releaseArc = async ({ threadId }) => {
    if (owner === threadId) owner = null;
    return {
      checkpointCommit: "a".repeat(40), intentName: threadId, kind: "arc",
      releasedClaims: ["src/a.ts"], repoRoot: "C:/Git/Project", scopePaths: [],
    };
  };
  const request = (threadId: string, checkpointCommit: string) => ({
    action: "arcWait" as const, checkpointCommit, cwd: "C:/Git/Project",
    threadId,
  });
  const first = feature.executeRequest(request("thread-one", "a".repeat(40)));
  const second = feature.executeRequest(request("thread-two", "b".repeat(40)));
  assert.equal((await first).status, 200);
  await secondBlocked;
  let secondFinished = false;
  void second.then(() => { secondFinished = true; });
  await Promise.resolve();
  assert.equal(secondFinished, false);
  assert.equal(owner, wbThreadId("codex", "thread-one"));

  assert.equal((await feature.executeRequest({
    action: "arcRelease", cwd: "C:/Git/Project", disown: false, threadId: "thread-one",
  })).status, 200);
  const secondResponse = await second;
  if (driftAfterRelease) {
    assert.equal(secondResponse.status, 400);
    const result = await secondResponse.json() as GitArcFailureEnvelope;
    assert.equal(result.gitArcFailure.code, "planDrift");
    if (result.gitArcFailure.code !== "planDrift") throw new Error("Expected drift after release.");
    assert.equal(result.gitArcFailure.planRef, "b".repeat(40));
    assert.deepEqual(result.gitArcFailure.snapshotPaths, ["src/a.ts"]);
    assert.deepEqual(result.gitArcFailure.comparison, comparison);
    assert.equal(owner, null);
  } else {
    assert.equal(secondResponse.status, 200);
    assert.equal((await secondResponse.json() as { checkpointCommit: string }).checkpointCommit, "b".repeat(40));
    assert.equal(owner, wbThreadId("codex", "thread-two"));
  }
});

/** A feature whose arc wait keeps seeing a sibling collision until cancelled; `read` settles once it first looks. */
function blockedWaitFeature() {
  const feature = waitFeature();
  let reportRead!: () => void;
  const read = new Promise<void>((resolve) => { reportRead = resolve; });
  (feature as unknown as { controller: { findPlanClaimCollisions: () => Promise<object> } }).controller.findPlanClaimCollisions = async () => {
    reportRead();
    return {
      checkpointCommit: "a".repeat(40),
      collisions: [{ entry: {
        checkpointCommit: "b".repeat(40), claimedPaths: ["src/a.ts"], intentDescription: "",
        intentName: "Sibling", threadId: "sibling", updatedAt: "2026-08-27T00:00:00.000Z",
      }, overlaps: [{ claimedPath: "src/a.ts", requestedPath: "src/a.ts" }] }],
      repoRoot: "C:/Git/Project",
      scopePaths: ["src/a.ts"],
    };
  };
  return { feature, read };
}

const BLOCKED_WAIT_REQUEST = {
  action: "arcWait", checkpointCommit: "a".repeat(40), cwd: "C:/Git/Project",
  threadId: "thread-one",
};

test("Git arc wait stops on caller cancellation and feature disposal", async () => {
  const cancelled = blockedWaitFeature();
  const caller = new AbortController();
  const cancelledResponse = cancelled.feature.executeRequest(BLOCKED_WAIT_REQUEST, caller.signal);
  await cancelled.read;
  caller.abort(new Error("steered"));
  assert.equal((await cancelledResponse).status, 400);

  const disposed = blockedWaitFeature();
  const disposedResponse = disposed.feature.executeRequest(BLOCKED_WAIT_REQUEST);
  await disposed.read;
  disposed.feature.dispose();
  assert.equal((await disposedResponse).status, 400);
});

test("an HTTP Git arc caller that disconnects cancels its operation", async () => {
  const { feature, read } = blockedWaitFeature();
  let received: AbortSignal | undefined;
  const execute = feature.executeRequest.bind(feature);
  feature.executeRequest = async (input, signal, invocation) => {
    received = signal;
    return await execute(input, signal, invocation);
  };
  const handled = Promise.withResolvers<void>();
  const server = createServer((request, response) => { void feature.handleHttpRequest(request, response).then(handled.resolve); });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const client = httpRequest({
      host: "127.0.0.1", port: (server.address() as AddressInfo).port, method: "POST", path: "/daemon/git-arc",
      headers: { "Content-Type": "application/json" },
    });
    client.on("error", () => undefined);
    client.end(JSON.stringify(BLOCKED_WAIT_REQUEST));
    await read;
    assert.ok(received, "HTTP ingress hands its operation a cancellation signal");
    client.destroy();
    if (!received.aborted) await once(received, "abort");
    await handled.promise;
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("a blocked plan wait exposes current owners and clears its dependency on cancellation", async () => {
  const feature = waitFeature();
  const visible = Promise.withResolvers<void>();
  const unsubscribe = feature.waits.subscribe(() => visible.resolve());
  const owner = wbThreadId("codex", "sibling");
  const threadId = wbThreadId("codex", "thread-one");
  (feature as unknown as { controller: { findPlanClaimCollisions: () => Promise<object> } }).controller.findPlanClaimCollisions = async () => {
    return {
      checkpointCommit: "a".repeat(40), repoRoot: "C:/Git/Project", scopePaths: ["src/a.ts"],
      collisions: [{
        entry: {
          checkpointCommit: "b".repeat(40), claimedPaths: ["src/a.ts"],
          intentDescription: "", intentName: "Sibling", threadId: owner, updatedAt: "2026-08-27T00:00:00.000Z",
        },
        overlaps: [{ claimedPath: "src/a.ts", requestedPath: "src/a.ts" }],
      }],
    };
  };
  const abort = new AbortController();
  const pending = feature.executeRequest({
    action: "arcWait", checkpointCommit: "a".repeat(40), cwd: "C:/Git/Project", threadId: "thread-one",
  }, abort.signal);
  try {
    await visible.promise;
    assert.deepEqual(feature.waits.read(fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId)), {
      owners: [{ threadId: owner, paths: ["src/a.ts"] }],
    });
  } finally {
    abort.abort();
    await pending;
    unsubscribe();
    assert.equal(feature.waits.read(fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId)), null);
    feature.dispose();
  }
});

test("Git arc wait accepts one already committed proposal", async () => {
  const feature = waitFeature();
  const proposal = {
    commitSha: "c".repeat(40),
    proposalId: "proposal-one",
    title: "land the wait",
  };
  (feature as unknown as {
    controller: { readStatus: () => Promise<object> };
  }).controller.readStatus = async () => proposalWaitStatus({ accepted: [proposal] });

  const response = await feature.executeRequest({
    action: "arcWait",
    cwd: "C:/Git/Project",
    proposalId: proposal.proposalId,
    threadId: "thread-one",
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: [proposal] });
});

test("Git arc wait for every proposal returns when none are pending", async () => {
  const feature = waitFeature();
  (feature as unknown as {
    controller: { readStatus: () => Promise<object> };
  }).controller.readStatus = async () => proposalWaitStatus();

  const response = await feature.executeRequest({
    action: "arcWait",
    cwd: "C:/Git/Project",
    proposalId: "*",
    threadId: "thread-one",
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { accepted: [] });
});

test("Git arc wait for every proposal freezes unsealed and stacked targets", async () => {
  const feature = waitFeature();
  const first = { proposalId: "proposal-one", title: "first" };
  const second = { proposalId: "proposal-two", title: "second" };
  let status = proposalWaitStatus({
    pending: [first],
    stacked: [{ pending: [second], title: "layer" }],
  });
  let reportFirstRead!: () => void;
  const firstRead = new Promise<void>((resolve) => { reportFirstRead = resolve; });
  const internal = feature as unknown as {
    controller: { readStatus: () => Promise<object> };
    mutations: { notify(): void };
  };
  internal.controller.readStatus = async () => {
    reportFirstRead();
    return status;
  };

  const waiting = feature.executeRequest({
    action: "arcWait",
    cwd: "C:/Git/Project",
    proposalId: "*",
    threadId: "thread-one",
  });
  await firstRead;
  let finished = false;
  void waiting.then(() => { finished = true; });
  await Promise.resolve();
  assert.equal(finished, false);

  status = proposalWaitStatus({
    accepted: [
      { ...first, commitSha: "a".repeat(40) },
      { ...second, commitSha: "b".repeat(40) },
    ],
    pending: [{ proposalId: "proposal-later", title: "later" }],
  });
  internal.mutations.notify();

  const response = await waiting;
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    accepted: [
      { ...first, commitSha: "a".repeat(40) },
      { ...second, commitSha: "b".repeat(40) },
    ],
  });
});

test("Git arc proposal wait fails when a target becomes unavailable", async () => {
  const feature = waitFeature();
  const proposal = { proposalId: "proposal-one", title: "first" };
  let status = proposalWaitStatus({ pending: [proposal] });
  let reportFirstRead!: () => void;
  const firstRead = new Promise<void>((resolve) => { reportFirstRead = resolve; });
  const internal = feature as unknown as {
    controller: { readStatus: () => Promise<object> };
    mutations: { notify(): void };
  };
  internal.controller.readStatus = async () => {
    reportFirstRead();
    return status;
  };

  const waiting = feature.executeRequest({
    action: "arcWait",
    cwd: "C:/Git/Project",
    proposalId: proposal.proposalId,
    threadId: "thread-one",
  });
  await firstRead;
  status = proposalWaitStatus({
    unavailable: [{ ...proposal, reason: "Proposal paths changed." }],
  });
  internal.mutations.notify();

  const response = await waiting;
  const { gitArcFailure } = await response.json() as GitArcFailureEnvelope;
  assert.deepEqual([
    response.status,
    gitArcFailure.action,
    gitArcFailure.code === "rejection" && gitArcFailure.rejection.reason,
  ], [400, "arcWait", "proposalUnavailable"]);
});

test("sibling thread card reads share the Git read lease instead of taking the writer lane", async () => {
  const keys: string[] = [];
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: {
      ownership: passthroughTransitions.ownership,
      read: async (key, operation) => {
        keys.push(`read:${key}`);
        return await operation();
      },
      run: async (key) => { throw new Error(`unexpected writer transition: ${key}`); },
    },
  });
  Object.defineProperty(feature, "dispatch", {
    value: async () => Response.json({ changes: [] }),
  });
  const request = {
    action: "compare",
    checkpointCommit: "a".repeat(40),
    cwd: "ignored after validation",
  } as const;

  await feature.executeRequest({ ...request, threadId: "thread-one" });
  await feature.executeRequest({ ...request, threadId: "thread-two" });

  assert.deepEqual(keys, ["read:C:/Git/Project", "read:C:/Git/Project"]);
});

test("exact concurrent proposal and claim card reads share one transition operation", async () => {
  for (const action of ["proposalState", "compare"] as const) {
    let dispatchCount = 0;
    let releaseDispatch: () => void = () => undefined;
    let reportDispatchStarted: () => void = () => undefined;
    const dispatchStarted = new Promise<void>((resolve) => { reportDispatchStarted = resolve; });
    const dispatchGate = new Promise<void>((resolve) => { releaseDispatch = resolve; });
    let transitionCount = 0;
    const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
      getThreadCreatedAt: async () => 1,
      listUnsettledThreads: async () => [],
      getThreadClaimContext: async () => null,
      refreshThreadGitArcState: async () => undefined,
      resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
      resolveProjectById: projectById(),
      transitions: {
        ownership: passthroughTransitions.ownership,
        read: async (_key, operation) => {
          transitionCount += 1;
          return await operation();
        },
        run: async () => { throw new Error("card reads must not take the writer lease"); },
      },
    });
    Object.defineProperty(feature, "dispatch", {
      value: async () => {
        dispatchCount += 1;
        reportDispatchStarted();
        await dispatchGate;
        return Response.json({ action, shared: true });
      },
    });
    const common = { action, cwd: "C:/Git/Project", threadId: "thread-one" };
    const request = action === "proposalState"
      ? { ...common, includeNewer: false, proposalId: "proposal-one" }
      : common;

    const first = feature.executeRequest(request);
    const duplicate = feature.executeRequest(request);
    await dispatchStarted;
    assert.equal(dispatchCount, 1);
    assert.equal(transitionCount, 1);
    releaseDispatch();
    const [firstResponse, duplicateResponse] = await Promise.all([first, duplicate]);

    assert.deepEqual(await firstResponse.json(), { action, shared: true });
    assert.deepEqual(await duplicateResponse.json(), { action, shared: true });
  }
});

test("different proposal cards read in one turn share one read lease, and a mutation closes the batch", async () => {
  const leases: string[] = [];
  const coordinator = new WorkbenchThreadTransitionCoordinator();
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: {
      ownership: passthroughTransitions.ownership,
      read: async (key, operation) => { leases.push("read"); return await coordinator.read(key, operation); },
      run: async (key, operation) => { leases.push("write"); return await coordinator.run(key, operation); },
    },
  });
  const dispatched: string[] = [];
  Object.defineProperty(feature, "dispatch", {
    value: async (request: { action: string; proposalId: string }) => {
      dispatched.push(`${request.action}:${request.proposalId}`);
      return Response.json({ proposalId: request.proposalId });
    },
  });
  const read = (proposalId: string) => feature.executeRequest({
    action: "proposalState", cwd: "C:/Git/Project", includeNewer: false, proposalId, threadId: "thread-one",
  });

  const responses = await Promise.all(["one", "two", "three"].map(read));
  assert.deepEqual(await Promise.all(responses.map(async response => await response.json())),
    [{ proposalId: "one" }, { proposalId: "two" }, { proposalId: "three" }]);
  assert.deepEqual(leases, ["read"]);

  leases.length = 0;
  dispatched.length = 0;
  const before = read("one");
  const mutation = feature.executeRequest({
    action: "proposalRescind", cwd: "C:/Git/Project", proposalId: "two", threadId: "thread-one",
  });
  const after = read("three");
  await Promise.all([before, mutation, after]);
  assert.deepEqual(dispatched, ["proposalState:one", "proposalRescind:two", "proposalState:three"]);
});

test("a Git arc mutation fences later card reads from an older shared result", async () => {
  const coordinator = new WorkbenchThreadTransitionCoordinator();
  const transitionActions: string[] = [];
  let releaseFirstRead: () => void = () => undefined;
  let reportFirstReadStarted: () => void = () => undefined;
  let reportMutationQueued: () => void = () => undefined;
  const firstReadStarted = new Promise<void>((resolve) => { reportFirstReadStarted = resolve; });
  const firstReadGate = new Promise<void>((resolve) => { releaseFirstRead = resolve; });
  const mutationQueued = new Promise<void>((resolve) => { reportMutationQueued = resolve; });
  let transitionCount = 0;
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: {
      ownership: passthroughTransitions.ownership,
      read: async (key, operation) => {
        transitionCount += 1;
        return await coordinator.read(key, operation);
      },
      run: async (key, operation) => {
        transitionCount += 1;
        if (transitionCount === 2) reportMutationQueued();
        return await coordinator.run(key, operation);
      },
    },
  });
  Object.defineProperty(feature, "dispatch", {
    value: async (request: { action: string }) => {
      transitionActions.push(request.action);
      if (transitionActions.length === 1) {
        reportFirstReadStarted();
        await firstReadGate;
      }
      return Response.json({ action: request.action, order: transitionActions.length });
    },
  });
  const readRequest = {
    action: "proposalState" as const,
    cwd: "C:/Git/Project",
        includeNewer: false,
    proposalId: "proposal-one",
    threadId: "thread-one",
  };

  const first = feature.executeRequest(readRequest);
  const duplicate = feature.executeRequest(readRequest);
  await firstReadStarted;
  const mutation = feature.executeRequest({
    action: "proposalRescind",
    cwd: "C:/Git/Project",
    proposalId: "proposal-one",
    threadId: "thread-one",
  });
  await mutationQueued;
  const afterMutation = feature.executeRequest(readRequest);
  releaseFirstRead();
  const [firstResponse, duplicateResponse, mutationResponse, afterMutationResponse] = await Promise.all([
    first, duplicate, mutation, afterMutation,
  ]);

  assert.deepEqual(await firstResponse.json(), { action: "proposalState", order: 1 });
  assert.deepEqual(await duplicateResponse.json(), { action: "proposalState", order: 1 });
  assert.deepEqual(await mutationResponse.json(), { action: "proposalRescind", order: 2 });
  assert.deepEqual(await afterMutationResponse.json(), { action: "proposalState", order: 3 });
  assert.equal(transitionCount, 3);
  assert.deepEqual(transitionActions, ["proposalState", "proposalRescind", "proposalState"]);
});

test("compare forwards an explicit inspection ref to the controller", async () => {
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 42,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  let receivedRef: string | undefined;
  let receivedModifiedSince: number | undefined;
  const inspectionSnapshot = {};
  let compareSnapshot: object | undefined;
  let dirtSnapshot: object | undefined;
  const internal = (feature as unknown as {
    controller: {
      createInspectionSnapshot: (cwd: string) => Promise<object>;
      compare: (input: { ref?: string }, snapshot?: object) => Promise<object>;
      listUnclaimedWorkspaceDirt: (input: { modifiedSince: number }, snapshot?: object) => Promise<string[]>;
    };
  }).controller;
  internal.createInspectionSnapshot = async () => inspectionSnapshot;
  internal.compare = async (input, snapshot) => {
    receivedRef = input.ref;
    compareSnapshot = snapshot;
    return {};
  };
  internal.listUnclaimedWorkspaceDirt = async (input, snapshot) => {
    receivedModifiedSince = input.modifiedSince;
    dirtSnapshot = snapshot;
    return ["unclaimed.ts"];
  };

  const response = await feature.executeRequest({
    action: "compare",
    cwd: "C:/Git/Project",
    ref: "proposal-one",
    threadId: "thread-one",
  });

  assert.equal(response.status, 200);
  assert.equal(receivedRef, "proposal-one");
  assert.equal(receivedModifiedSince, 42);
  assert.equal(compareSnapshot, inspectionSnapshot);
  assert.equal(dirtSnapshot, inspectionSnapshot);
  assert.deepEqual(await response.json(), { unclaimedDirtPaths: ["unclaimed.ts"] });
});

test("arc release forwards explicit dirty disown intent to the controller", async () => {
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  let receivedDisown: boolean | undefined;
  const internal = (feature as unknown as {
    controller: { releaseArc: (input: { disown: boolean }) => Promise<object> };
  }).controller;
  internal.releaseArc = async (input) => {
    receivedDisown = input.disown;
    return {};
  };

  const response = await feature.executeRequest({
    action: "arcRelease",
    cwd: "C:/Git/Project",
    disown: true,
    threadId: "thread-one",
  });

  assert.equal(response.status, 200);
  assert.equal(receivedDisown, true);
});

test("settled threads cannot start claims", async () => {
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => ({
      lifecycle: { kind: "completed", reason: "userCompleted", settled: true },
      title: "Finished thread",
      parentThreadId: null,
    }),
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  const response = await feature.executeRequest({
    action: "arcStart",
    checkpointCommit: "a".repeat(40),
    cwd: "C:/Git/Project",
    threadId: "thread-one",
  });
  assert.equal(response.status, 400);
  assert.match(JSON.stringify(await response.json()), /settled thread cannot start or continue/u);
});

test("retention prunes repository-bound threads without rejecting unrelated unbound threads", async () => {
  const feature = waitFeature();
  const received: string[][] = [];
  const internal = feature as unknown as {
    workspaceController: {
      pruneThreadHistories: (_project: object, owners: Array<{ threadId: string }>) => Promise<{ deferredIdentities: Array<{ threadId: string }>; prunedRefCount: number; registryEntryRemoved: boolean }>;
    };
  };
  internal.workspaceController.pruneThreadHistories = async (_project, owners) => {
    received.push(owners.map(owner => owner.threadId));
    return { deferredIdentities: owners, prunedRefCount: 0, registryEntryRemoved: false };
  };
  const bound = { threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(wbThreadId("codex", "thread-one")) };
  const unbound = { threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(wbThreadId("opencode", "unbound")) };

  assert.deepEqual(await feature.pruneThreadHistories(fixtureIdentitySchemas.ProjectIdSchema.parse("project"), [unbound, bound]), {
    deferredIdentities: [bound], prunedRefCount: 0, registryEntryRemoved: false,
  });
  assert.deepEqual(await feature.pruneThreadHistories(fixtureIdentitySchemas.ProjectIdSchema.parse("project"), [unbound]), {
    deferredIdentities: [], prunedRefCount: 0, registryEntryRemoved: false,
  });
  assert.deepEqual(received, [[bound.threadId]]);
});

test("atomic claim collisions use structured owner and path diagnostics", async () => {
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async (_projectId, threadId) => ({
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
      title: threadId === "wb:project:opencode:owner-thread" ? "Render ownership" : "Starting thread",
      parentThreadId: null,
    }),
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  Object.defineProperty(feature, "dispatch", {
    value: async () => {
      throw new GitArcCollisionError([{
        entry: {
          checkpointCommit: "b".repeat(40),
          claimedPaths: ["app/client/components/workbench"],
          intentDescription: "",
          intentName: "change rendering",
          phase: "active",
          threadId: wbThreadId("opencode", "owner-thread"),
          updatedAt: "2026-08-21T00:00:00.000Z",
        },
        overlaps: [{
          claimedPath: "app/client/components/workbench",
          requestedPath: "app/client/components/workbench/thread-view/ThreadView.tsx",
        }],
      }]);
    },
  });

  const response = await feature.executeRequest({
    action: "arcStart",
    checkpointCommit: "a".repeat(40),
    cwd: "C:/Git/Project",
    threadId: "starting-thread",
  });
  const result = await response.json() as GitArcFailureEnvelope;
  assert.equal(response.status, 400);
  assert.equal(result.gitArcFailure.code, "siblingClaimCollision");
  assert.equal(result.gitArcFailure.action, "arcStart");
  assert.match(result.error, /- wb:project:opencode:owner-thread Render ownership \[completed\]/u);
  assert.match(result.error, /claims app\/client\/components\/workbench through requested path app\/client\/components\/workbench\/thread-view\/ThreadView\.tsx/u);
  if (result.gitArcFailure.code !== "siblingClaimCollision") throw new Error("Expected a collision failure.");
  assert.deepEqual(result.gitArcFailure.conflicts[0], {
    overlaps: [{
      claimedPath: "app/client/components/workbench",
      requestedPath: "app/client/components/workbench/thread-view/ThreadView.tsx",
    }],
    owner: {
      checkpointCommit: "b".repeat(40),
      intentName: "change rendering",
      lifecycle: "completed",
      threadId: "wb:project:opencode:owner-thread",
      title: "Render ownership",
    },
  });
});

test("missing arc refs return one typed message without unrelated recovery", async () => {
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => ({
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
      title: "Starting thread",
      parentThreadId: null,
    }),
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  Object.defineProperty(feature, "dispatch", {
    value: async () => { throw new GitCheckpointMissingObjectError("deadbeef"); },
  });

  const response = await feature.executeRequest({
    action: "arcStart",
    checkpointCommit: "deadbeef",
    cwd: "C:/Git/Project",
    threadId: "thread-one",
  });
  const result = await response.json() as GitArcFailureEnvelope;
  assert.deepEqual(result.gitArcFailure, {
    action: "arcStart",
    code: "missingArcRef",
    ref: "deadbeef",
    version: 1,
  });
  assert.equal(result.error, "There is no git arc by the `deadbeef` ref.");
});

test("ignored path failures remain typed through workspace member wrappers", async () => {
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  Object.defineProperty(feature, "dispatch", {
    value: async () => {
      throw new Error("Workspace Git arc member failed", {
        cause: new GitCheckpointIgnoredPathsError(["ignored/output.ts"]),
      });
    },
  });

  const response = await feature.executeRequest({
    action: "planAdd",
    cwd: "C:/Git/Project",
    paths: ["ignored/output.ts"],
    threadId: "thread-one",
  });
  const result = await response.json() as GitArcFailureEnvelope;
  assert.equal(response.status, 400);
  assert.deepEqual(result.gitArcFailure, {
    action: "planAdd",
    code: "ignoredPaths",
    paths: ["ignored/output.ts"],
    version: 1,
  });
  assert.match(result.error, /Git ignores the selected file\./u);
  assert.match(result.error, /failed to plan ignored file ignored\/output\.ts/u);
  assert.doesNotMatch(result.error, /Workspace Git arc member failed|operation rejected/u);
});

test("owner rejections survive the feature boundary without losing structured reasons", async () => {
  const feature = waitFeature();
  const workspace = { failedRootIds: ["web"], completedRootIds: ["api"], stage: "operation" as const };
  Object.defineProperty(feature, "dispatch", {
    value: async () => {
      throw new WorkspaceGitArcMemberError(workspace, new GitArcRejectionError({ reason: "unclaimedRemoval", paths: ["one.ts"] }, "agent-only recovery"));
    },
  });
  const response = await feature.executeRequest({
    action: "arcContinue", cwd: "C:/Git/Project", threadId: "thread-one",
  });
  const result = await response.json() as GitArcFailureEnvelope;
  assert.equal(response.status, 400);
  assert.equal(result.gitArcFailure.code, "rejection");
  if (result.gitArcFailure.code !== "rejection") throw new Error("Typed rejection was lost.");
  assert.deepEqual(result.gitArcFailure.rejection, { reason: "unclaimedRemoval", paths: ["one.ts"] });
  assert.equal(result.gitArcFailure.diagnostic, "agent-only recovery");
  assert.deepEqual(result.gitArcFailure.workspace, workspace);
});

test("accepted proposal receipts remain structured when a resolved arc cannot continue", async () => {
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => ({
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
      title: "Resolved thread",
      parentThreadId: null,
    }),
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  Object.defineProperty(feature, "dispatch", {
    value: async () => {
      throw new GitArcAcceptedProposalsError([{
        commitSha: "b".repeat(40),
        proposalId: "80d73f22-2adc-4bd3-83e0-affa363743eb",
        title: "fix accepted arc work",
      }], []);
    },
  });

  const response = await feature.executeRequest({
    action: "arcContinue",
    checkpointCommit: "a".repeat(40),
    cwd: "C:/Git/Project",
    threadId: "thread-one",
  });
  const result = await response.json() as GitArcFailureEnvelope;
  assert.equal(response.status, 400);
  assert.deepEqual(result.gitArcFailure, {
    action: "arcContinue",
    claimedPaths: [],
    code: "acceptedProposals",
    proposals: [{
      commitSha: "b".repeat(40),
      proposalId: "80d73f22-2adc-4bd3-83e0-affa363743eb",
      title: "fix accepted arc work",
    }],
    version: 1,
  });
  assert.match(result.error, /already resolved and owns no live claims/u);
  assert.match(result.error, /fix accepted arc work \(b{40}\)/u);
  assert.doesNotMatch(result.error, /80d73f22-2adc-4bd3-83e0-affa363743eb|wb git arc/u);
  assert.match(result.error, /git_arc_claims/u);
});

test("known proposal and claim-set errors keep recovery typed", async () => {
  const cases = [{
    action: "proposalCreate" as const,
    error: new GitArcProposalAlreadyCommittedError(
      "b".repeat(40),
      "80d73f22-2adc-4bd3-83e0-affa363743eb",
      "fix committed arc work",
    ),
    expected: {
      action: "proposalCreate",
      code: "proposalAlreadyCommitted",
      commitSha: "b".repeat(40),
      proposalId: "80d73f22-2adc-4bd3-83e0-affa363743eb",
      proposalTitle: "fix committed arc work",
      version: 1,
    },
  }, {
    action: "compare" as const,
    error: new GitArcMissingClaimSetError(),
    expected: { action: "compare", code: "missingClaimSet", version: 1 },
  }];

  for (const item of cases) {
    const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
      getThreadCreatedAt: async () => 1,
      listUnsettledThreads: async () => [],
      getThreadClaimContext: async () => null,
      refreshThreadGitArcState: async () => undefined,
      resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
      resolveProjectById: projectById(),
      transitions: passthroughTransitions,
    });
    Object.defineProperty(feature, "dispatch", { value: async () => { throw item.error; } });
    const request = item.action === "proposalCreate"
      ? { action: item.action, amend: false, cwd: "C:/Git/Project", description: "", threadId: "thread-one", title: "replacement" }
      : { action: item.action, cwd: "C:/Git/Project", threadId: "thread-one" };
    const response = await feature.executeRequest(request);
    const result = await response.json() as GitArcFailureEnvelope;
    assert.equal(response.status, 400);
    assert.deepEqual(result.gitArcFailure, item.expected);
  }
});

test("successful Git responses survive a failed thread claim refresh", async (context) => {
  const reported = context.mock.method(console, "error", () => undefined);
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => { throw new Error("projection exploded"); },
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  Object.defineProperty(feature, "dispatch", {
    value: async () => Response.json({ proposalId: "proposal-one" }),
  });

  const response = await feature.executeRequest({
    action: "proposalCreate",
    amend: false,
    cwd: "C:/Git/Project",
    description: "",
    threadId: "thread-one",
    title: "Proposal",
  });

  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { proposalId: "proposal-one" });
  assert.equal(reported.mock.callCount(), 1);
  assert.match(String(reported.mock.calls[0]?.arguments[0]), /arc state refresh [\s\S]*projection exploded/u);
});

test("failed Git mutations still refresh durable arc projection once", async () => {
  let refreshCount = 0;
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => { refreshCount += 1; },
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  Object.defineProperty(feature, "dispatch", { value: async () => { throw new Error("mutation failed"); } });

  const response = await feature.executeRequest({
    action: "proposalCreate",
    amend: false,
    cwd: "C:/Git/Project",
    description: "",
    threadId: "thread-one",
    title: "Proposal",
  });

  assert.equal(response.status, 400);
  const result = await response.json() as GitArcFailureEnvelope;
  assert.equal(result.gitArcFailure.code, "operationRejected");
  assert.match(result.error, /mutation failed/u);
  assert.equal(refreshCount, 1);
});

test("plan creation and edit session endings refresh Git arc state while edit views do not", async () => {
  let refreshCount = 0;
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => { refreshCount += 1; },
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  Object.defineProperty(feature, "dispatch", { value: async () => Response.json({ ok: true }) });

  const common = { cwd: "C:/Git/Project", threadId: "thread-one" } as const;
  assert.equal((await feature.executeRequest({
    action: "plan",
    intentDescription: "",
    intentName: "plan",
    paths: ["src/a.ts"],
    ...common,
  })).status, 200);
  assert.equal(refreshCount, 1);

  Object.defineProperty(Reflect.get(feature, "controller"), "editSessions", {
    value: { end: async () => ({ phase: "ended" }), view: async () => ({ phase: "preview" }) },
  });
  assert.equal((await feature.executeRequest({ action: "arcEditView", ...common })).status, 200);
  assert.equal(refreshCount, 1);

  assert.equal((await feature.executeRequest({ action: "arcEditEnd", ...common })).status, 200);
  assert.equal(refreshCount, 2);
});

test("Git arc responses ignore legacy reload projections and admission claims", async () => {
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getReloadScopesForPaths: () => ["server:mcp"],
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => null,
    refreshThreadGitArcState: async () => undefined,
    reloadScopeProjectRoot: "C:/Git/Project",
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  Object.defineProperty(feature, "dispatch", {
    value: async (request: { paths: string[] }) => Response.json({ scopePaths: request.paths }),
  });
  const request = {
    action: "plan" as const,
    cwd: "ignored",
        intentName: "reload",
    paths: ["daemon/server/WorkbenchAgentMcpController.ts"],
    threadId: "thread-one",
  };
  const response = await feature.executeRequest(request);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), {
    scopePaths: ["daemon/server/WorkbenchAgentMcpController.ts"],
  });
  assert.deepEqual(await feature.listReloadScopeClaims("C:/Git/Project"), []);
});

test("reloadable Git arc dispatch owns current-plan and proposal lifecycle actions", async () => {
  const calls: string[] = [];
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    getThreadCreatedAt: async () => 1,
    listUnsettledThreads: async () => [],
    getThreadClaimContext: async () => ({
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
      title: "Thread",
      parentThreadId: null,
    }),
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({ cwd: "C:/Git/Project", project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") } }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  const internal = (feature as unknown as { controller: Record<string, (...args: never[]) => Promise<object>> }).controller;
  internal.createInspectionSnapshot = async () => ({});
  for (const method of ["createPlan", "addToPlan", "removeFromPlan", "adoptIntoPlan", "createAndStartPlan", "editPlanClaims", "editArcClaims", "readScope", "readStatus", "continueArc", "startArc", "stashArc", "unstashArc", "rescindProposal", "diff", "createProposal"] as const) {
    internal[method] = async () => {
      calls.push(method);
      return method === "readStatus" ? {
        pending: [], accepted: [], dirtyClaims: [], cleanClaims: [], stashedClaims: [], unclaimedDirt: [], recovery: [], unavailableRecovery: [],
      } : {};
    };
  }
  internal.listUnclaimedWorkspaceDirt = async () => [];
  const common = { cwd: "C:/Git/Project", threadId: "thread-one" };
  const requests = [
    { action: "planClaims", inherit: false, intentName: "draft", addPaths: ["new.ts"], ...common },
    { action: "arcClaims", inherit: true, addPaths: ["new.ts"], removePaths: ["old.ts"], ...common },
    { action: "arcScope", ...common },
    { action: "arcStatus", ...common },
    { action: "arcContinue", ...common },
    { action: "plan", intentDescription: "", intentName: "draft", paths: [], ...common },
    { action: "planAdd", paths: ["src/a.ts"], ...common },
    { action: "planRemove", paths: ["src/a.ts"], ...common },
    { action: "planAdopt", paths: ["src/dirty.ts"], ...common },
    { action: "planStart", intentDescription: "", intentName: "start", paths: ["src/a.ts"], ...common },
    { action: "arcStart", ...common },
    { action: "arcStash", ...common },
    { action: "arcUnstash", ...common },
    { action: "proposalRescind", proposalId: "proposal-one", ...common },
    { action: "diff", paths: ["src/a.ts"], ref: "abcdef1", ...common },
    { action: "proposalCreate", amendProposalId: "proposal-one", description: "", title: "amend", ...common },
  ];
  const statuses = await Promise.all(requests.map(async (request) => (await feature.executeRequest(request)).status));
  assert.deepEqual(statuses, Array.from({ length: requests.length }, () => 200));
  assert.deepEqual([...calls].sort(), [
    "createPlan", "addToPlan", "removeFromPlan", "adoptIntoPlan", "createAndStartPlan", "editPlanClaims", "editArcClaims", "readScope", "readStatus", "continueArc", "startArc", "stashArc", "unstashArc", "rescindProposal", "diff", "createProposal",
  ].sort());
});

test("status and proposal diff may inspect a cross-harness target without changing caller ownership", async () => {
  const calls: Array<{ action: string; threadId: string; ref?: string }> = [];
  const timestamps: Array<{ threadId: string }> = [];
  const feature = new WorkbenchGitArcFeature({
    identities: gitFixtureIdentities(),
    listUnsettledThreads: async () => [],
    getThreadCreatedAt: async (_projectId, threadId) => {
      timestamps.push({ threadId });
      return 1;
    },
    getThreadClaimContext: async () => ({
      lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
      title: "Thread",
      parentThreadId: null,
    }),
    refreshThreadGitArcState: async () => undefined,
    resolveProjectFromCwd: async () => ({
      cwd: "C:/Git/Project",
      project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project") },
    }),
    resolveProjectById: projectById(),
    transitions: passthroughTransitions,
  });
  const internal = (feature as unknown as {
    controller: {
      createInspectionSnapshot: () => Promise<object>;
      diff: (input: { threadId: string; ref?: string; signal?: AbortSignal }) => Promise<object>;
      listUnclaimedWorkspaceDirt: () => Promise<string[]>;
      readStatus: (input: { threadId: string }) => Promise<object>;
    };
  }).controller;
  internal.createInspectionSnapshot = async () => ({});
  internal.listUnclaimedWorkspaceDirt = async () => [];
  internal.readStatus = async input => {
    calls.push({ action: "status", ...input });
    return {
      pending: [], accepted: [{ proposalId: "accepted-one", title: "accepted", commitSha: "b".repeat(40) }],
      dirtyClaims: [], cleanClaims: [], stashedClaims: [], unclaimedDirt: [], recovery: [], unavailableRecovery: [],
    };
  };
  // Only an owner reading its own status marks accepted rows viewed; peeking at another thread never does.
  const marks: unknown[] = [];
  (feature as unknown as { workspaceController: { markAcceptedViewed: (project: unknown, input: unknown) => Promise<void> } })
    .workspaceController.markAcceptedViewed = async (_project, input) => { marks.push(input); };
  internal.diff = async ({ signal: _signal, ...input }) => {
    calls.push({ action: "diff", ...input });
    return { changes: [], checkpointCommit: "a".repeat(40), diff: "", scopePaths: [] };
  };
  const caller = { cwd: "C:/Git/Project", threadId: "thread-one" };
  const targetThreadId = wbThreadId("opencode", "thread-two");
  assert.equal((await feature.executeRequest({
    action: "arcStatus", full: [], targetThreadId, ...caller,
  })).status, 200);
  assert.equal((await feature.executeRequest({
    action: "diff", ref: "proposal-one", targetThreadId, ...caller,
  })).status, 200);
  assert.deepEqual(calls, [
    { action: "status", cwd: "C:/Git/Project", threadId: targetThreadId },
    { action: "diff", cwd: "C:/Git/Project", ref: "proposal-one", threadId: targetThreadId },
  ]);
  assert.deepEqual(timestamps, [{ threadId: targetThreadId }]);
  assert.equal((await feature.executeRequest({
    action: "arcStatus", full: [], targetThreadId, ...caller, threadId: "missing-caller",
  })).status, 400);
  assert.equal(calls.length, 2);
  assert.deepEqual(marks, []);
  assert.equal((await feature.executeRequest({ action: "arcStatus", full: [], ...caller })).status, 200);
  assert.deepEqual(marks.map(mark => (mark as { proposalIds: string[] }).proposalIds), [["accepted-one"]]);
});

test("nested worktree registries resolve owners bound at the containing checkout and no other foreign owners", async (context) => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-nested-owners-");
  context.after(async () => await temporary.dispose());
  const parent = await realpath(temporary.path);
  const main = path.join(parent, "main");
  const lab = path.join(main, ".worktrees", "lab");
  const outside = path.join(parent, "outside");
  await mkdir(main);
  const git = async (...args: string[]) => await execFileAsync("git", args, { cwd: main });
  await git("init", "-q");
  await git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "--allow-empty", "-m", "init");
  await git("worktree", "add", "-q", "-b", "lab", lab);
  await git("worktree", "add", "-q", "-b", "outside", outside);
  const record = (projectId: string, projectRoot: string, nativeThreadId: string): WorkbenchThreadIdentityRecord => ({
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(wbThreadId("codex", nativeThreadId, projectId)),
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse(projectId),
    projectRoot,
    bindings: [{
      harness: "codex",
      nativeLocation: projectRoot,
      nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse(nativeThreadId), pending: false, turnIndex: 1,
    }],
  });
  const records = [record("main", main, "main-thread"), record("outside", outside, "outside-thread"), record("lab", lab, "lab-thread")];
  const identities = new WorkbenchThreadIdentityController({
    listThreadIdentities: async () => records,
    readNativeLocationRelocations: async () => [],
    settleThreadRelocation: async () => { throw new Error("Git fixtures never relocate."); },
    // Like the identity database, a canonical thread scoped to another project rejects instead of resolving to null.
    resolveThreadIdentity: async input => {
      const found = records.find(candidate => candidate.threadId === input.threadId || candidate.bindings[0].nativeThreadId === input.threadId);
      if (found && input.projectId && found.projectId !== input.projectId) throw new Error("Workbench thread does not belong to the requested project.");
      return found ?? null;
    },
    resolveNativeThreadIdentity: async () => null,
    resolveTurnIdentity: async () => { throw new Error("Owner fixtures do not resolve turns."); },
    observeThreadIdentities: async () => { throw new Error("Owner fixtures do not admit threads."); },
    observeTurnIdentities: async () => { throw new Error("Owner fixtures do not admit turns."); },
  });
  const projects = new Map([[main, "main"], [lab, "lab"], [outside, "outside"]]);
  const feature = waitFeature({
    identities,
    resolveProjectFromCwd: async (cwd: string) => ({ cwd, project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse(projects.get(cwd)) } }),
  });
  const owner = async (threadId: string) => await feature.resolveThreadIdentity({ repositoryRoot: lab, threadId });
  assert.deepEqual(await owner("main-thread"), { threadId: wbThreadId("codex", "main-thread", "main") });
  assert.deepEqual(await owner("lab-thread"), { threadId: wbThreadId("codex", "lab-thread", "lab") });
  assert.equal(await owner("outside-thread"), null);
});

test("a thread of one of two projects sharing a root settles and reads its arc through its own project", async () => {
  const shared = "C:/Git/Shared";
  const thread = {
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(wbThreadId("codex", "thread", "single")),
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("single"),
    projectRoot: shared,
    bindings: [{
      harness: "codex",
      nativeLocation: shared,
      nativeThreadId: fixtureIdentitySchemas.NativeThreadIdSchema.parse("thread"), pending: false, turnIndex: 1,
    }],
  } satisfies WorkbenchThreadIdentityRecord;
  const identities = new WorkbenchThreadIdentityController({
    listThreadIdentities: async () => [thread],
    readNativeLocationRelocations: async () => [],
    settleThreadRelocation: async () => { throw new Error("Git fixtures never relocate."); },
    resolveThreadIdentity: async input => {
      if (input.threadId !== thread.threadId && input.threadId !== thread.bindings[0].nativeThreadId) return null;
      if (input.projectId && input.projectId !== thread.projectId) throw new Error("Workbench thread does not belong to the requested project.");
      return thread;
    },
    resolveNativeThreadIdentity: async () => null,
    resolveTurnIdentity: async () => { throw new Error("Shared-root fixtures do not resolve turns."); },
    observeThreadIdentities: async () => { throw new Error("Shared-root fixtures do not admit threads."); },
    observeTurnIdentities: async () => { throw new Error("Shared-root fixtures do not admit turns."); },
  });
  const owners: Array<string | undefined> = [];
  const feature = waitFeature({
    identities,
    // Like the catalogue, a shared root without an owner resolves to whichever project sorts first.
    resolveProjectFromCwd: async (cwd: string, ownerThreadId?: string) => {
      owners.push(ownerThreadId);
      return { cwd, project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse(ownerThreadId ? "single" : "workspace") } };
    },
    resolveProjectById: projectById(shared),
  });
  const internal = feature as unknown as {
    workspaceController: {
      settleThread: (project: { project: { id: string } }) => Promise<boolean>;
      findLifecycleState: (project: { project: { id: string } }) => Promise<null>;
    };
  };
  const projects: string[] = [];
  internal.workspaceController.settleThread = async project => { projects.push(project.project.id); return true; };
  internal.workspaceController.findLifecycleState = async project => { projects.push(project.project.id); return null; };

  assert.equal(await feature.settleThread(thread.projectId, thread.threadId), true);
  assert.equal(await feature.findLifecycleState(thread.projectId, thread.threadId), null);
  assert.deepEqual(projects, ["single", "single"]);
  assert.deepEqual(owners, [], "project-named reads never guess the project from its root");

  const controller = (feature as unknown as {
    controller: {
      createInspectionSnapshot: () => Promise<object>;
      listUnclaimedWorkspaceDirt: () => Promise<string[]>;
      readStatus: () => Promise<object>;
    };
  }).controller;
  controller.createInspectionSnapshot = async () => ({});
  controller.listUnclaimedWorkspaceDirt = async () => [];
  controller.readStatus = async () => ({
    pending: [], accepted: [], dirtyClaims: [], cleanClaims: [], stashedClaims: [], unclaimedDirt: [], recovery: [], unavailableRecovery: [],
  });
  const response = await feature.executeRequest({ action: "arcStatus", full: [], cwd: shared, threadId: thread.threadId });
  assert.equal(response.status, 200, await response.text());
});

test("daemon claims ask the approval mode once for exactly the new machine paths and the plan's intent, before any Git work", async () => {
  const machineRoot = path.resolve("/machine-root");
  const held = path.join(machineRoot, "held.txt");
  const fresh = path.join(machineRoot, "fresh.txt");
  const scratch = { id: "daemon", name: "daemon", root: "C:/Git/Project", rootPath: "C:/Git/Project" };
  const events: string[] = [];
  const approvals: string[][] = [];
  const subjects: Array<{ kind: string; reason?: string | null }> = [];
  let decision: { kind: "allowOnce" } | { kind: "decline"; feedback: string } = { kind: "allowOnce" };
  const feature = waitFeature({
    resolveProjectFromCwd: async () => ({
      cwd: scratch.root, root: scratch,
      project: { id: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), kind: "daemon", root: scratch.root, rootPath: scratch.rootPath, roots: [scratch] },
    }),
    withMachineRoots: async (resolution: { project: { roots: object[] } }) => ({
      ...resolution,
      project: { ...resolution.project, roots: [...resolution.project.roots, { id: "m", machine: true, name: "m", root: machineRoot, rootPath: machineRoot }] },
    }),
    approveMachineClaims: async (request: { subject: { kind: string; reason?: string | null; paths?: string[] } }) => {
      events.push("approve");
      approvals.push(request.subject.paths ?? []);
      subjects.push({ kind: request.subject.kind, reason: request.subject.reason });
      return decision;
    },
  });
  const internal = feature as unknown as {
    workspaceController: {
      execute: () => Promise<object>;
      findLifecycleState: () => Promise<object>;
      findPlanState: () => Promise<object>;
    };
  };
  internal.workspaceController.findLifecycleState = async () => ({ phase: "active", claimedPaths: [held.replace(/\\/gu, "/")] });
  internal.workspaceController.findPlanState = async () => ({ intentName: "Split the module", intentDescription: "Roll back failed upgrades." });
  internal.workspaceController.execute = async () => { events.push("execute"); return {}; };
  const claim = async () => await feature.executeRequest({
    action: "arcClaims", addPaths: [held, fresh, path.join(scratch.root, "relative.txt")], adoptPaths: [], removePaths: [], roots: [],
    inherit: true, cwd: scratch.root, threadId: "thread",
  });

  const approved = await claim();
  assert.equal(approved.ok, true, await approved.text());
  assert.deepEqual(approvals, [[fresh]]);
  assert.deepEqual(subjects, [{ kind: "claims", reason: "Split the module\nRoll back failed upgrades." }]);
  assert.deepEqual(events, ["approve", "execute"]);

  decision = { kind: "decline", feedback: "not that file" };
  events.length = 0;
  const declined = await claim();
  assert.equal(declined.ok, false);
  assert.match(await declined.text(), /not that file/u);
  assert.deepEqual(events, ["approve"]);
});
