/*
 * No production exports. Protects observed activity, optimistic overlay lifecycle, and older-turn window paging.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkbenchTranscriptProjection } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { ThreadTranscriptLocalThread, ThreadTranscriptProjectionState } from "../transcript/ThreadTranscriptProjectionController";
import createObservedThreadSource, { type ObservedThreadSourcePorts } from "./ObservedThreadSource";
import type { ThreadStoreState } from "./ThreadStore";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getWorkbenchInputState } from "workbench-shared/workbench/thread/thread-input-item";
import { isUndeliveredFilePart } from "./composer-attachments";

const threadId = WorkbenchThreadIdSchema.parse("thread");

function projection(
  turns: Array<{ id: string; status?: string; clientIds?: string[] }>, hasPreviousTurns = false,
  steers: Array<{ entryKey: string; clientId: string; status?: string }> = [],
) {
  return {
    approvalEntries: [], browseResultEntries: [], questionnaireEntries: [],
    steerEntries: steers.map(steer => ({
      threadId, turnId: turns.at(-1)?.id ?? "turn", itemId: `held-${steer.entryKey}`, entryKey: steer.entryKey, input: [],
      status: steer.status ?? "pending", attemptedAt: 1, resolvedAt: null, requestId: null, canonicalItemId: null,
      clientUserMessageId: steer.clientId, error: null,
    })),
    display: { orderedItems: [], segments: [] }, hasPreviousTurns, turnHistory: [],
    thread: { activityAt: 1, createdAt: 1, cwd: "C:/project", id: threadId, projectId: "project", projectRoot: "C:/project", title: "Thread", updatedAt: 1 },
    turns: turns.map((turn, turnIndex) => ({
      id: turn.id, status: turn.status ?? "completed", turnIndex, itemTimeline: [], error: null,
      startedAt: 1, completedAt: 2, durationMs: 1, itemsView: "full",
      items: (turn.clientIds ?? []).map(clientId => ({ type: "userMessage", id: `item-${clientId}`, clientId, content: [] })),
    })),
  } as unknown as WorkbenchTranscriptProjection;
}

function fixture(
  runtime: Record<string, object> = {},
  lifecycle: object = { kind: "needsAttention", reason: "noActiveTurn", settled: false },
  snoozed = false,
  { gitArc = null, interest = "view", pendingQuestionnaire = null }: {
    gitArc?: object | null; interest?: "summary" | "view"; pendingQuestionnaire?: object | null;
  } = {},
) {
  const proposalReads: Array<{ cwd: string; proposalId: string }> = [];
  const stops: object[] = [];
  const mutations: Array<{ threadId: string; requestKey?: string }> = [];
  let acceptMutation = true;
  const selections: Array<{ thread: ThreadTranscriptLocalThread; turnLimit?: number }> = [];
  const historyDemands: number[] = [];
  const submits: Array<{ clientMessageId: string }> = [];
  let onState!: (state: ThreadTranscriptProjectionState) => void;
  let resolveSubmit!: (result: { kind: "started"; turn: { id: string } } | { kind: "steered"; turnId: string } | { kind: "queued" }) => void;
  let resolveOlder!: (turnIds: readonly string[] | null) => void;
  let published: Partial<ThreadStoreState> = {};
  const delivery = Promise.withResolvers<void>();
  const entry = {
    activityAt: 1, title: "Thread", entryKind: "thread", provider: "codex", threadId,
    metadata: { archived: false, pinned: false, snoozed },
    lifecycle, gitArc, pendingQuestionnaire,
  };
  const ports = {
    projectId: "project",
    target: { kind: "provider", threadId },
    observations: {
      acquire: () => ({ key: "key", release: () => {} }),
      getSnapshot: () => ({ status: "ready", error: null, observation: { entries: [entry], runtime } }),
      getSubagents: () => [],
    },
    daemon: { threads: {
      message: async (input: { clientMessageId: string }) => {
        submits.push(input);
        return await new Promise(resolve => { resolveSubmit = resolve; });
      },
      stop: async (input: object) => { stops.push(input); return { ok: true }; },
    } },
    connect: async () => {},
    createTranscript: (state: typeof onState) => {
      onState = state;
      // Like the real controller, availability publishes during construction.
      state({ status: "idle" });
      return { controller: {
        select: (selection: (typeof selections)[number]) => { selections.push(selection); },
        loadOlder: (credit: number) => {
          historyDemands.push(credit);
          return new Promise<readonly string[] | null>(resolve => { resolveOlder = resolve; });
        },
        dispose: async () => {},
      }, stopAvailability: () => {} };
    },
    presentText: () => {},
    messageContext: () => ({}),
    readRateLimits: () => null,
    watchRateLimits: () => {},
    subscribeRateLimits: () => () => {},
    snoozeThread: async (snoozedThreadId: string, requestKey?: string) => {
      mutations.push({ threadId: snoozedThreadId, ...(requestKey ? { requestKey } : {}) });
      return acceptMutation;
    },
    reportError: () => {},
    resolveInput: async (part: UserInput): Promise<UserInput> => {
      if (part.type === "image" && part.url.startsWith("/api/workbench-client-state/attachment?")) {
        return { type: "image", url: "data:image/png;base64,c2F2ZWQ=" };
      }
      if (part.type !== "file" || !isUndeliveredFilePart(part)) return part;
      await delivery.promise;
      return { type: "file", name: part.name, path: "C:/daemon/thread-files/repo.zip" };
    },
    projectRootPath: () => "C:/project-root",
    readGitArcProposal: async (input: { cwd: string; proposalId: string }) => {
      proposalReads.push({ cwd: input.cwd, proposalId: input.proposalId });
      return await new Promise(() => {});
    },
  } as unknown as ObservedThreadSourcePorts;
  const source = createObservedThreadSource(ports, next => { published = { ...published, ...next }; });
  const release = source.acquire(interest);
  return {
    source, release, selections, submits, stops, proposalReads, historyDemands, mutations,
    rejectMutations: () => { acceptMutation = false; },
    publish: (value: WorkbenchTranscriptProjection) => onState({ status: "ready", threadId, projection: value }),
    resolveSubmit: (result: Parameters<typeof resolveSubmit>[0]) => resolveSubmit(result),
    resolveOlder: (turnIds: readonly string[] | null) => resolveOlder(turnIds),
    get published() { return published; },
    deliverFiles: () => delivery.resolve(),
  };
}

const flush = () => new Promise<void>(resolve => setImmediate(resolve));

test("snooze routes ordinary work and request-fenced questions without changing activity locally", async () => {
  const f = fixture({}, { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "completed" } });
  try {
    assert.equal(f.published.summary?.head?.status, "active");
    await f.source.actions.snooze();
    await f.source.actions.snooze("question");
    assert.deepEqual(f.mutations, [{ threadId }, { threadId, requestKey: "question" }]);
    assert.equal(f.published.summary?.head?.status, "active");
    assert.deepEqual(f.stops, []);
    f.rejectMutations();
    await assert.rejects(f.source.actions.snooze());
  } finally { f.release(); }
});

test("the thread head shows the goal and active skills its observation runtime carries", () => {
  const goal = { objective: "ship the port", updatedAt: 3 };
  const skills = [{ path: "skills/react/SKILL.md", name: "react", source: "user" as const, activatedAt: 1 }];
  const f = fixture({ [threadId]: { tokenUsage: null, autoCompactCause: null, goal, skills } });
  assert.deepEqual(f.published.summary?.head?.goal, goal);
  assert.deepEqual(f.published.summary?.head?.skills, skills);
  f.release();
  const bare = fixture({ [threadId]: { tokenUsage: null, autoCompactCause: null } });
  assert.equal(bare.published.summary?.head?.goal, null, "a daemon without goals shows none");
  assert.deepEqual(bare.published.summary?.head?.skills, []);
  bare.release();
});

test("a summary-only lease knows the thread's project cwd and serves demanded proposals without a transcript", () => {
  const gitArc = {
    checkpointCommit: "a".repeat(40), claimedPaths: [], intentDescription: "", intentName: "work", phase: "active",
    proposals: [{ proposalId: "proposal", status: "proposed" }], updatedAt: "2026-10-11",
  };
  const f = fixture({}, undefined, false, { gitArc, interest: "summary" });
  assert.equal(f.published.summary?.head?.cwd, "C:/project-root");
  assert.deepEqual(f.proposalReads, [], "nothing is read until a card demands it");
  f.source.actions.observeGitArcProposal("proposal");
  assert.deepEqual(f.proposalReads, [{ cwd: "C:/project-root", proposalId: "proposal" }]);
  assert.equal(f.published.summary?.gitArcProposals.proposal?.status, "loading");
  f.release();
});

test("only a working thread has a live turn, whatever status the provider left on its turns", () => {
  const idle = fixture();
  idle.publish(projection([{ id: "turn-1", status: "inProgress" }]));
  assert.equal(idle.published.turns?.liveTurnId, null, "an orphaned inProgress turn is not activity");
  idle.release();
  const working = fixture({}, { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } });
  working.publish(projection([{ id: "turn-1" }, { id: "turn-2", status: "completed" }]));
  assert.equal(working.published.turns?.liveTurnId, "turn-2");
  working.release();
});

test("a turn paused on a live approval or question stays live, while a question held after its turn ended does not", () => {
  // Ending the turn would mark its awaiting call completed, dropping it out of its command row and activity card.
  const pendingInput = { kind: "needsAttention", reason: "pendingInput", requestKey: "approval", settled: false };
  const runtime = (turnLive: boolean) => ({ [threadId]: { tokenUsage: null, autoCompactCause: null, turnLive } });
  const live = fixture(runtime(true), pendingInput);
  live.publish(projection([{ id: "turn-1" }, { id: "turn-2", status: "inProgress" }]));
  assert.equal(live.published.turns?.liveTurnId, "turn-2");
  live.release();
  const held = fixture(runtime(false), pendingInput);
  held.publish(projection([{ id: "turn-1" }, { id: "turn-2", status: "inProgress" }]));
  assert.equal(held.published.turns?.liveTurnId, null);
  held.release();
});

test("snoozed retained input is inactive after interruption while an unsnoozed question remains active", () => {
  const lifecycle = { kind: "needsAttention", reason: "pendingInput", requestKey: "question", settled: false };
  const active = fixture({}, lifecycle);
  assert.equal(active.published.summary?.head?.status, "active:waitingOnUserInput");
  active.release();
  const snoozed = fixture({}, lifecycle, true);
  assert.equal(snoozed.published.summary?.head?.status, "idle");
  snoozed.release();
});

test("stop reaches the daemon whenever the thread is working, and not when it is idle", async () => {
  const working = fixture({}, { kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working" } });
  working.publish(projection([{ id: "turn-1", status: "completed" }]));
  await working.source.actions.stop();
  assert.deepEqual(working.stops, [{ threadId, intent: "stop" }]);
  working.release();
  const idle = fixture();
  idle.publish(projection([{ id: "turn-1", status: "inProgress" }]));
  await idle.source.actions.stop();
  assert.deepEqual(idle.stops, []);
  idle.release();
});

test("an optimistic input stays local until the transcript delivers it, then leaves no duplicate", async () => {
  const f = fixture();
  f.publish(projection([{ id: "turn-1" }]));
  const sending = f.source.actions.send([{ type: "text", text: "hello", text_elements: [] }]);
  await flush();
  const clientId = f.submits[0]!.clientMessageId;
  const pendingSelection = f.selections.at(-1)!;
  assert.equal(pendingSelection.thread.turns.length, 1);
  assert.equal(pendingSelection.thread.turns[0]!.items[0]?.type === "userMessage" && pendingSelection.thread.turns[0]!.items[0].clientId, clientId);

  f.resolveSubmit({ kind: "started", turn: { id: "turn-2" } });
  await sending;
  // Admission alone keeps the overlay: the transcript has not carried the input yet.
  assert.equal(f.selections.at(-1)!.thread.turns.length, 1);

  const selectionsBeforeDelivery = f.selections.length;
  f.publish(projection([{ id: "turn-1" }, { id: "turn-2", status: "inProgress", clientIds: [clientId] }]));
  assert.equal(f.selections.length, selectionsBeforeDelivery + 1);
  assert.deepEqual(f.selections.at(-1)!.thread.turns, []);
  f.release();
});

test("an admitted message keeps its place until the transcript shows where routing took it, even after its sender heard back", async () => {
  for (const [routed, expectation] of [
    [{ entryKey: "turn-steer-client:m", status: "pending" }, "a provider steer hold"],
    [{ entryKey: "compaction:m", status: "pending" }, "a compaction queue hold"],
    [{ entryKey: "admission:m", status: "failed" }, "its own failed hold"],
  ] as const) {
    const f = fixture();
    f.publish(projection([{ id: "turn-1" }]));
    const sending = f.source.actions.send([{ type: "text", text: "hello", text_elements: [] }]);
    await flush();
    const clientId = f.submits[0]!.clientMessageId;
    f.resolveSubmit({ kind: "queued" });
    await sending;
    f.publish(projection([{ id: "turn-1" }], false, [{ entryKey: "admission:m", clientId }]));
    assert.equal(f.selections.at(-1)!.thread.turns.length, 1, "the admission hold alone keeps the overlay");
    f.publish(projection([{ id: "turn-1" }], false, [{ entryKey: routed.entryKey, clientId, status: routed.status }]));
    assert.deepEqual(f.selections.at(-1)!.thread.turns, [], `${expectation} takes over`);
    f.release();
  }
});

test("an admitted questionnaire answer takes the question out of the composer, and dismissing it brings the question back", () => {
  const request = { id: "request", questions: [], submitLabel: "", summary: "", title: "Q" };
  const f = fixture({}, { kind: "needsAttention", reason: "pendingInput", requestKey: "question", settled: false }, false, {
    pendingQuestionnaire: { itemId: null, request, requestKey: "question", turnId: null },
  });
  const asked = () => f.published.questionnaire?.pending?.requestKey ?? null;
  f.publish(projection([{ id: "turn-1" }]));
  assert.equal(asked(), "question");
  f.publish(projection([{ id: "turn-1" }], false, [{ entryKey: "answer:question:1", clientId: "question" }]));
  assert.equal(asked(), null);
  f.publish(projection([{ id: "turn-1" }], false, [{ entryKey: "answer:question:1", clientId: "question", status: "failed" }]));
  assert.equal(asked(), null, "an undelivered answer still waits in the thread");
  f.publish(projection([{ id: "turn-1" }]));
  assert.equal(asked(), "question");
  f.release();
});

test("sending resolves saved attachment URLs into image data before the daemon sees them", async () => {
  const f = fixture();
  f.publish(projection([{ id: "turn-1" }]));
  const sending = f.source.actions.send([
    { type: "text", text: "look", text_elements: [] },
    { type: "image", url: "/api/workbench-client-state/attachment?id=saved" },
  ]);
  await flush();
  assert.deepEqual((f.submits[0] as unknown as { input: unknown[] }).input.at(-1), { type: "image", url: "data:image/png;base64,c2F2ZWQ=" });
  f.resolveSubmit({ kind: "steered", turnId: "turn-1" });
  await sending;
  f.release();
});

test("a message carrying a saved file shows uploading until the file reaches the thread, then sends its daemon path", async () => {
  const f = fixture();
  f.publish(projection([{ id: "turn-1" }]));
  const saved = "/api/workbench-client-state/attachment?attachmentId=a&browserStateId=b&daemonRegistrationId=d&kind=composerDraft&projectId=p&threadId=t";
  const sending = f.source.actions.send([{ type: "file", name: "repo.zip", path: saved }]);
  await flush();
  const shown = () => f.selections.at(-1)!.thread.turns[0]!.items[0]!;
  assert.equal(f.submits.length, 0, "nothing sends before the file is delivered");
  assert.equal(getWorkbenchInputState(shown())?.kind === "optimistic" && getWorkbenchInputState(shown())?.status, "uploading");
  f.deliverFiles();
  await flush();
  assert.deepEqual((f.submits[0] as unknown as { input: unknown[] }).input, [
    { type: "file", name: "repo.zip", path: "C:/daemon/thread-files/repo.zip" },
  ]);
  assert.equal(getWorkbenchInputState(shown())?.status, "pending");
  f.resolveSubmit({ kind: "steered", turnId: "turn-1" });
  await sending;
  f.release();
});

test("a failed submission drops its optimistic input and reports the failure", async () => {
  const f = fixture();
  f.publish(projection([{ id: "turn-1" }]));
  const ports = f.source.actions;
  const sending = ports.send([{ type: "text", text: "hello", text_elements: [] }]);
  await flush();
  assert.equal(f.selections.at(-1)!.thread.turns.length, 1);
  f.resolveSubmit(Promise.reject(new Error("offline")) as never);
  await assert.rejects(sending, /offline/u);
  assert.deepEqual(f.selections.at(-1)!.thread.turns, []);
  f.release();
});

test("loading older history demands one item page without replacing the subscription", async () => {
  const f = fixture();
  f.publish(projection([{ id: "turn-3" }, { id: "turn-4" }], true));
  const selections = f.selections.length;
  const loading = f.source.actions.loadOlder();
  assert.equal(f.historyDemands.length, 1);
  assert.equal(f.selections.length, selections);
  f.publish(projection([{ id: "turn-1" }, { id: "turn-2" }, { id: "turn-3" }, { id: "turn-4" }]));
  f.resolveOlder(["turn-1", "turn-2"]);
  assert.deepEqual(await loading, ["turn-1", "turn-2"]);
  assert.equal(f.published.turns?.canLoadOlder, false);
  f.release();
});
