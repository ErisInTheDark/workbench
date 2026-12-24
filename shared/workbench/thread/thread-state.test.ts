/*
 * Exports: none. Tests protect state transitions, eligibility, durable schemas and sidebar projection.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { getWorkbenchAutoResumeCause, getWorkbenchLifecycleTurnId, getWorkbenchThreadGitCommitHistory, isWorkbenchSidebarThreadCompletionAvailable, isWorkbenchThreadPriorityAvailable, withWorkbenchThreadLifecycle, WorkbenchThreadPrioritySchema, WorkbenchPinnedThreadSummaryEntrySchema, WorkbenchThreadObservationSnapshotSchema, WorkbenchThreadSidebarEntrySchema } from "./thread-state.ts";
import { countDraftPromptTokens, createDraftTitle, createWorkbenchPinnedThreadSummaryEntry, createWorkbenchProjectThreadSummary, projectWorkbenchThreadClaimIntersections, getThreadSidebarGroup, getWorkbenchThreadClaimIntersections, gitArcHoldsSavedWork, gitArcPreventsThreadSettlement,groupWorkbenchThreadSidebarEntries, hasUnarchivedSidebarWork, isWorkbenchThreadSettlementAvailable, isWorkbenchThreadStatusProviderOwned, normalizeWorkbenchTimestampMs, reduceWorkbenchThreadLifecycle, resolveWorkbenchThreadTitle, WorkbenchDurableQuestionnaireSchema, WorkbenchGitArcLifecycleStateSchema, WorkbenchGitArcPlanStateSchema, WorkbenchThreadDraftSchema, WorkbenchThreadLifecycleSchema, WorkbenchThreadStateMutationResultSchema, WorkbenchThreadStateRequestSchema, type WorkbenchThreadSidebarEntry } from "./thread-state.ts";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { z } from "workbench-shared/schema";
import { conformToZodSchema } from "../zod-schema-conformer.ts";

const fixtureIdentityValues = {
  DraftId: {
    "draft": fixtureIdentitySchemas.DraftIdSchema.parse("draft"),
  },
  ProjectId: {
    "project": fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  },
  WorkbenchThreadId: {
    "child": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child"),
    "owner": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("owner"),
    "parent": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("parent"),
    "pinned": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("pinned"),
    "thread": fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
  },
  WorkbenchTurnId: {
    "new": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("new"),
    "old": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("old"),
    "old-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("old-turn"),
    "parent-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("parent-turn"),
    "turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
    "wait-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("wait-turn"),
    "work-turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("work-turn"),
  },
};

test("a live turn waiting only on a task slice needs attention until that wait ends, and its turn ending still settles it", () => {
  const sliceId = "3f0c2b4e-1d2a-4c5b-9e8f-7a6b5c4d3e2f";
  const turnId = fixtureIdentityValues.WorkbenchTurnId.turn;
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId });
  const waiting = reduceWorkbenchThreadLifecycle(working, { kind: "taskSliceWaiting", sliceId, turnId });
  assert.deepEqual(waiting, { kind: "needsAttention", reason: "taskSlice", settled: false, sliceId, turnId });
  assert.equal(WorkbenchThreadLifecycleSchema.safeParse(waiting).success, true);
  // Another turn's wait, or another slice's end, leaves it alone.
  assert.deepEqual(reduceWorkbenchThreadLifecycle(working, { kind: "taskSliceWaiting", sliceId, turnId: fixtureIdentityValues.WorkbenchTurnId.old }), working);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(waiting, { kind: "taskSliceWaitEnded", sliceId: "4f0c2b4e-1d2a-4c5b-9e8f-7a6b5c4d3e2f" }), waiting);
  // A steer delivered into the waiting turn keeps it waiting.
  assert.deepEqual(reduceWorkbenchThreadLifecycle(waiting, { kind: "userInputDelivered", turnId }), waiting);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(waiting, { kind: "taskSliceWaitEnded", sliceId }), working);
  assert.equal(reduceWorkbenchThreadLifecycle(waiting, { kind: "turnCompleted", status: "completed", turnId }).kind, "needsAttention");
  assert.equal(reduceWorkbenchThreadLifecycle(waiting, { kind: "turnCompleted", status: "failed", turnId, error: "boom" }).reason, "providerFailed");
});

test("a live turn's slow Git sign-in needs attention until the call ends, or until the turn moves on after a restart", () => {
  const turnId = fixtureIdentityValues.WorkbenchTurnId.turn;
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId });
  const waiting = reduceWorkbenchThreadLifecycle(working, { kind: "gitSignInWaiting", turnId });
  assert.deepEqual(waiting, { kind: "needsAttention", reason: "gitSignIn", settled: false, turnId });
  assert.equal(WorkbenchThreadLifecycleSchema.safeParse(waiting).success, true);
  // Another turn's wait, or a thread no longer working, is left alone.
  assert.deepEqual(reduceWorkbenchThreadLifecycle(working, { kind: "gitSignInWaiting", turnId: fixtureIdentityValues.WorkbenchTurnId.old }), working);
  const stopped = reduceWorkbenchThreadLifecycle(working, { kind: "userStopped" });
  assert.deepEqual(reduceWorkbenchThreadLifecycle(stopped, { kind: "gitSignInWaiting", turnId }), stopped);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(waiting, { kind: "gitSignInWaitEnded", turnId: fixtureIdentityValues.WorkbenchTurnId.old }), waiting);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(waiting, { kind: "userInputDelivered", turnId }), waiting);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(waiting, { kind: "gitSignInWaitEnded", turnId }), working);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(waiting, { kind: "providerTurnActive", turnId }), working);
  assert.equal(reduceWorkbenchThreadLifecycle(waiting, { kind: "turnCompleted", status: "failed", turnId, error: "boom" }).reason, "providerFailed");
});

test("thread status applies without a turn and remains until new work is accepted", () => {
  for (const status of ["completed", "blocked"] as const) {
    const state = reduceWorkbenchThreadLifecycle(null, { kind: "agentStatus", status });
    assert.equal(state?.kind, status === "completed" ? "completed" : "needsAttention");
    assert.equal(WorkbenchThreadLifecycleSchema.safeParse(state).success, true);
    for (const outcome of ["completed", "interrupted", "failed"] as const) {
      assert.deepEqual(reduceWorkbenchThreadLifecycle(state, {
        kind: "turnCompleted", turnId: fixtureIdentityValues.WorkbenchTurnId.old, status: outcome,
      }), state);
    }
    assert.equal(reduceWorkbenchThreadLifecycle(state, {
      kind: "acceptedIntent", turnId: fixtureIdentityValues.WorkbenchTurnId.new,
    }).kind, "working");
  }
});

test("a listening thread's statusless turn end leaves it completed, never needing attention; set statuses still win", () => {
  const turnId = fixtureIdentityValues.WorkbenchTurnId.turn;
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId });
  const ended = { kind: "turnCompleted", turnId, status: "completed" } as const;
  assert.deepEqual(reduceWorkbenchThreadLifecycle(working, { ...ended, listening: true }).kind, "completed");
  assert.deepEqual(reduceWorkbenchThreadLifecycle(working, ended), { kind: "needsAttention", reason: "noActiveTurn", settled: false });
  const blocked = reduceWorkbenchThreadLifecycle(working, { kind: "agentStatus", status: "blocked", turnId });
  assert.equal(reduceWorkbenchThreadLifecycle(blocked, { ...ended, listening: true }).kind, "needsAttention");
  assert.equal(reduceWorkbenchThreadLifecycle(working, { ...ended, status: "interrupted", listening: true }).kind, "needsAttention");
});

test("thread input is resolved by question identity rather than turn identity", () => {
  const state = reduceWorkbenchThreadLifecycle(null, { kind: "pendingInput", requestKey: "question" });
  assert.equal(WorkbenchThreadLifecycleSchema.safeParse(state).success, true);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(state, { kind: "inputResolved", requestKey: "other" }), state);
  assert.equal(reduceWorkbenchThreadLifecycle(state, { kind: "inputResolved", requestKey: "question" }).kind, "working");
});

test("observations carry a complete entry without admitting a different thread family", () => {
  const entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1, title: "Thread", entryKind: "thread", provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    metadata: { archived: false, pinned: true, snoozed: false },
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false },
    previousTitles: [{ title: "Earlier", usedAt: 1 }],
    pendingQuestionnaire: {
      itemId: "743c92b1-b79c-49d4-98a4-5b402bf6de6f", requestKey: "request", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
      request: { id: "question", title: "Choose", summary: "", submitLabel: "Send", questions: [
        { id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false },
      ] },
    },
  };
  const observation = {
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), subscriptionId: "7a74a3d2-8223-4cf1-b348-92d299480570",
    target: { kind: "provider", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread") },
    entries: [entry], error: null, freshness: "fresh", revision: 1, updateKind: "threadObservation", version: 2,
  };
  assert.deepEqual(WorkbenchThreadObservationSnapshotSchema.parse(observation).entries, [{ ...entry, waitingOnThreads: [] }]);
  assert.equal(WorkbenchThreadObservationSnapshotSchema.safeParse({ ...observation, entries: [] }).success, true);
  // Older daemons stamp the root's provider onto the target; it names no thread.
  assert.deepEqual(WorkbenchThreadObservationSnapshotSchema.parse({ ...observation, target: { ...observation.target, harness: "codex" } }).target,
    observation.target);
  assert.equal(WorkbenchThreadObservationSnapshotSchema.safeParse({
    ...observation, target: { ...observation.target, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("another") },
  }).success, false);
  assert.equal(WorkbenchThreadObservationSnapshotSchema.safeParse({ ...observation, entries: [entry, entry] }).success, false);
  const child = {
    activityAt: 1, createdAt: 1, updatedAt: 1, cwd: "/repo", directSubagentIndex: 0, entryKind: "subagent",
    provider: "opencode", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child"), lifecycle: entry.lifecycle,
    name: "Child", parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"), forwarded: false, profileId: "profile", profileName: "Profile", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"), title: "Child",
  };
  const childObservation = { ...observation, entries: [entry, child],
    target: { kind: "subagent", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("child"), parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread") } };
  assert.equal(WorkbenchThreadObservationSnapshotSchema.safeParse(childObservation).success, true);
  assert.equal(WorkbenchThreadObservationSnapshotSchema.safeParse({
    ...childObservation, target: { ...childObservation.target, parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("another") },
  }).success, false);
  // A forwarded child is a family root of its own, with its own children; a managed one only lives in its parent's view.
  const grandchild = { ...child, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("grandchild"), parentThreadId: child.threadId };
  const forwardedRoot = { ...observation, entries: [{ ...child, forwarded: true }, grandchild],
    target: { kind: "provider", threadId: child.threadId } };
  assert.equal(WorkbenchThreadObservationSnapshotSchema.safeParse(forwardedRoot).success, true);
  assert.equal(WorkbenchThreadObservationSnapshotSchema.safeParse({ ...forwardedRoot, entries: [child, grandchild] }).success, false);
});

test("an older daemon's locked subagent reads as forwarded, and an older app's pin/set request as forward/set", () => {
  const child = {
    activityAt: 1, createdAt: 1, updatedAt: 1, cwd: "/repo", directSubagentIndex: 0, entryKind: "subagent", provider: "codex",
    threadId: fixtureIdentityValues.WorkbenchThreadId.child, lifecycle: { kind: "working", reason: "acceptedIntent", settled: false,
      agent: { agentStatus: "working", turnId: fixtureIdentityValues.WorkbenchTurnId.turn } },
    name: "Child", parentThreadId: fixtureIdentityValues.WorkbenchThreadId.parent, profileId: "profile", profileName: "Profile",
    projectId: fixtureIdentityValues.ProjectId.project, title: "Child",
  };
  for (const pinned of [true, false]) {
    const read = WorkbenchThreadSidebarEntrySchema.parse({ ...child, pinned });
    assert.equal(read.entryKind === "subagent" && read.forwarded, pinned);
    assert.ok(!("pinned" in read));
  }
  const request = WorkbenchThreadStateRequestSchema.parse({
    method: "workbench/thread-state/pin/set", pinned: true, projectId: "project", threadId: "child",
  });
  assert.deepEqual(request, { method: "workbench/thread-state/forward/set", forwarded: true, projectId: "project", threadId: "child" });
});

test("a questionnaire exists only while its thread waits on it, wherever the entry came from", () => {
  const question = {
    itemId: "b5bf699f-ea4b-45cf-9583-7449b536ea44", requestKey: "request", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
    request: { id: "request", title: "Choose", summary: "", submitLabel: "Submit", questions: [
      { id: "choice", header: "choice", question: "Proceed?", options: [], allowOther: true, isSecret: false },
    ] },
  };
  const stored = (lifecycle: unknown) => WorkbenchThreadSidebarEntrySchema.parse({
    activityAt: 1, title: "Task", entryKind: "thread", provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    metadata: { archived: false, pinned: false, snoozed: false }, pendingQuestionnaire: question, lifecycle,
  });
  const waiting = {
    kind: "needsAttention" as const, reason: "pendingInput" as const, requestKey: "request", settled: false as const, turnId: fixtureIdentityValues.WorkbenchTurnId["turn"],
  };
  for (const reason of ["noActiveTurn", "interrupted", "providerFailed"]) {
    const lifecycle = { kind: "needsAttention", reason, settled: false, ...(reason === "noActiveTurn" ? {} : { turnId: "turn" }), ...(reason === "providerFailed" ? { error: "x" } : {}) };
    const repaired = stored(lifecycle);
    assert.deepEqual(repaired.entryKind === "thread" && [repaired.lifecycle, repaired.pendingQuestionnaire], [waiting, question], reason);
  }
  for (const lifecycle of [
    { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } },
    { kind: "completed", reason: "userCompleted", settled: false },
    { kind: "stopped", reason: "userMarkedStopped", settled: false },
  ]) {
    const repaired = stored(lifecycle);
    assert.deepEqual(repaired.entryKind === "thread" && [repaired.lifecycle.kind, repaired.pendingQuestionnaire ?? null], [lifecycle.kind, null]);
  }

  const held = stored(waiting);
  assert.ok(held.entryKind === "thread");
  assert.deepEqual(withWorkbenchThreadLifecycle(held, { ...waiting, agent: { agentStatus: "blocked" } }).pendingQuestionnaire, question);
  assert.equal(withWorkbenchThreadLifecycle(held, { kind: "completed", reason: "userCompleted", settled: false }).pendingQuestionnaire ?? null, null);
  assert.equal(withWorkbenchThreadLifecycle(held, { ...waiting, requestKey: "other" }).pendingQuestionnaire ?? null, null);
});

test("sidebar completion and pinned eligibility exclude working threads", () => {
  const question = {
    itemId: "b5bf699f-ea4b-45cf-9583-7449b536ea44", requestKey: "request", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
    request: { id: "request", title: "Choose", summary: "", submitLabel: "Submit", questions: [] },
  };
  const entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1, title: "Task", entryKind: "thread", provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    metadata: { archived: false, pinned: true, snoozed: false }, pendingQuestionnaire: question,
    lifecycle: { kind: "needsAttention", reason: "pendingInput", requestKey: "request", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], settled: false },
  };
  assert.equal(isWorkbenchSidebarThreadCompletionAvailable(entry), true);
  assert.equal(isWorkbenchSidebarThreadCompletionAvailable({ ...entry, pendingQuestionnaire: null }), false);
  assert.equal(isWorkbenchSidebarThreadCompletionAvailable({
    ...entry, pendingQuestionnaire: null,
    lifecycle: { kind: "working", reason: "acceptedIntent", agent: { agentStatus: "working", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] }, settled: false },
  }), false);
  const pin = createWorkbenchPinnedThreadSummaryEntry(entry)!;
  assert.equal(pin.entryKind === "thread" && pin.canCompleteQuestionnaire, true);
  assert.equal(isWorkbenchSidebarThreadCompletionAvailable(pin), true);
  const { canCompleteQuestionnaire: _eligibility, ...legacy } = pin as Extract<typeof pin, { entryKind: "thread" }>;
  assert.equal(isWorkbenchSidebarThreadCompletionAvailable(WorkbenchPinnedThreadSummaryEntrySchema.parse(legacy)), false);
  const completed = reduceWorkbenchThreadLifecycle(entry.lifecycle, { kind: "userCompleted" });
  assert.deepEqual(reduceWorkbenchThreadLifecycle(completed, { kind: "turnCompleted", status: "interrupted", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] }), completed);
});

test("sidebar priority follows the placement rules: idle claims block only snooze, settled rows take none", () => {
  const entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 1, title: "Task", entryKind: "thread", provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    metadata: { archived: false, pinned: false, snoozed: false },
    lifecycle: { kind: "completed", reason: "userCompleted", settled: false },
  };
  const available = (row: WorkbenchThreadSidebarEntry) =>
    WorkbenchThreadPrioritySchema.options.filter(priority => isWorkbenchThreadPriorityAvailable(row, priority));
  const arc = {
    checkpointCommit: "a".repeat(40), claimedPaths: ["owned.ts"], intentDescription: "", intentName: "arc",
    phase: "active" as const, proposals: [], updatedAt: "2026-08-23T00:00:00.000Z",
  };
  assert.deepEqual(available(entry), ["pinned", "main", "snoozed"]);
  assert.deepEqual(available({ ...entry, gitArc: arc }), ["pinned", "main"]);
  assert.deepEqual(available({ ...entry, lifecycle: { kind: "completed", reason: "userCompleted", settled: true } }), []);
  assert.deepEqual(available({ ...entry, metadata: { archived: true, pinned: false, snoozed: false } }), []);
});

test("only live claims prevent thread settlement; saved work and proposals survive it", () => {
  const resolved = {
    checkpointCommit: "a".repeat(40), claimedPaths: [] as string[], intentDescription: "", intentName: "arc",
    phase: "resolved" as const, proposals: [] as Array<{ proposalId: string; status: "proposed" | "committed" }>,
    updatedAt: "2026-08-23T00:00:00.000Z",
  };
  const active = { ...resolved, claimedPaths: ["owned.ts"], phase: "active" as const };
  assert.equal(gitArcPreventsThreadSettlement(null), false);
  assert.equal(gitArcPreventsThreadSettlement(resolved), false);
  assert.equal(gitArcPreventsThreadSettlement(active), true);
  const stashed = { ...resolved, phase: "stashed" as const, stashedPaths: ["owned.ts"] };
  assert.equal(WorkbenchGitArcLifecycleStateSchema.safeParse(stashed).success, true);
  assert.equal(WorkbenchGitArcLifecycleStateSchema.safeParse({
    ...stashed, phase: "active", claimedPaths: ["live.ts"],
  }).success, true);
  assert.equal(gitArcPreventsThreadSettlement(stashed), false);
  assert.equal(gitArcHoldsSavedWork(stashed), true);
  const dirty = { ...resolved, dirtStashes: ["perf-a"] };
  assert.equal(gitArcPreventsThreadSettlement(dirty), false);
  assert.equal(gitArcHoldsSavedWork(dirty), true);
  assert.equal(gitArcHoldsSavedWork(resolved), false);
  const pending = { ...resolved, proposals: [{ proposalId: "pending", status: "proposed" as const }] };
  const accepted = { ...resolved, proposals: [{ proposalId: "accepted", status: "committed" as const }] };
  assert.equal(gitArcPreventsThreadSettlement(pending), false);
  assert.equal(gitArcPreventsThreadSettlement(accepted), false);
});

test("whole legacy arc members read as member refs, and readers that predate refs repair them away without discarding", () => {
  const arc = {
    checkpointCommit: "a".repeat(40), claimedPaths: ["owned.ts"], intentDescription: "", intentName: "arc",
    phase: "active" as const, proposals: [{ proposalId: "pending", status: "proposed" as const }], updatedAt: "2026-08-23T00:00:00.000Z",
  };
  const ref = {
    checkpointCommit: "b".repeat(40), intentDescription: "", intentName: "arc", phase: "active" as const, repoRoot: "C:/repo",
    rootId: "root", rootIds: ["root"], threadId: "thread", updatedAt: "2026-08-23T00:00:00.000Z",
  };
  const legacy = { ...arc, members: [{ ...ref, harness: "codex", claimedPaths: ["owned.ts"], stashedPaths: [], proposals: arc.proposals }] };
  const read = WorkbenchGitArcLifecycleStateSchema.parse(legacy);
  assert.deepEqual(read, { ...arc, stashedPaths: [], memberRefs: [ref] });
  // An older reader's arc schema: strict, with optional whole members and no member refs.
  const olderReader = z.object({
    checkpointCommit: z.string(), claimedPaths: z.array(z.string()), intentDescription: z.string(), intentName: z.string(),
    members: z.array(z.json()).min(1).optional(), phase: z.literal("active"), proposals: z.array(z.json()), updatedAt: z.string(),
  }).strict();
  const older = conformToZodSchema(olderReader, read);
  assert.ok(older.success);
  assert.deepEqual(older.discardedPaths, []);
  assert.deepEqual(older.data, arc);
});

test("current Git arc schemas reject retired reload scopes", () => {
  const lifecycle = {
    checkpointCommit: "a".repeat(40),
    claimedPaths: ["webapp"],
    intentDescription: "",
    intentName: "work",
    phase: "active",
    proposals: [],
    reloadScopes: ["server:core"],
    updatedAt: "2026-09-02T00:00:00.000Z",
  };
  const plan = {
    checkpointCommit: "a".repeat(40),
    intentDescription: "",
    intentName: "work",
    reloadScopes: ["server:core"],
    scopePaths: ["webapp"],
    updatedAt: "2026-09-02T00:00:00.000Z",
  };
  assert.equal(WorkbenchGitArcLifecycleStateSchema.safeParse(lifecycle).success, false);
  assert.equal(WorkbenchGitArcPlanStateSchema.safeParse(plan).success, false);
});

test("settlement is available only for unsettled terminal rows without Git blockers", () => {
  const completed = {
    activityAt: 1,
    entryKind: "thread",
    provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["thread"],
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "Thread",
  } satisfies Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>;
  const activeArc = {
    checkpointCommit: "a".repeat(40), claimedPaths: ["owned.ts"], intentDescription: "", intentName: "arc",
    phase: "active" as const, proposals: [], updatedAt: "2026-08-23T00:00:00.000Z",
  };
  assert.equal(isWorkbenchThreadSettlementAvailable(completed), true);
  assert.equal(isWorkbenchThreadSettlementAvailable({ ...completed, lifecycle: { kind: "stopped", reason: "userMarkedStopped", settled: false } }), true);
  assert.equal(isWorkbenchThreadSettlementAvailable({ ...completed, lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false } }), false);
  assert.equal(isWorkbenchThreadSettlementAvailable({ ...completed, lifecycle: { ...completed.lifecycle, settled: true } }), false);
  assert.equal(isWorkbenchThreadSettlementAvailable({ ...completed, gitArc: activeArc }), false);
  assert.equal(isWorkbenchThreadSettlementAvailable({ ...completed, gitArc: { ...activeArc, claimedPaths: [], phase: "resolved", proposals: [{ proposalId: "proposal", status: "proposed" as const }] } }), true);
});

test("project placement includes settled work and drafts until they are archived", () => {
  const settled = {
    activityAt: 1, entryKind: "thread",
    provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId.thread,
    lifecycle: { kind: "completed", reason: "providerInactive", settled: true },
    metadata: { archived: false, pinned: false, snoozed: false }, title: "Settled",
  } satisfies Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>;
  const draft = {
    activityAt: 2, entryKind: "draft",
    draft: {
      attachments: [], clientUpdatedAt: 2, composerSettings: { agentPath: null,
        harness: "codex", model: "", reasoningEffort: null, serviceTier: null }, createdAt: 2,
      draftId: fixtureIdentityValues.DraftId.draft, profileId: null,
      projectId: fixtureIdentityValues.ProjectId.project, prompt: "Draft", updatedAt: 2,
    },
    metadata: { archived: false, pinned: false, snoozed: false }, title: "Draft",
  } satisfies Extract<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>;
  assert.equal(hasUnarchivedSidebarWork([settled]), true);
  assert.equal(hasUnarchivedSidebarWork([draft]), true);
  assert.equal(hasUnarchivedSidebarWork([{ ...settled, metadata: { ...settled.metadata, archived: true } }]), false);
  assert.equal(hasUnarchivedSidebarWork([]), false);
});

test("thread state mutation results preserve explicit rejection", () => {
  assert.deepEqual(WorkbenchThreadStateMutationResultSchema.parse({ accepted: false, revision: 4 }), { accepted: false, revision: 4 });
});

test("provider timestamps normalize seconds without double-converting milliseconds", () => {
  assert.equal(normalizeWorkbenchTimestampMs(1_723_456_789), 1_723_456_789_000);
  assert.equal(normalizeWorkbenchTimestampMs(1_723_456_789_123), 1_723_456_789_123);
});

test("draft threshold follows prompt text; title is the rename, else the prompt's first line", () => {
  assert.equal(countDraftPromptTokens(" one  two\nthree "), 3);
  assert.equal(countDraftPromptTokens("   "), 0);
  assert.equal(createDraftTitle({ prompt: "\n  First   line \nsecond" }), "First line");
  assert.equal(createDraftTitle({ prompt: "\n  First   line \nsecond", title: null }), "First line");
  assert.equal(createDraftTitle({ prompt: "First line", title: "Login bug" }), "Login bug");
});

test("thread titles ignore identifier-shaped provider names and prefer the first user preview", () => {
  const id = "123e4567-e89b-42d3-a456-426614174000";
  assert.equal(resolveWorkbenchThreadTitle({ id, name: id, preview: "  First user message\nsecond line" }), "First user message");
  assert.equal(resolveWorkbenchThreadTitle({ id, name: "New thread", preview: "First user message" }), "First user message");
  assert.equal(resolveWorkbenchThreadTitle({ id, name: "Useful title", preview: "First user message" }), "Useful title");
  assert.equal(resolveWorkbenchThreadTitle({ id, name: "550e8400-e29b-41d4-a716-446655440000", preview: "" }), "New thread");
});

test("strict lifecycle rejects impossible combinations", () => {
  assert.equal(WorkbenchThreadLifecycleSchema.safeParse({ kind: "working", reason: "acceptedIntent", settled: true, agent: { agentStatus: "working", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("t") } }).success, false);
  assert.equal(WorkbenchThreadLifecycleSchema.safeParse({ kind: "needsAttention", reason: "pendingInput", settled: false, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("t") }).success, false);
  assert.equal(WorkbenchThreadLifecycleSchema.safeParse({ kind: "stopped", reason: "providerInterrupted", settled: false }).success, false);
  assert.equal(WorkbenchThreadLifecycleSchema.safeParse({ kind: "needsAttention", reason: "interrupted", settled: false }).success, false);
  assert.equal(WorkbenchThreadLifecycleSchema.safeParse({ kind: "completed", reason: "providerInactive", settled: false }).success, true);
});

test("legacy provider-interrupted stops read as interrupts", () => {
  const turnId = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("t");
  assert.deepEqual(
    WorkbenchThreadLifecycleSchema.parse({ kind: "stopped", reason: "providerInterrupted", settled: false, turnId }),
    { kind: "needsAttention", reason: "interrupted", settled: false, turnId },
  );
  assert.deepEqual(
    WorkbenchThreadLifecycleSchema.parse({ kind: "stopped", reason: "providerInterrupted", settled: true, turnId }),
    { kind: "completed", reason: "userCompleted", settled: true },
  );
});

test("manual status request accepts exactly the three radio statuses", () => {
  const request = { threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"), method: "workbench/thread-state/status/set", projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project") };
  for (const status of ["needsAttention", "completed", "stopped"]) {
    assert.equal(WorkbenchThreadStateRequestSchema.safeParse({ ...request, status }).success, true);
  }
  assert.equal(WorkbenchThreadStateRequestSchema.safeParse({ ...request, status: "working" }).success, false);
  assert.equal(WorkbenchThreadStateRequestSchema.safeParse({ ...request, status: "idle" }).success, false);
});

test("snoozed draft grouping takes precedence over its retained pin", () => {
  const draftId = fixtureIdentitySchemas.DraftIdSchema.parse("00000000-0000-4000-8000-000000000001");
  const entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> = {
    activityAt: 1,
    draft: {
      attachments: [], clientUpdatedAt: 1, composerSettings: { agentPath: null, harness: "codex", model: "", reasoningEffort: null, serviceTier: null }, createdAt: 1,
      draftId, profileId: null, projectId: fixtureIdentityValues.ProjectId["project"], prompt: "Pinned draft", updatedAt: 1,
    },
    entryKind: "draft",
    metadata: { archived: false, pinned: true, snoozed: true },
    title: "Pinned draft",
  };
  assert.equal(getThreadSidebarGroup(entry), "snoozed");
  assert.equal(entry.metadata.pinned, true);
});

test("legacy draft settings conform from reload-compatible flattened fields", () => {
  const draft = WorkbenchThreadDraftSchema.parse({
    agent: "legacy-agent.md",
    attachments: [],
    clientUpdatedAt: 2,
    composerSettings: {},
    createdAt: 1,
    draftId: fixtureIdentitySchemas.DraftIdSchema.parse("00000000-0000-4000-8000-000000000002"),
    harness: "codex",
    model: "legacy-model",
    profileId: "legacy-profile",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    prompt: "Legacy draft",
    reasoningEffort: "high",
    serviceTier: "fast",
    updatedAt: 2,
  });
  assert.deepEqual(draft.composerSettings, {
    agentPath: "legacy-agent.md",
    harness: "codex",
    model: "legacy-model",
    reasoningEffort: "high",
    serviceTier: "fast",
  });
});

test("durable questionnaire state accepts proper questions and rejects approvals", () => {
  const request = {
    id: "request",
    questions: [{ allowOther: false, header: "Route", id: "route", isSecret: false, options: [{ description: "Continue", label: "Approve" }], question: "Continue?" }],
    submitLabel: "Send",
    summary: "Choose a route",
    title: "Questionnaire",
  };
  const pending = { itemId: "item", request, requestKey: "request-key", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") };
  assert.equal(WorkbenchDurableQuestionnaireSchema.safeParse(pending).success, true);
  assert.equal(WorkbenchDurableQuestionnaireSchema.safeParse({
    ...pending,
    request: {
      ...request,
      questions: [{ ...request.questions[0], options: [] }],
    },
  }).success, true);
  assert.equal(WorkbenchDurableQuestionnaireSchema.safeParse({ ...pending, request: { ...request, approval: {} } }).success, false);

  assert.equal(WorkbenchThreadStateRequestSchema.safeParse({
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    method: "workbench/thread-state/stop",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    requestKey: "request-key",
  }).success, true);
  assert.equal(WorkbenchThreadStateRequestSchema.safeParse({
    threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    method: "workbench/thread-state/stop",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    requestKey: "",
  }).success, false);
});

test("plan intersections classify active and planned siblings while stabilizing irrelevant snapshots", () => {
  const thread = (
    threadId: string,
    lifecycle: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>["lifecycle"],
    claimedPaths: string[] = [],
  ): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> => ({
    activityAt: 10,
    entryKind: "thread",
    gitArc: claimedPaths.length ? {
      checkpointCommit: "a".repeat(40), claimedPaths, intentDescription: "", intentName: threadId,
      phase: "active", proposals: [], updatedAt: "2026-08-20T00:00:00.000Z",
    } : null,
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle,
    metadata: { archived: false, pinned: false, snoozed: false },
    title: threadId,
  });
  const owner = {
    ...thread("owner", { kind: "completed", reason: "providerInactive", settled: false }),
    gitArcPlan: {
      checkpointCommit: "b".repeat(40), intentDescription: "", intentName: "plan",
      scopePaths: ["src/feature"], updatedAt: "2026-08-21T00:00:00.000Z",
    },
  };
  const attention = thread("attention", { kind: "needsAttention", reason: "noActiveTurn", settled: false }, ["src/feature/card.tsx"]);
  const pendingAttention = thread("pending-attention", { kind: "needsAttention", reason: "noActiveTurn", settled: false });
  const resolvedAttention = {
    ...thread("resolved-attention", { kind: "needsAttention", reason: "noActiveTurn", settled: false }),
    gitArc: {
      checkpointCommit: "c".repeat(40), claimedPaths: [], intentDescription: "", intentName: "resolved-attention",
      phase: "resolved" as const, proposals: [], updatedAt: "2026-08-20T00:00:00.000Z",
    },
  };
  const completed = thread("completed", { kind: "completed", reason: "providerInactive", settled: false }, ["src/feature"]);
  const working = thread("working", { agent: { agentStatus: "working", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] }, kind: "working", reason: "acceptedIntent", settled: false }, ["src"]);
  const settled = thread("settled", { kind: "completed", reason: "providerInactive", settled: true }, ["src/feature/deep/file.ts"]);
  const unrelated = thread("unrelated", { kind: "completed", reason: "providerInactive", settled: false }, ["docs"]);
  const planned = {
    ...thread("planned", { kind: "completed", reason: "providerInactive", settled: false }),
    gitArcPlan: {
      checkpointCommit: "d".repeat(40), intentDescription: "", intentName: "planned",
      scopePaths: ["src/feature/planned.ts"], updatedAt: "2026-08-21T00:00:00.000Z",
    },
  };
  const unrelatedPlan = {
    ...thread("unrelated-plan", { kind: "completed", reason: "providerInactive", settled: false }),
    gitArcPlan: {
      checkpointCommit: "e".repeat(40), intentDescription: "", intentName: "unrelated",
      scopePaths: ["docs"], updatedAt: "2026-08-21T00:00:00.000Z",
    },
  };
  const snoozedAttention = {
    ...thread("snoozed-attention", { kind: "needsAttention", reason: "noActiveTurn", settled: false }),
    metadata: { archived: false as const, pinned: false, snoozed: true },
  };
  const child: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> = {
    activityAt: 10, createdAt: 1, cwd: "C:/repo", directSubagentIndex: 0, entryKind: "subagent",
    gitArc: working.gitArc, provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["child"], lifecycle: working.lifecycle,
    name: "child", parentThreadId: fixtureIdentityValues.WorkbenchThreadId["owner"], forwarded: false, profileId: "default", profileName: "Default",
    projectId: fixtureIdentityValues.ProjectId["project"], title: "child", updatedAt: 10,
  };
  const entries = [owner, settled, working, pendingAttention, completed, attention, unrelated, planned, unrelatedPlan, resolvedAttention, snoozedAttention, child];
  assert.equal(getThreadSidebarGroup(attention), "main");
  assert.equal(getThreadSidebarGroup(pendingAttention), "main");
  assert.equal(getThreadSidebarGroup(resolvedAttention), "main");
  assert.equal(getThreadSidebarGroup(snoozedAttention), "snoozed");
  const grouped = groupWorkbenchThreadSidebarEntries(entries);
  assert.deepEqual(grouped.mainEntries.map((entry) => entry.title), ["owner", "working", "pending-attention", "completed", "attention", "unrelated", "planned", "unrelated-plan", "resolved-attention"]);
  assert.deepEqual(grouped.snoozedEntries.map((entry) => entry.title), ["snoozed-attention"]);
  assert.deepEqual(grouped.settledEntries.map((entry) => entry.title), ["settled"]);
  assert.deepEqual(getWorkbenchThreadClaimIntersections([owner], owner.threadId, "plan"), {
    activeEntries: [],
    hasScope: true,
    plannedEntries: [],
  });
  const intersections = getWorkbenchThreadClaimIntersections(entries, owner.threadId, "plan");
  assert.deepEqual(intersections.activeEntries.map(({ entry }) => entry.title), ["working", "completed", "attention", "settled"]);
  assert.deepEqual(intersections.activeEntries.map(({ paths }) => paths), [
    ["src/feature"], ["src/feature"], ["src/feature/card.tsx"], ["src/feature/deep/file.ts"],
  ]);
  assert.deepEqual(intersections.plannedEntries.map(({ entry, paths }) => [entry.title, paths]), [["planned", ["src/feature/planned.ts"]]]);
  const duplicateMatches = getWorkbenchThreadClaimIntersections([
    { ...owner, gitArcPlan: { ...owner.gitArcPlan, scopePaths: ["src/feature", "src/feature/card.tsx"] } },
    { ...attention, gitArc: { ...attention.gitArc!, claimedPaths: ["src/feature/card.tsx", "docs/unrelated.ts"] } },
  ], owner.threadId, "plan");
  assert.deepEqual(duplicateMatches.activeEntries.map(({ paths }) => paths), [["src/feature/card.tsx"]]);
  assert.equal(getWorkbenchThreadClaimIntersections(entries, fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("missing"), "plan").hasScope, false);
});

test("stashed claim intersections use retained paths rather than a pending plan", () => {
  const owner: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 10,
    entryKind: "thread" as const,
    gitArc: {
      checkpointCommit: "a".repeat(40), claimedPaths: [], intentDescription: "", intentName: "stash",
      phase: "stashed" as const, proposals: [], stashedPaths: ["src/feature"], updatedAt: "2026-08-20",
    },
    gitArcPlan: {
      checkpointCommit: "b".repeat(40), intentDescription: "", intentName: "plan",
      scopePaths: ["docs"], updatedAt: "2026-08-20",
    },
    provider: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("stashed"),
    lifecycle: { kind: "completed" as const, reason: "providerInactive" as const, settled: false },
    metadata: { archived: false, pinned: false, snoozed: false },
    title: "stashed",
  };
  const sibling = (threadId: string, paths: string[]): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> => ({
    ...owner,
    gitArc: {
      checkpointCommit: "c".repeat(40), claimedPaths: paths, intentDescription: "", intentName: "active",
      phase: "active" as const, proposals: [], updatedAt: "2026-08-20",
    },
    gitArcPlan: null,
    provider: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    title: threadId,
  });
  const entries = [owner, sibling("blocking", ["src/feature/card.tsx"]), sibling("unrelated", ["docs"])];
  const stashed = getWorkbenchThreadClaimIntersections(entries, owner.threadId, "stashed");
  assert.deepEqual(stashed.activeEntries.map(({ entry, paths }) => [entry.title, paths]), [["blocking", ["src/feature/card.tsx"]]]);
  assert.deepEqual(stashed.plannedEntries, []);
  assert.deepEqual(getWorkbenchThreadClaimIntersections(entries, owner.threadId, "plan").activeEntries.map(({ entry }) => entry.title), ["unrelated"]);
  assert.deepEqual(getWorkbenchThreadClaimIntersections([owner], owner.threadId, "stashed").activeEntries, []);
  const mixed = {
    ...owner,
    gitArc: WorkbenchGitArcLifecycleStateSchema.parse({
      ...owner.gitArc, phase: "active", claimedPaths: ["live.ts"],
    }),
  };
  assert.deepEqual(getWorkbenchThreadClaimIntersections(
    [mixed, ...entries.slice(1)], owner.threadId, "stashed",
  ).activeEntries.map(({ entry }) => entry.title), ["blocking"]);
});

test("a thread observation names intersecting threads by identity with their overlapping paths", () => {
  const arc = (paths: string[]) => ({
    checkpointCommit: "c".repeat(40), claimedPaths: paths, intentDescription: "", intentName: "active",
    phase: "active" as const, proposals: [], updatedAt: "2026-08-20",
  });
  const thread = (threadId: string, paths: string[], scopePaths: string[] = []): Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> => ({
    activityAt: 10, entryKind: "thread", gitArc: paths.length ? arc(paths) : null,
    gitArcPlan: scopePaths.length ? { checkpointCommit: "d".repeat(40), intentDescription: "", intentName: "plan", scopePaths, updatedAt: "2026-08-20" } : null,
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle: { kind: "completed", reason: "providerInactive", settled: false },
    metadata: { archived: false, pinned: false, snoozed: false }, title: threadId,
  });
  const owner = thread("owner", ["src/own.ts"], ["src/feature"]);
  const { metadata: _metadata, ...common } = thread("child", ["src/child.ts"]);
  const child: WorkbenchThreadSidebarEntry = {
    ...common, entryKind: "subagent", createdAt: 1, updatedAt: 1, cwd: "C:/repo", directSubagentIndex: 0, name: "child",
    parentThreadId: owner.threadId, forwarded: false, profileId: "worker", profileName: "Worker",
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
  };
  const intersections = projectWorkbenchThreadClaimIntersections([owner, child, thread("blocking", ["src/feature/card.tsx"])], owner.threadId);
  assert.deepEqual(intersections.plan, { active: [{ threadId: "blocking", paths: ["src/feature/card.tsx"] }], planned: [] });
  assert.equal(intersections.stashed, null, "a thread without a stash has no stash scope");
  assert.deepEqual(projectWorkbenchThreadClaimIntersections([owner], fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("missing")), { plan: null, stashed: null });
});

test("lifecycle parsing preserves canonical attention variants and normalizes legacy reasons", () => {
  assert.deepEqual(WorkbenchThreadLifecycleSchema.parse({ kind: "needsAttention", reason: "noActiveTurn", settled: false }), {
    kind: "needsAttention", reason: "noActiveTurn", settled: false,
  });
  assert.deepEqual(WorkbenchThreadLifecycleSchema.parse({ kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }), {
    kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
  });
  assert.deepEqual(
    WorkbenchThreadLifecycleSchema.parse({ agent: { agentStatus: "blocked", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }, kind: "needsAttention", reason: "agentBlocked", settled: false }),
    { agent: { agentStatus: "blocked", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }, kind: "needsAttention", reason: "agentBlocked", settled: false },
  );
  for (const lifecycle of [
    { agent: { agentStatus: "working", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }, kind: "needsAttention", reason: "turnEnded", settled: false },
    { kind: "needsAttention", reason: "restartRecoveryFailed", settled: false },
    { kind: "needsAttention", reason: "providerSystemError", settled: false },
  ]) {
    assert.deepEqual(WorkbenchThreadLifecycleSchema.parse(lifecycle), { kind: "needsAttention", reason: "noActiveTurn", settled: false });
  }
  assert.deepEqual(WorkbenchThreadLifecycleSchema.parse({ kind: "completed", reason: "providerInactive", settled: true }), {
    kind: "completed", reason: "providerInactive", settled: true,
  });
});

test("a failed turn holds its provider error as the thread error until the thread continues", () => {
  const turnId = fixtureIdentityValues.WorkbenchTurnId["new"];
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId });
  const failed = reduceWorkbenchThreadLifecycle(working, { kind: "turnCompleted", status: "failed", turnId, error: "  Model at capacity.  " });
  assert.deepEqual(failed, { kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "Model at capacity." });
  assert.deepEqual(WorkbenchThreadLifecycleSchema.parse(failed), failed);
  assert.equal(reduceWorkbenchThreadLifecycle(working, { kind: "turnCompleted", status: "failed", turnId }).reason, "providerFailed");

  // Auto resume's time belongs to the failed turn it was attributed for; any continuation drops it with the lifecycle.
  const armed = reduceWorkbenchThreadLifecycle(failed, { kind: "autoResumeScheduled", turnId, resume: 5_000 });
  assert.deepEqual(armed, { ...failed, resumeAt: 5_000 });
  assert.equal(getWorkbenchAutoResumeCause(armed), "usageLimit");
  assert.equal(getWorkbenchAutoResumeCause(failed), null);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(armed, { kind: "autoResumeScheduled", turnId, resume: null }), failed);
  // Waiting for reachability replaces a promised time, and either arm is the one cause the lifecycle reports.
  const reconnecting = reduceWorkbenchThreadLifecycle(armed, { kind: "autoResumeScheduled", turnId, resume: "whenReachable" });
  assert.deepEqual(reconnecting, { ...failed, resumeWhenReachable: true });
  assert.deepEqual(WorkbenchThreadLifecycleSchema.parse(reconnecting), reconnecting);
  assert.equal(getWorkbenchAutoResumeCause(reconnecting), "transient");
  assert.deepEqual(reduceWorkbenchThreadLifecycle(reconnecting, { kind: "autoResumeScheduled", turnId, resume: null }), failed);
  const otherTurn = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("other-turn");
  assert.deepEqual(reduceWorkbenchThreadLifecycle(armed, { kind: "autoResumeScheduled", turnId: otherTurn, resume: 9_000 }), armed);
  assert.equal(reduceWorkbenchThreadLifecycle(armed, { kind: "acceptedIntent", turnId: otherTurn }).kind, "working");
  assert.equal(getWorkbenchAutoResumeCause(reduceWorkbenchThreadLifecycle(armed, { kind: "userStopped" })), null);
  assert.equal(getWorkbenchAutoResumeCause({ kind: "needsAttention", reason: "interrupted", settled: false, turnId }), "interrupted");
  assert.equal(getWorkbenchAutoResumeCause({ kind: "needsAttention", reason: "pendingInput", requestKey: "key", settled: false, turnId }), null);
  assert.equal(reduceWorkbenchThreadLifecycle(failed, { kind: "turnCompleted", status: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["old"] }), failed);
  for (const event of [
    { kind: "acceptedIntent", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] },
    { kind: "userInputDelivered", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] },
    { kind: "providerTurnActive", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] },
  ] as const) {
    assert.equal(reduceWorkbenchThreadLifecycle(failed, event).kind, "working");
  }
  for (const entryKind of ["thread", "subagent"] as const) {
    assert.deepEqual(reduceWorkbenchThreadLifecycle(failed, { kind: "settle", entryKind }), { kind: "completed", reason: "userCompleted", settled: true });
  }
});

test("sidebar agent status stays working until its matching turn completes", () => {
  const turnId = fixtureIdentityValues.WorkbenchTurnId["new"];
  for (const status of ["completed", "blocked"] as const) {
    const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId });
    const marked = reduceWorkbenchThreadLifecycle(working, { kind: "agentStatus", status, turnId });
    assert.equal(marked.kind, "working");
    assert.deepEqual(WorkbenchThreadLifecycleSchema.parse(marked), marked);
    assert.equal("agent" in marked && marked.agent?.agentStatus, status);
    assert.deepEqual(reduceWorkbenchThreadLifecycle(marked, { kind: "providerTurnActive", turnId }), marked);
    assert.deepEqual(reduceWorkbenchThreadLifecycle(marked, {
      kind: "turnCompleted", status: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["old"],
    }), marked);
    const ended = reduceWorkbenchThreadLifecycle(marked, { kind: "turnCompleted", status: "completed", turnId });
    assert.equal(ended.kind, status === "completed" ? "completed" : "needsAttention");
    assert.equal(ended.reason, status === "completed" ? "agentCompleted" : "agentBlocked");
    assert.equal(reduceWorkbenchThreadLifecycle(marked, { kind: "turnCompleted", status: "failed", turnId }).reason, "providerFailed");
    assert.equal(reduceWorkbenchThreadLifecycle(marked, { kind: "turnCompleted", status: "interrupted", turnId }).reason, "interrupted");
    const stopped = reduceWorkbenchThreadLifecycle(marked, { kind: "userStopped" });
    assert.equal(reduceWorkbenchThreadLifecycle(stopped, { kind: "turnCompleted", status: "completed", turnId }), stopped);
    const reset = reduceWorkbenchThreadLifecycle(marked, { kind: "userInputDelivered", turnId });
    assert.equal("agent" in reset && reset.agent?.agentStatus, "working");
  }
});

test("a status reported in a live turn survives that turn's late acceptance and completes it", () => {
  const previous = fixtureIdentityValues.WorkbenchTurnId["old"];
  const live = fixtureIdentityValues.WorkbenchTurnId["new"];
  const turnEnd = { kind: "turnCompleted" as const, status: "completed" as const, turnId: live };
  const priorEnds = [
    reduceWorkbenchThreadLifecycle(reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId: previous }),
      { kind: "turnCompleted", status: "interrupted", turnId: previous }),
    reduceWorkbenchThreadLifecycle(
      reduceWorkbenchThreadLifecycle(reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId: previous }),
        { kind: "agentStatus", status: "completed", turnId: previous }),
      { kind: "turnCompleted", status: "completed", turnId: previous }),
    reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId: previous }),
  ];
  for (const prior of priorEnds) {
    const marked = reduceWorkbenchThreadLifecycle(prior, { kind: "agentStatus", status: "completed", turnId: live });
    assert.equal(getWorkbenchLifecycleTurnId(marked), live);
    const accepted = reduceWorkbenchThreadLifecycle(marked, { kind: "acceptedIntent", turnId: live });
    assert.deepEqual(accepted, marked, "re-accepting the live turn keeps the status its agent reported");
    assert.equal(reduceWorkbenchThreadLifecycle(accepted, turnEnd).kind, "completed");
  }
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId: live });
  const marked = reduceWorkbenchThreadLifecycle(working, { kind: "agentStatus", status: "completed", turnId: live });
  const next = reduceWorkbenchThreadLifecycle(marked, { kind: "acceptedIntent", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] });
  assert.equal("agent" in next && next.agent?.agentStatus, "working", "a new turn still starts working");
  const steered = reduceWorkbenchThreadLifecycle(marked, { kind: "userInputDelivered", turnId: live });
  assert.equal("agent" in steered && steered.agent?.agentStatus, "working", "a user steer still reopens the turn");
  for (const userOwned of [
    reduceWorkbenchThreadLifecycle(working, { kind: "userStopped" }),
    reduceWorkbenchThreadLifecycle(working, { kind: "userCompleted" }),
  ]) {
    assert.equal(reduceWorkbenchThreadLifecycle(userOwned, { kind: "agentStatus", status: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] }), userOwned);
  }
});

test("subagent status waits for turn end and exact-turn stop and settlement preserve lifecycle", () => {
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId: fixtureIdentityValues.WorkbenchTurnId["new"] });
  assert.equal(reduceWorkbenchThreadLifecycle(working, { kind: "turnCompleted", status: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["old"] }, "subagent"), working);
  const turnEnd = { kind: "turnCompleted" as const, status: "completed" as const, turnId: fixtureIdentityValues.WorkbenchTurnId["new"] };
  const marked = (status: "completed" | "blocked") => reduceWorkbenchThreadLifecycle(working, { kind: "agentStatus", status, turnId: fixtureIdentityValues.WorkbenchTurnId["new"] }, "subagent");
  assert.equal(marked("completed").kind, "working");
  assert.equal(marked("blocked").kind, "working");
  const completed = reduceWorkbenchThreadLifecycle(marked("completed"), turnEnd, "subagent");
  assert.equal(completed.kind, "completed");
  assert.deepEqual(reduceWorkbenchThreadLifecycle(working, turnEnd, "subagent"), completed, "an unmarked subagent turn still completes");
  assert.deepEqual(reduceWorkbenchThreadLifecycle(working, turnEnd), { kind: "needsAttention", reason: "noActiveTurn", settled: false }, "an unmarked sidebar turn does not");
  assert.equal(reduceWorkbenchThreadLifecycle(marked("completed"), { ...turnEnd, status: "interrupted" }, "subagent").kind, "needsAttention");
  const blocked = reduceWorkbenchThreadLifecycle(marked("blocked"), turnEnd, "subagent");
  assert.deepEqual(blocked, {
    agent: { agentStatus: "blocked", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("new") },
    kind: "needsAttention",
    reason: "agentBlocked",
    settled: false,
  });
  assert.equal(reduceWorkbenchThreadLifecycle(blocked, turnEnd, "subagent"), blocked);
  const settled = reduceWorkbenchThreadLifecycle(completed, { kind: "settle", entryKind: "subagent" });
  assert.equal(settled.settled, true);
  assert.equal(reduceWorkbenchThreadLifecycle(settled, turnEnd, "subagent"), settled);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(settled, { kind: "restore" }), completed);
  const interrupted = reduceWorkbenchThreadLifecycle(working, { kind: "turnCompleted", status: "interrupted", turnId: fixtureIdentityValues.WorkbenchTurnId["new"] });
  assert.deepEqual(interrupted, { kind: "needsAttention", reason: "interrupted", settled: false, turnId: fixtureIdentityValues.WorkbenchTurnId["new"] });
  assert.equal(isWorkbenchThreadStatusProviderOwned(interrupted), false);
  for (const entryKind of ["thread", "subagent"] as const) {
    assert.deepEqual(reduceWorkbenchThreadLifecycle(interrupted, { kind: "settle", entryKind }), { kind: "completed", reason: "userCompleted", settled: true });
  }
  // A stop marks the thread stopped before the provider's interrupt event can land.
  const stoppedWhileWorking = reduceWorkbenchThreadLifecycle(working, { kind: "userStopped" });
  assert.equal(reduceWorkbenchThreadLifecycle(stoppedWhileWorking, { kind: "turnCompleted", status: "interrupted", turnId: fixtureIdentityValues.WorkbenchTurnId["new"] }), stoppedWhileWorking);
  for (const lifecycle of [reduceWorkbenchThreadLifecycle(completed, { kind: "userStopped" })]) {
    const settledStop = reduceWorkbenchThreadLifecycle(lifecycle, { kind: "settle", entryKind: "thread" });
    assert.deepEqual(settledStop, { ...lifecycle, settled: true });
    assert.deepEqual(reduceWorkbenchThreadLifecycle(settledStop, { kind: "settle", entryKind: "thread" }), settledStop);
    assert.deepEqual(reduceWorkbenchThreadLifecycle(settledStop, { kind: "restore" }), lifecycle);
    const settledSubagent = reduceWorkbenchThreadLifecycle(lifecycle, { kind: "settle", entryKind: "subagent" });
    assert.deepEqual(settledSubagent, {
      ...("agent" in lifecycle && lifecycle.agent ? { agent: lifecycle.agent } : {}),
      kind: "completed", reason: "userCompleted", settled: true,
    });
  }
  const attention = reduceWorkbenchThreadLifecycle(completed, { kind: "userNeedsAttention" });
  assert.equal(isWorkbenchThreadStatusProviderOwned(attention), false);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(attention, { kind: "settle", entryKind: "thread" }), {
    kind: "completed",
    reason: "userCompleted",
    settled: true,
  });
  assert.equal(reduceWorkbenchThreadLifecycle(working, { kind: "restore" }), working);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(completed, { kind: "userNeedsAttention" }), {
    kind: "needsAttention", reason: "noActiveTurn", settled: false,
  });
  assert.deepEqual(reduceWorkbenchThreadLifecycle(completed, { kind: "userStopped" }), {
    agent: { agentStatus: "completed", turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("new") }, kind: "stopped", reason: "userMarkedStopped", settled: false,
  });
  assert.deepEqual(reduceWorkbenchThreadLifecycle(interrupted, { kind: "userCompleted" }), {
    kind: "completed", reason: "userCompleted", settled: false,
  });
  const pendingInput = reduceWorkbenchThreadLifecycle(working, { kind: "pendingInput", requestKey: "request", turnId: fixtureIdentityValues.WorkbenchTurnId["new"] });
  assert.equal(isWorkbenchThreadStatusProviderOwned(pendingInput), true);
  assert.deepEqual(
    reduceWorkbenchThreadLifecycle(pendingInput, { kind: "acceptedIntent", turnId: fixtureIdentityValues.WorkbenchTurnId["new"] }),
    working,
  );
  assert.equal(reduceWorkbenchThreadLifecycle(pendingInput, { kind: "settle", entryKind: "thread" }), pendingInput);
  assert.equal(reduceWorkbenchThreadLifecycle(pendingInput, { kind: "userNeedsAttention" }), pendingInput);
});

test("a held agent message makes completed work need attention and leaves every other lifecycle alone", () => {
  const turnId = fixtureIdentityValues.WorkbenchTurnId["new"];
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId });
  const completed = reduceWorkbenchThreadLifecycle(
    reduceWorkbenchThreadLifecycle(working, { kind: "agentStatus", status: "completed", turnId }),
    { kind: "turnCompleted", status: "completed", turnId },
  );
  assert.equal(completed.kind, "completed");
  const attention = { kind: "needsAttention", reason: "noActiveTurn", settled: false };
  assert.deepEqual(reduceWorkbenchThreadLifecycle(completed, { kind: "agentMessageHeld" }), attention);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(reduceWorkbenchThreadLifecycle(completed, { kind: "settle", entryKind: "thread" }),
    { kind: "agentMessageHeld" }), attention, "a settled thread comes back as an ordinary message would bring it back");
  const stopped = reduceWorkbenchThreadLifecycle(completed, { kind: "userStopped" });
  const interrupted = reduceWorkbenchThreadLifecycle(working, { kind: "turnCompleted", status: "interrupted", turnId });
  for (const kept of [stopped, interrupted, working]) {
    assert.equal(reduceWorkbenchThreadLifecycle(kept, { kind: "agentMessageHeld" }), kept);
  }
});

test("delivered user input reactivates provider-owned terminal state without overriding user-owned state", () => {
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] });
  const ended = (status: "completed" | "blocked") => reduceWorkbenchThreadLifecycle(
    reduceWorkbenchThreadLifecycle(working, { kind: "agentStatus", status, turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] }, "subagent"),
    { kind: "turnCompleted", status: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] }, "subagent",
  );
  const completed = ended("completed");
  const blocked = ended("blocked");
  const delivered = { kind: "userInputDelivered" as const, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("delivered-turn") };
  const reactivated = {
    agent: { agentStatus: "working" as const, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("delivered-turn") },
    kind: "working" as const,
    reason: "acceptedIntent" as const,
    settled: false as const,
  };

  assert.deepEqual(reduceWorkbenchThreadLifecycle(completed, delivered), reactivated);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(blocked, delivered), reactivated);
  assert.deepEqual(reduceWorkbenchThreadLifecycle({ kind: "completed", reason: "providerInactive", settled: true }, delivered), reactivated);

  const userCompleted = reduceWorkbenchThreadLifecycle(completed, { kind: "userCompleted" });
  const interrupted = reduceWorkbenchThreadLifecycle(working, { kind: "turnCompleted", status: "interrupted", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] });
  const userStopped = reduceWorkbenchThreadLifecycle(completed, { kind: "userStopped" });
  const pendingInput = reduceWorkbenchThreadLifecycle(working, { kind: "pendingInput", requestKey: "request", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] });
  assert.equal(reduceWorkbenchThreadLifecycle(interrupted, { kind: "userInputDelivered", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] }), interrupted);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(interrupted, delivered), reactivated);
  assert.equal(reduceWorkbenchThreadLifecycle(userCompleted, delivered), userCompleted);
  assert.equal(reduceWorkbenchThreadLifecycle(userStopped, delivered), userStopped);
  assert.equal(reduceWorkbenchThreadLifecycle(pendingInput, delivered), pendingInput);
});

test("a live provider turn revives only lifecycles a turn end or provider snapshot left behind", () => {
  const liveTurnId = fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("live-turn");
  const live = { kind: "providerTurnActive" as const, turnId: liveTurnId };
  const revived = { agent: { agentStatus: "working" as const, turnId: liveTurnId }, kind: "working" as const, reason: "acceptedIntent" as const, settled: false as const };
  const working = reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] });
  const ended = reduceWorkbenchThreadLifecycle(working, { kind: "turnCompleted", status: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] });
  const interrupted = reduceWorkbenchThreadLifecycle(working, { kind: "turnCompleted", status: "interrupted", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] });

  assert.deepEqual(reduceWorkbenchThreadLifecycle(ended, live), revived);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(interrupted, live), revived);
  assert.deepEqual(reduceWorkbenchThreadLifecycle({ kind: "completed", reason: "providerInactive", settled: false }, live), revived);
  assert.deepEqual(reduceWorkbenchThreadLifecycle(working, live), revived, "working follows the turn that is actually moving");
  assert.equal(reduceWorkbenchThreadLifecycle(interrupted, { ...live, turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] }), interrupted);

  const finished = (status: "completed" | "blocked") => reduceWorkbenchThreadLifecycle(
    reduceWorkbenchThreadLifecycle(working, { kind: "agentStatus", status, turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] }, "subagent"),
    { kind: "turnCompleted", status: "completed", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] }, "subagent",
  );
  const pendingInput = reduceWorkbenchThreadLifecycle(working, { kind: "pendingInput", requestKey: "request", turnId: fixtureIdentityValues.WorkbenchTurnId["old-turn"] });
  for (const kept of [finished("completed"), finished("blocked"), pendingInput, reduceWorkbenchThreadLifecycle(ended, { kind: "userCompleted" }), reduceWorkbenchThreadLifecycle(working, { kind: "userStopped" })]) {
    assert.equal(reduceWorkbenchThreadLifecycle(kept, live), kept);
  }
});

test("answered input can reopen terminal lifecycle without changing ordinary resolution", () => {
  const turnId = fixtureIdentityValues.WorkbenchTurnId["turn"];
  for (const status of ["blocked", "completed"] as const) {
    const terminal = reduceWorkbenchThreadLifecycle(
      reduceWorkbenchThreadLifecycle(
        reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId }),
        { kind: "agentStatus", status, turnId }, "subagent",
      ),
      { kind: "turnCompleted", status: "completed", turnId }, "subagent",
    );
    const resolution = { kind: "inputResolved" as const, requestKey: "question", turnId };
    assert.equal(reduceWorkbenchThreadLifecycle(terminal, resolution), terminal);
    const answered = { ...resolution, answered: true as const };
    assert.equal(reduceWorkbenchThreadLifecycle(terminal, answered).kind, "working");
    assert.equal(reduceWorkbenchThreadLifecycle(terminal, { ...answered, turnId: fixtureIdentityValues.WorkbenchTurnId["new"] }), terminal);
  }
});

test("accepted provider intent replaces pending input regardless of its prior turn correlation", () => {
  const turnId = fixtureIdentityValues.WorkbenchTurnId["turn"];
  const pendingInput = reduceWorkbenchThreadLifecycle(
    reduceWorkbenchThreadLifecycle(null, { kind: "acceptedIntent", turnId }),
    { kind: "pendingInput", requestKey: "request", turnId },
  );

  for (const acceptedTurnId of [turnId, fixtureIdentityValues.WorkbenchTurnId["new"]]) {
    assert.deepEqual(reduceWorkbenchThreadLifecycle(pendingInput, {
      kind: "acceptedIntent",
      turnId: acceptedTurnId,
    }), {
      agent: {
        agentStatus: "working",
        turnId: acceptedTurnId,
      },
      kind: "working",
      reason: "acceptedIntent",
      settled: false,
    });
  }

  const uncorrelatedPendingInput = reduceWorkbenchThreadLifecycle(
    null,
    { kind: "pendingInput", requestKey: "request" },
  );
  assert.deepEqual(reduceWorkbenchThreadLifecycle(uncorrelatedPendingInput, { kind: "acceptedIntent", turnId }), {
    agent: { agentStatus: "working", turnId },
    kind: "working",
    reason: "acceptedIntent",
    settled: false,
  });
});

test("grouping keeps terminal status while settlement moves it to other", () => {
  const entry = {
    activityAt: 1,
    entryKind: "thread" as const,
    provider: "codex" as const, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("thread"),
    lifecycle: { agent: { agentStatus: "completed" as const, turnId: fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn") }, kind: "completed" as const, reason: "agentCompleted" as const, settled: false },
    metadata: { archived: false as const, pinned: false, snoozed: false },
    title: "Thread",
  };
  assert.equal(getThreadSidebarGroup(entry), "main");
  assert.equal(getThreadSidebarGroup({ ...entry, lifecycle: { ...entry.lifecycle, settled: true } }), "settled");
});

test("project summaries count each top-level thread's own status", () => {
  type ThreadEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }>;
  const thread = (
    threadId: string,
    lifecycle: ThreadEntry["lifecycle"],
    gitArc?: ThreadEntry["gitArc"],
    activityAt = 1,
    snoozed = false,
  ): ThreadEntry => ({
    activityAt,
    entryKind: "thread",
    ...(gitArc ? { gitArc } : {}),
    provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse(threadId),
    lifecycle,
    metadata: { archived: false, pinned: false, snoozed },
    title: threadId,
  });
  const arc = {
    checkpointCommit: "a".repeat(40),
    claimedPaths: ["owned.ts"],
    intentDescription: "",
    intentName: "arc",
    phase: "active" as const,
    proposals: [],
    updatedAt: "2026-08-26T00:00:00.000Z",
  };
  const parent = thread("parent", { kind: "completed", reason: "providerInactive", settled: true });
  const child: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }> = {
    activityAt: 2,
    createdAt: 1,
    cwd: "C:/repo",
    directSubagentIndex: 0,
    entryKind: "subagent",
    provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["child"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    name: "child",
    parentThreadId: fixtureIdentityValues.WorkbenchThreadId["parent"],
    forwarded: false,
    profileId: "default",
    profileName: "Default",
    projectId: fixtureIdentityValues.ProjectId["project"],
    title: "child",
    updatedAt: 2,
  };
  const summary = createWorkbenchProjectThreadSummary(fixtureIdentityValues.ProjectId["project"], [
    parent,
    child,
    { ...thread("waiting", { agent: { agentStatus: "working", turnId: fixtureIdentityValues.WorkbenchTurnId["wait-turn"] }, kind: "working", reason: "acceptedIntent", settled: false }), waitingFor: "subagents" },
    { ...child, threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("blocked-child"), parentThreadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("waiting"), lifecycle: { agent: { agentStatus: "blocked" }, kind: "needsAttention", reason: "agentBlocked", settled: false } },
    thread("attention", { kind: "needsAttention", reason: "noActiveTurn", settled: false }, arc, 1, true),
    thread("active-attention", { kind: "needsAttention", reason: "noActiveTurn", settled: false }),
    thread("stopped", { kind: "stopped", reason: "userMarkedStopped", settled: false }),
    thread("completed", { kind: "completed", reason: "providerInactive", settled: false }, undefined, 4, true),
    thread("proposed", { kind: "completed", reason: "providerInactive", settled: false }, {
      ...arc,
      claimedPaths: [],
      phase: "resolved",
      proposals: [{ proposalId: "proposal", status: "proposed" }],
    }),
    thread("settled", { kind: "completed", reason: "providerInactive", settled: true }),
  ], 7);
  assert.deepEqual(summary, {
    counts: {
      completed: 0,
      needsAttention: 1,
      needsAttentionActive: 1,
      proposedCommit: 1,
      stopped: 1,
      waiting: 1,
      working: 0,
    },
    lastThreadUpdateAt: 4,
    projectId: fixtureIdentitySchemas.ProjectIdSchema.parse("project"),
    revision: 7,
    unsettledThreads: [
      {
        activityAt: 1,
        provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("waiting"),
        status: "waiting",
        title: "waiting",
      },
      {
        activityAt: 1,
        provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("attention"),
        status: "needsAttention",
        title: "attention",
      },
      {
        activityAt: 1,
        provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("active-attention"),
        status: "needsAttentionActive",
        title: "active-attention",
      },
      {
        activityAt: 1,
        provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("stopped"),
        status: "stopped",
        title: "stopped",
      },
      {
        activityAt: 1,
        provider: "codex", threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("proposed"),
        status: "proposedCommit",
        title: "proposed",
      },
    ],
  });
});

test("pinned summary rows carry wait targets and leave out snoozed and settled pins", () => {
  const pinnedThread: Extract<WorkbenchThreadSidebarEntry, { entryKind: "thread" }> = {
    activityAt: 2,
    entryKind: "thread",
    provider: "codex", threadId: fixtureIdentityValues.WorkbenchThreadId["pinned"],
    lifecycle: { agent: { agentStatus: "working", turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] }, kind: "working", reason: "acceptedIntent", settled: false },
    metadata: { archived: false, pinned: true, snoozed: false },
    title: "Pinned provider",
    waitingOnThreads: [{
      threadId: fixtureIdentitySchemas.WorkbenchThreadIdSchema.parse("target"),
      projectId: fixtureIdentityValues.ProjectId["project"], title: "Target",
    }],
  };
  const projectedThread = createWorkbenchPinnedThreadSummaryEntry(pinnedThread);
  assert.equal(projectedThread?.status, "working");
  assert.deepEqual(projectedThread?.waitingOnThreads, pinnedThread.waitingOnThreads);
  const parsedOldPin = WorkbenchPinnedThreadSummaryEntrySchema.parse({
    ...projectedThread, waitingOnThreads: undefined,
  });
  assert.equal(parsedOldPin.entryKind, "thread");
  if (parsedOldPin.entryKind === "thread") assert.deepEqual(parsedOldPin.waitingOnThreads, []);
  assert.equal(createWorkbenchPinnedThreadSummaryEntry({
    ...pinnedThread, metadata: { archived: false, pinned: true, snoozed: true },
  }), null);
  assert.equal(createWorkbenchPinnedThreadSummaryEntry({
    ...pinnedThread, lifecycle: { kind: "completed", reason: "userCompleted", settled: true },
  }), null);
});

test("accepted history counts only commits the live arc does not show, and its revision moves with every ref change", () => {
  const sha = (digit: number) => String(digit).repeat(40);
  const refs = [
    { commitSha: sha(1), historyIndex: 0, rootId: "root" },
    { commitSha: sha(2), historyIndex: 1, rootId: "root", committedAt: "2026-10-01T00:00:00.000Z" },
  ];
  const live = [
    { proposalId: "p2", rootId: "root", status: "committed" as const,
      summary: { committedSha: sha(2), description: "", mode: "commit" as const, title: "two", totals: null } },
    { proposalId: "p3", rootId: "root", status: "proposed" as const },
  ];
  const history = getWorkbenchThreadGitCommitHistory(refs, live);
  assert.equal(history.count, 1);
  const revisions = new Set([
    history.revision,
    getWorkbenchThreadGitCommitHistory([...refs, { commitSha: sha(3), historyIndex: 2, rootId: "root" }], live).revision,
    // An accepted amend drops the commit it replaced and records its successor later in the history.
    getWorkbenchThreadGitCommitHistory([refs[1]!, { commitSha: sha(4), historyIndex: 2, rootId: "root" }], live).revision,
    getWorkbenchThreadGitCommitHistory([{ ...refs[0]!, committedAt: "2026-10-02T00:00:00.000Z" }, refs[1]!], live).revision,
  ]);
  assert.equal(revisions.size, 4);
  assert.equal(getWorkbenchThreadGitCommitHistory(refs, live).revision, history.revision);
});
