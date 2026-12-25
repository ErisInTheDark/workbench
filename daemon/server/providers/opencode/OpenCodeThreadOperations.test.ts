/* Exports: none. Protect OpenCode admission, thread interruption, questionnaire history, message pagination, list re-recording and turns OpenCode resumed itself. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  NativeThreadIdSchema, NativeTurnIdSchema, ProjectIdSchema,
  WorkbenchThreadIdSchema, WorkbenchTurnIdSchema,
} from "workbench-shared/workbench/identity";
import OpenCodeThreadOperations, { type OpenCodeThreadOperationsOptions } from "./OpenCodeThreadOperations";
import type { WorkbenchToolTranscriptReference, ProviderToolResult } from "../provider-execution";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import type { WorkbenchQuestionnaireHistoryEntryState, WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import {
  createWorkbenchQuestionnaireResponseInput,
  WORKBENCH_THREAD_WORKING_STATUS_MESSAGE,
  wrapWorkbenchProviderRestartNotice,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import type OpenCodeManagedSessionController from "./OpenCodeManagedSessionController";
import OpenCodeTranscriptAdapter from "./OpenCodeTranscriptAdapter";
import { createThreadStateTestDatabase } from "../../thread/workbench-thread-state-test-database";
import WorkbenchTranscriptRepository from "../../database/transcript/WorkbenchTranscriptRepository";
import { projectWorkbenchTranscript } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import { normalizeProviderSidebarEntry } from "../../thread/WorkbenchThreadStateFeature";
import { createAgentScreenshotSteerText } from "workbench-shared/workbench/thread/thread-steer-markers";
import { WorkbenchTranscriptRecoveryRequiredError } from "workbench-shared/workbench/thread/thread-actions";
import type { WorkbenchComposerProfileTargetSelection } from "workbench-shared/types";

test("accepted OpenCode turns save their exact selection once; steers and history failures never resend", async context => {
  context.mock.method(console, "warn", () => undefined);
  const profile: WorkbenchComposerProfileTargetSelection = {
    kind: "profile", profileId: "deliberate",
    settings: {
      harness: "opencode", model: "go/flash", reasoningEffort: "low", serviceTier: null,
      agentPath: null, contextWindowTokens: 200_000,
    },
  };
  for (const failProfile of [false, true]) {
    const snapshots: Array<{ threadId: string; turnId: string; selection: WorkbenchComposerProfileTargetSelection }> = [];
    const pending = Promise.withResolvers<object>();
    let prompts = 0;
    const owner = operations({
      session: { prompt: async () => { prompts++; return prompts === 1 ? pending.promise : {}; } },
    }, {
      record: async () => ({ threadId, latestTurnId: turnId }),
      recordSteer: async () => undefined,
    }, {
      controller: {
        getCanonicalThreadEntry: async () => ({ entryKind: "thread", profile }),
        recordAcceptedSelection: async () => undefined,
      },
      recordAppliedTurnProfile: async (threadId: string, turnId: string, selection: WorkbenchComposerProfileTargetSelection) => {
        snapshots.push({ threadId, turnId, selection });
        if (failProfile) throw new Error("profile history unavailable");
      },
    }, { readPage: async () => ({ thread: { turns: [] } }) });
    Object.assign(owner, { read: async () => ({ turns: [{ id: turnId, status: "inProgress", items: [] }] }) });
    const input = [{ type: "text" as const, text: "work", text_elements: [] }];
    try {
      const accepted = await owner.submit({ threadId, clientMessageId: "first", intent: "newTurn", input });
      assert.equal(accepted.kind, "started");
      if (accepted.kind === "started") {
        if (failProfile) assert.match(accepted.warning ?? "", /profile history unavailable/u);
        else assert.equal(accepted.warning, undefined);
      }
      const steered = await owner.submit({ threadId, clientMessageId: "steer", intent: "continue", input });
      assert.equal(steered.kind, "steered");
      assert.equal(prompts, 2, "one initial prompt and one requested steer, never an automatic resend");
      assert.deepEqual(snapshots, [{ threadId, turnId, selection: profile }]);
    } finally {
      pending.resolve({});
      await owner.settle();
    }
  }
});

/** A session whose inbox moves and synthetic steers are logged in the order they reach OpenCode. */
function steeringSession(options: { prompt?: () => Promise<object>; update?: () => Promise<void> } = {}) {
  const calls: string[] = [];
  const owner = operations({
    session: {
      prompt: options.prompt ?? (async () => ({})),
      synthetic: async (input: { sessionID: string; text: string; delivery: string }) => {
        calls.push(`${input.delivery} ${input.sessionID === nativeThreadId ? input.text : "elsewhere"}`);
      },
      inbox: {
        list: async () => [],
        update: async (input: { sessionID: string; inboxID: string; delivery: string }) => {
          calls.push(`move ${input.inboxID} to ${input.delivery}`);
          await options.update?.();
        },
      },
      instructions: { entry: { put: async () => assert.fail("context must not change the cached instructions") } },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, { record: async () => ({ threadId, latestTurnId: turnId }) });
  const start = async () => {
    await owner.submit({ threadId, clientMessageId: "go", intent: "newTurn", input: [{ type: "text", text: "go", text_elements: [] }] });
  };
  return { calls, owner, start };
}

test("passive Workbench context steers a running prompt's conversation behind a new turn's own prompt, never touching native instructions", async () => {
  const { calls, owner, start } = steeringSession();
  const signal = new AbortController().signal;
  assert.equal(await owner.context.inject({ threadId, text: "idle" }, signal), "unsupported", "no running prompt holds it");
  await start();
  assert.equal(await owner.context.inject({ threadId, text: "early" }, signal), "admitted");
  assert.equal(await owner.context.inject({ threadId, text: "later" }, signal), "admitted");
  // OpenCode promotes pending steers ahead of queued input, all at once in enqueue order: the prompt must be a steer first.
  assert.deepEqual(calls, ["move msg_go to steer", "steer early", "steer later"]);
  await owner.settle();
});

test("context still steers when the new turn's prompt was already delivered before it could move", async () => {
  const { calls, owner, start } = steeringSession({ update: async () => { throw new Error("already delivered"); } });
  await start();
  assert.equal(await owner.context.inject({ threadId, text: "notice" }, new AbortController().signal), "admitted");
  assert.deepEqual(calls, ["move msg_go to steer", "steer notice"]);
  await owner.settle();
});

test("a new turn's prompt that is delivered, cancelled, rejected or settled is never moved", async () => {
  for (const end of ["delivered", "cancelled", "rejected", "settled"] as const) {
    const rejected = Promise.withResolvers<object>();
    const { calls, owner, start } = steeringSession({ prompt: async () => end === "rejected" ? rejected.promise : {} });
    await start();
    if (end === "delivered") owner.promptDelivered(nativeThreadId, "msg_go");
    if (end === "cancelled") owner.promptCancelled(nativeThreadId, "msg_go");
    if (end === "rejected") rejected.reject(new Error("rejected"));
    if (end === "settled") owner.markExecutionSettled(nativeThreadId);
    await owner.settle();
    owner.markExecutionStarted(nativeThreadId);
    assert.equal(await owner.context.inject({ threadId, text: "notice" }, new AbortController().signal), "admitted", end);
    assert.deepEqual(calls, ["steer notice"], end);
    await owner.settle();
  }
});

test("a new prompt uses current native folder metadata even when the preceding turn is still cached", async () => {
  let directory = "C:/repo";
  const recorded: string[] = [];
  const owner = operations({
    session: {
      get: async () => ({ ...session, location: { directory } }),
      prompt: async () => ({}),
    },
  }, {
    record: async (current: { location: { directory: string } }) => {
      recorded.push(current.location.directory);
      return { threadId, latestTurnId: turnId };
    },
  });
  const input = [{ type: "text" as const, text: "continue", text_elements: [] }];
  await owner.submit({ threadId, clientMessageId: "first", intent: "newTurn", input });
  await owner.settle();
  owner.markExecutionSettled(nativeThreadId);
  directory = "C:/moved";
  await owner.submit({ threadId, clientMessageId: "second", intent: "newTurn", input });
  await owner.settle();
  assert.deepEqual(recorded, ["C:/repo", "C:/moved"]);
});

test("accepted questionnaires persist once in their accepted turn and recording failures propagate", async () => {
  const fixture = createThreadStateTestDatabase();
  fixture.admitThread(testProjectIds.project, threadId, "opencode", nativeThreadId, "C:/repo");
  const repository = new WorkbenchTranscriptRepository(fixture.sqlite);
  const adapter = new OpenCodeTranscriptAdapter({
    ...fixture.identities,
    transcript: { record: async observations => repository.settle(observations) },
  });
  try {
    const project = { id: testProjectIds.project, rootPath: "C:/repo" };
    const first = { id: "first", type: "user" as const, text: "work", time: { created: 1 } };
    const admitted = await adapter.record(session, [first], project);
    assert.ok(admitted.latestTurnId);
    const entry: WorkbenchQuestionnaireHistoryEntryState = {
      threadId: admitted.threadId, turnId: admitted.latestTurnId,
      itemId: "accepted-question", requestKey: "workbench-mcp:question",
      insertAfterItemId: null, insertAfterItemIndex: null, resolvedAt: 3,
      request: {
        id: "request", title: "direction", summary: "", submitLabel: "submit",
        questions: [{ id: "direction", header: "direction", question: "which route?",
          options: [{ label: "continue", description: "keep working" }], allowOther: true, isSecret: false }],
      },
      response: { answers: { direction: { answers: ["continue", "with this detail"] } } },
    };
    const newer = await adapter.record(session, [first,
      { id: "newer", type: "user", text: "next", time: { created: 4 } }], project);
    assert.notEqual(newer.latestTurnId, entry.turnId);
    const owner = operations({}, adapter);
    await owner.interactions.record(entry);
    await owner.interactions.record(entry);
    const reopened = projectWorkbenchTranscript(new WorkbenchTranscriptRepository(fixture.sqlite).read({
      threadId: admitted.threadId, turnLimit: 2,
    })!);
    assert.ok(reopened.success);
    const questions = reopened.data.turns.flatMap(turn => turn.items.flatMap(item =>
      item.type === "questionnaire" ? [{ turnId: turn.id, item }] : []));
    assert.equal(questions.length, 1);
    assert.equal(questions[0]?.turnId, entry.turnId);
    assert.deepEqual(questions[0]?.item.request, entry.request);
    assert.deepEqual(questions[0]?.item.response, entry.response);
    assert.equal(questions[0]?.item.resolvedAt, entry.resolvedAt);

    const unavailable = new Error("transcript recording unavailable");
    const failing = operations({}, new OpenCodeTranscriptAdapter({
      ...fixture.identities,
      transcript: { record: async () => { throw unavailable; } },
    }));
    await assert.rejects(failing.interactions.record(entry), error => error === unavailable);
  } finally {
    fixture.sqlite.close();
  }
});

test("late child completion stays in its starting turn after a newer turn is admitted", async () => {
  let latest = turnId;
  let finished: WorkbenchToolTranscriptReference | null = null;
  const owner = operations({ message: { list: async () => ({ data: [], cursor: {} }) } }, {
    record: async () => ({ threadId, latestTurnId: latest }),
    startToolTranscript: async (input: Omit<WorkbenchToolTranscriptReference, "itemId">) => ({ ...input, itemId: "item" }),
    finishToolTranscript: async (reference: WorkbenchToolTranscriptReference, _result: ProviderToolResult) => { finished = reference; },
  });
  const reference = await owner.startToolTranscript({
    tool: "rg", arguments: {}, metadata: { sessionID: nativeThreadId },
  }, { childID: "0c706b28-4f7b-4510-a814-331d729e3f6a", parentID: "execute", assistantMessageID: "assistant" },
  { harness: "opencode", threadId, cwd: "C:/repo" });
  latest = WorkbenchTurnIdSchema.parse("newer");
  await owner.syncNative(nativeThreadId);
  assert.equal(owner.currentTurn(nativeThreadId)?.turnId, latest);
  await owner.finishToolTranscript(reference, { content: [{ type: "text", text: "late" }] });
  assert.equal(finished, reference);
  assert.equal(reference.turnId, turnId);
  assert.equal(reference.modelResponse, "assistant", "the child call keeps its issuing assistant message");
});

const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const turnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");
const nativeThreadId = NativeThreadIdSchema.parse("native-session");
const nativeTurnId = NativeTurnIdSchema.parse("msg_queued-turn");
const session = {
  id: nativeThreadId,
  projectID: "native-project",
  title: "Thread",
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1, updated: 2 },
  location: { directory: "C:/repo" },
};

test("a fresh session is created in the current folder with the profile's model and supersedes an unused one", async () => {
  const created: object[] = [];
  const bindings: string[] = [];
  const owner = operations({
    session: { create: async (input: object) => { created.push(input); return { ...session, id: "fresh-session" }; } },
  }, {}, {
    controller: { getCanonicalThreadEntry: async () => ({
      entryKind: "thread", profile: { settings: { model: "openai/gpt", reasoningEffort: "high" } },
    }) },
  });
  Object.assign(Reflect.get(owner, "options") as { identities: object }, {
    identities: {
      ...(Reflect.get(owner, "options") as { identities: object }).identities,
      resolve: async () => ({
        threadId, projectId: ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003"), projectRoot: "C:/repo",
        bindings: [{ harness: "opencode", nativeLocation: "C:/repo", nativeThreadId: "unused-fresh", pending: true, turnIndex: null }],
      }),
      releaseReplacementBinding: async ({ native }: { native: { nativeThreadId: string } }) => { bindings.push(`release ${native.nativeThreadId}`); },
      reserveReplacementBinding: async ({ native }: { native: { nativeThreadId: string } }) => { bindings.push(`reserve ${native.nativeThreadId}`); },
    },
  });
  await owner.replaceSession(threadId);
  assert.deepEqual(bindings, ["release unused-fresh", "reserve fresh-session"]);
  assert.deepEqual((created[0] as { location: object }).location, { directory: "C:/repo" });
  assert.deepEqual((created[0] as { model: object }).model, { providerID: "openai", id: "gpt", variant: "high" });
});

/**
 * Fixture entries hold the selection an OpenCode turn applies, as the real state controller answers for its own provider; its admission
 * saves accepted turns through `recordAcceptedSelection`, reporting a failure as the controller does.
 */
function withAppliedProfile<State extends { controller: {
  getCanonicalThreadEntry: () => Promise<{ profile?: unknown } | null>;
  recordAcceptedSelection?: (selection: never) => Promise<void>;
} }>(state: State) {
  const saved = async () => (await state.controller.getCanonicalThreadEntry())?.profile ?? null;
  return {
    ...state,
    controller: {
      readComposerProfileSnapshot: saved,
      withComposerProfileAdmission: async (
        _slot: unknown, _harness: string,
        admit: (resolved: { selection: unknown; subagentName: null }) => Promise<{ accepted: boolean; result: unknown }>,
      ) => {
        const selection = await saved();
        const outcome = await admit({ selection, subagentName: null });
        if (!outcome.accepted) return { ...outcome, profilePersistenceError: null };
        try {
          await state.controller.recordAcceptedSelection?.(selection as never);
          return { ...outcome, profilePersistenceError: null };
        } catch (error) {
          return { ...outcome, profilePersistenceError: `Turn accepted, but its profile could not be saved: ${(error as Error).message}` };
        }
      },
      ...state.controller,
    },
  };
}

function operations(
  client: object,
  transcript: object,
  state: object = {},
  lifecycle: {
    observe?: (facts: WorkbenchProviderObservation) => Promise<void>;
    questionnaires?: object;
    readPage?: () => Promise<object>;
    readListing?: () => Promise<object>;
    latestTurn?: (threadId: string) => Promise<object | null>;
    resolveTurn?: (input: { threadId: string; turnId: string }) => Promise<{
      threadId: typeof threadId;
      turnId: typeof turnId;
      native?: { harness?: string; nativeThreadId: typeof nativeThreadId; nativeTurnId: typeof nativeTurnId };
    } | null>;
    signal?: AbortSignal;
    refresh?: OpenCodeManagedSessionController["refresh"];
    workingRecords?: OpenCodeThreadOperationsOptions["readWorkingRecords"];
    collect?: OpenCodeThreadOperationsOptions["collectInputContext"];
    listingMarks?: OpenCodeThreadOperationsOptions["listingMarks"];
  } = {},
) {
  const readPage = lifecycle.readPage ?? (async () => ({
    thread: { id: threadId, turns: [{ id: turnId, status: "inProgress", items: [] }] },
  }));
  const owner: OpenCodeThreadOperations = new OpenCodeThreadOperations({
    reconciliation: { reconcile: (input, signal) => owner.reconcile({ ...input, gapIds: [] }, signal ?? new AbortController().signal) },
    readProviderCursor: async () => undefined,
    readTurnNativeSessions: async () => [nativeThreadId],
    acquire: async () => {
      const value = client as { session?: Record<string, unknown>; message?: Record<string, unknown> };
      return {
        ...value,
        // Usage hydration lists messages at turn edges; tests that do not care see an empty session.
        message: { list: async () => ({ data: [], cursor: {} }), ...value.message },
        session: {
          active: async () => ({}),
          get: async () => session,
          inbox: { list: async () => [] },
          switchModel: async () => undefined,
          ...value.session,
        },
      } as never;
    },
    observe: lifecycle.observe ?? (async () => undefined),
    identities: {
      findNativeThread: ({ nativeThreadId: candidate }: { nativeThreadId: string }) =>
        candidate === nativeThreadId ? { threadId } : null,
      resolve: async () => ({
        threadId,
        projectId: ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003"),
        projectRoot: "C:/repo",
        bindings: [{
          harness: "opencode",
          nativeLocation: "C:/repo",
          nativeThreadId,
          pending: false,
          turnIndex: 0,
        }],
      }),
      resolveTurn: lifecycle.resolveTurn ?? (async ({ turnId: requestedTurnId }: { turnId: string }) => ({
        threadId,
        turnId: WorkbenchTurnIdSchema.parse(requestedTurnId),
        native: { harness: "opencode", nativeLocation: "C:/repo", nativeThreadId, nativeTurnId },
      })),
    } as never,
    projects: {
      resolveProjectById: async () => ({
        id: ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003"),
        rootPath: "C:/repo",
      }),
      resolveAgentEndpointProjectFromCwd: async () => ({
        project: {
          id: ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003"),
          rootPath: "C:/repo",
        },
      }),
    } as never,
    state: withAppliedProfile({
      controller: { getCanonicalThreadEntry: async () => null },
      installCreatedProfile: async () => undefined,
      recordAppliedTurnProfile: async () => undefined,
      ...state,
    }) as never,
    managed: {
      creation: () => ({
        metadata: { workbench: { managed: true, provider: "opencode", version: 1 } },
        permissions: [],
      }),
      refresh: lifecycle.refresh ?? (async () => undefined),
    },
    questionnaires: lifecycle.questionnaires as never ?? {
      canDeliver: () => false,
      deliver: async () => null,
      interruptRetainingQuestionnaire: async (
        _threadId: string,
        _requestKey: string,
        interrupt: () => Promise<boolean>,
      ) => interrupt(),
    } as never,
    transcript: transcript as never,
    reader: {
      readPage,
      readListing: lifecycle.readListing ?? (async () => (await readPage() as { thread: object }).thread),
      latestTurn: lifecycle.latestTurn ?? (async () => null),
    } as never,
    signal: lifecycle.signal ?? new AbortController().signal,
    readWorkingRecords: lifecycle.workingRecords ?? (async () => []),
    collectInputContext: lifecycle.collect ?? (async () => undefined),
    listingMarks: lifecycle.listingMarks ?? { read: async () => null, write: async () => undefined },
  });
  return owner;
}

test("cold opencode reads hydrate active canonical turns before sidebar projection", async () => {
  let hydrated = false;
  const thread = {
    id: threadId, cwd: "C:/repo", name: "Thread", status: "active", updatedAt: 2,
    turns: [{ id: turnId, status: "inProgress", items: [] }],
  };
  const owner = operations({
    session: { list: async () => ({ data: [session], cursor: {} }) },
  }, {
    record: async () => ({ threadId, latestTurnId: null }),
  }, {}, {
    readPage: async () => ({ thread }),
    resolveTurn: async ({ threadId: requestedThreadId, turnId: requestedTurnId }) => {
      assert.equal(requestedThreadId, threadId);
      assert.equal(requestedTurnId, turnId);
      hydrated = true;
      return { threadId, turnId };
    },
  });
  const project = (value: object) => normalizeProviderSidebarEntry("opencode", value, {
    knownThread: () => ({ threadId }),
    knownTurn: () => {
      if (!hydrated) throw new Error("Canonical turn identity has not been hydrated.");
      return { turnId };
    },
  });

  const readEntry = project(await owner.read(threadId));
  assert.ok(readEntry?.entryKind === "thread");
  assert.equal(readEntry.lifecycle.kind, "working");
  hydrated = false;
  const listed = await owner.list({ cwd: "C:/repo", cursor: null, limit: 50, archived: false, background: true });
  assert.equal(listed.data.length, 1);
  const listedEntry = project(listed.data[0]!);
  assert.ok(listedEntry?.entryKind === "thread");
  assert.equal(listedEntry.lifecycle.kind, "working");

  const missing = operations({}, {
    record: async () => ({ threadId, latestTurnId: null }),
  }, {}, {
    readPage: async () => ({ thread }),
    resolveTurn: async () => null,
  });
  await assert.rejects(missing.read(threadId), /canonical active turn does not belong/u);
});

test("listing records only sessions Workbench has no stored row for", async () => {
  let records = 0;
  let rowStored = false;
  const stored = { id: threadId, updatedAt: 1 / 1000, turns: [] };
  const owner = operations({
    session: { list: async () => ({ data: [session], cursor: {} }) },
  }, {
    record: async () => { records += 1; return { threadId, latestTurnId: null }; },
  }, {}, {
    readPage: async () => { throw new Error("Listing must not read transcript pages."); },
    readListing: async () => {
      if (records === 0 && !rowStored) throw new WorkbenchTranscriptRecoveryRequiredError("no row");
      return stored;
    },
  });
  const list = () => owner.list({ cwd: "C:/repo", cursor: null, limit: 50, archived: false, background: true });
  assert.deepEqual((await list()).data, [stored]);
  assert.equal(records, 1, "a known session without a stored row is recorded");
  rowStored = true;
  await list();
  assert.equal(records, 1, "a stored session is not recorded again, even when the provider's time differs");
});

test("a listing pages only sessions changed since the last listing that finished", async () => {
  const listed = (updated: number) => ({ ...session, id: `changed-${updated}`, time: { created: 1, updated } });
  let sessions = [5, 4, 3, 2, 1].map(listed);
  const nativeCursors: Array<string | undefined> = [];
  let interruptAt: string | null = null;
  const marks = new Map<string, number>();
  const owner = operations({
    session: {
      list: async ({ cursor }: { cursor?: string }) => {
        nativeCursors.push(cursor);
        if (cursor !== undefined && cursor === interruptAt) throw new Error("listing interrupted");
        const start = cursor ? Number(cursor) : 0;
        return { data: sessions.slice(start, start + 2), cursor: start + 2 < sessions.length ? { next: String(start + 2) } : {} };
      },
    },
  }, { record: async () => ({ threadId, latestTurnId: null }) }, {}, {
    readListing: async () => ({ id: threadId, turns: [] }),
    listingMarks: { read: async key => marks.get(key) ?? null, write: async (key, updatedAt) => { marks.set(key, updatedAt); } },
  });
  const listAll = async () => {
    nativeCursors.length = 0;
    let cursor: string | null = null;
    let rows = 0;
    let partial = false;
    do {
      const page = await owner.list({ cwd: "C:/repo", cursor, limit: 2, archived: false, background: true });
      rows += page.data.length;
      partial ||= page.partial === true;
      cursor = page.nextCursor;
    } while (cursor);
    return { rows, partial, nativePages: nativeCursors.length };
  };
  assert.deepEqual(await listAll(), { rows: 5, partial: false, nativePages: 3 }, "the first listing walks every session");
  sessions = [6, 5, 4, 3, 2, 1].map(listed);
  assert.deepEqual(await listAll(), { rows: 2, partial: true, nativePages: 2 },
    "the next listing stops at the first session older than the newest one the previous listing saw");
  sessions = [8, 7, 6, 5, 4, 3, 2, 1].map(listed);
  interruptAt = "2";
  await assert.rejects(listAll(), /listing interrupted/u);
  interruptAt = null;
  assert.deepEqual(await listAll(), { rows: 3, partial: true, nativePages: 2 },
    "an interrupted listing leaves the mark, so nothing between them is skipped");
  sessions = [7, 6, 5, 4, 3, 2, 1].map(listed);
  assert.deepEqual(await listAll(), { rows: 0, partial: true, nativePages: 1 });
  assert.deepEqual([...marks.values()], [8], "losing the newest session never moves the mark back");
});

test("latest turn reads stored state without re-recording the live session", async () => {
  // Liveness rereads latestTurn after every live commit; a re-record here commits again and loops.
  let providerReads = 0;
  let records = 0;
  const stored = { id: turnId, status: "inProgress" };
  const owner = operations({
    message: { list: async () => { providerReads += 1; return { data: [], cursor: {} }; } },
  }, {
    record: async () => { records += 1; return { threadId, latestTurnId: turnId }; },
  }, {}, {
    latestTurn: async requested => requested === threadId ? stored : null,
  });
  assert.equal(await owner.latestTurn(threadId), stored);
  assert.equal(records, 0);
  assert.equal(providerReads, 0);
});

test("admits a created session into thread state with its captured profile", async () => {
  const profile = {
    kind: "profile" as const,
    profileId: "profile",
    settings: {
      agentPath: null,
      harness: "opencode" as const,
      model: "opencode/muse-spark-1.3-contributor-free",
      reasoningEffort: null,
      serviceTier: null,
    },
  };
  const thread = {
    id: threadId,
    cwd: "C:/repo",
    harness: "opencode" as const,
    name: "Thread",
    preview: "",
    status: { type: "idle" as const },
    turns: [],
    updatedAt: 2,
  };
  const installed: object[] = [];
  const admittedOwners: object[] = [];
  const owner = operations({
    session: { create: async () => session },
  }, {
    record: async (_session: object, _messages: object[], project: object) => {
      admittedOwners.push(project);
      return { threadId, latestTurnId: null };
    },
  }, {
    installCreatedProfile: async (...input: object[]) => { installed.push(input); },
  });
  Object.assign(owner, {
    read: async () => thread,
  });

  assert.equal(await owner.create({
    cwd: "C:/repo",
    profile,
    projectRoots: ["C:/repo"],
    projectLocation: { id: ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003"),
      rootPath: "C:/repo", launchId: "84f3661a-1ba2-4191-8118-851255a5f1de" },
  }), thread);
  assert.deepEqual(admittedOwners, [{
    id: ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003"),
    rootPath: "C:/repo", launchId: "84f3661a-1ba2-4191-8118-851255a5f1de",
  }]);
  assert.deepEqual(installed, [["opencode", thread, profile]]);
});

test("an early created event waits for captured session ownership before history admission", async () => {
  let release!: (value: typeof session) => void;
  const creating = new Promise<typeof session>(resolve => { release = resolve; });
  let syncEntered!: () => void;
  const entered = new Promise<void>(resolve => { syncEntered = resolve; });
  let finishSync!: () => void;
  const syncing = new Promise<void>(resolve => { finishSync = resolve; });
  let records = 0;
  const owner = operations({
    session: { create: async () => await creating },
  }, {
    record: async () => { records += 1; return { threadId, latestTurnId: null }; },
  });
  let synced = 0;
  Object.assign(owner, {
    read: async () => ({ id: threadId, cwd: "C:/repo" }),
    syncNative: async () => {
      assert.ok(records >= 1);
      synced += 1;
      syncEntered();
      await syncing;
      return { threadId };
    },
  });
  const launch = owner.create({
    cwd: "C:/repo",
    profile: {
      kind: "custom",
      settings: { agentPath: null, harness: "opencode", model: "",
        reasoningEffort: null, serviceTier: null },
    },
  });
  assert.equal(await owner.syncCreatedNative(nativeThreadId), null);
  assert.equal(records, 0);
  release(session);
  try {
    await entered;
    assert.equal(owner.hasPendingWork(), true, "deferred admission is still part of creation lifecycle");
  } finally { finishSync(); }
  await launch;
  assert.ok(records >= 1);
  assert.equal(synced, 1);
});

test("fails a public read when no OpenCode binding exists", async () => {
  const owner = new OpenCodeThreadOperations({
    reconciliation: { reconcile: async () => { throw new Error("Unexpected recovery"); } },
    readWorkingRecords: async () => [],
    readProviderCursor: async () => undefined,
    readTurnNativeSessions: async () => [],
    acquire: async () => ({}) as never,
    observe: async () => undefined,
    identities: { resolve: async () => null } as never,
    projects: {} as never,
    state: {} as never,
    managed: {
      creation: () => ({
        metadata: { workbench: { managed: true, provider: "opencode", version: 1 } },
        permissions: [],
      }),
      refresh: async () => undefined,
    },
    questionnaires: {
      canDeliver: () => false,
      deliver: async () => null,
      interruptRetainingQuestionnaire: async (
        _threadId: string,
        _requestKey: string,
        interrupt: () => Promise<boolean>,
      ) => interrupt(),
    } as never,
    transcript: {} as never,
    reader: {} as never,
    signal: new AbortController().signal,
    collectInputContext: async () => undefined,
    listingMarks: { read: async () => null, write: async () => undefined },
  });
  await assert.rejects(owner.read("missing"), /identity is unavailable/u);
});

test("opening a 200-page session records only the latest complete turn", async () => {
  const requests: object[] = [];
  let recorded: string[] = [];
  const owner = operations({
    session: { get: async () => session },
    message: {
      list: async (input: { cursor?: string }) => {
        requests.push(input);
        const page = Number(input.cursor ?? 0);
        return {
          data: [
            { id: `assistant-${page}`, type: "assistant", agent: "agent", model: { id: "m", providerID: "p" }, content: [], time: { created: 2, completed: 3 } },
            { id: `user-${page}`, type: "user", text: "hello", time: { created: 1 } },
          ],
          cursor: page < 199 ? { next: String(page + 1) } : {},
        };
      },
    },
  }, {
    record: async (_session: object, messages: Array<{ id: string }>) => {
      recorded = messages.map(message => message.id);
      return { threadId, latestTurnId: turnId };
    },
  });

  await owner.syncNative(nativeThreadId);
  assert.equal(requests.length, 1);
  assert.deepEqual(recorded, ["user-0", "assistant-0"]);
});

test("provider-owned active execution submits a steer once with native steer delivery", async () => {
  const prompts: object[] = [];
  const steerObservations: Array<{ clientUserMessageId: string | null; status: string }> = [];
  const owner = operations({
    session: {
      prompt: async (input: object) => {
        prompts.push(input);
        return {
          id: "inbox",
          sessionID: nativeThreadId,
          time: { created: 3 },
          type: "user",
          payload: { text: "please continue" },
          delivery: "steer",
        };
      },
    },
  }, {
    recordSteer: async (entry: { clientUserMessageId: string | null; status: string }) => { steerObservations.push(entry); },
  });

  const result = await owner.submit({
    threadId,
    clientMessageId: "00000000-0000-4000-8000-000000000010",
    input: [{ type: "text", text: "please continue", text_elements: [] }],
    intent: "continue",
  });

  const submitted = prompts[0] as {
    id: string;
    metadata: { workbench: {
      clientMessageId: string;
      delivery: string;
      input: object[];
      itemId: string;
      version: number;
    } };
  };
  assert.deepEqual({
    ...submitted,
    metadata: {
      workbench: {
        ...submitted.metadata.workbench,
        itemId: "<uuid>",
      },
    },
  }, {
    sessionID: nativeThreadId,
    id: "msg_00000000-0000-4000-8000-000000000010",
    text: "please continue",
    delivery: "steer",
    metadata: {
      workbench: {
        version: 1,
        delivery: "steer",
        turnId,
        itemId: "<uuid>",
        clientMessageId: "00000000-0000-4000-8000-000000000010",
        input: [{ type: "text", text: "please continue", text_elements: [] }],
      },
    },
  });
  assert.match(submitted.metadata.workbench.itemId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  assert.deepEqual(result, { kind: "steered", turnId });
  assert.equal(steerObservations.length, 1);
  assert.deepEqual(steerObservations.map(entry => ({
    clientUserMessageId: entry.clientUserMessageId,
    status: entry.status,
  })), [{
    clientUserMessageId: "00000000-0000-4000-8000-000000000010",
    status: "pending",
  }]);
});

test("browse screenshot delivers the marked image as a steer into the live turn", async () => {
  const prompts: Array<{
    delivery: string;
    files?: Array<{ uri: string }>;
    metadata: { workbench: { input: object[] } };
    text: string;
  }> = [];
  const steers: Array<{ input: object[] }> = [];
  const owner = operations({
    session: {
      prompt: async (input: never) => {
        prompts.push(input);
        return { id: "inbox", sessionID: nativeThreadId, time: { created: 3 }, type: "user" };
      },
    },
  }, {
    recordSteer: async (entry: { input: object[] }) => { steers.push(entry); },
  });

  const imageUrl = "data:image/png;base64,AAAA";
  const result = await owner.browse.screenshot({ threadId, turnId, imageUrl });

  assert.deepEqual(result, { kind: "steered", turnId });
  assert.equal(prompts.length, 1);
  const prompt = prompts[0]!;
  assert.equal(prompt.delivery, "steer");
  assert.equal(prompt.text, createAgentScreenshotSteerText());
  assert.deepEqual(prompt.files, [{ uri: imageUrl, name: "#[attach:1]" }]);
  assert.deepEqual(prompt.metadata.workbench.input, [
    { type: "text", text: createAgentScreenshotSteerText(), text_elements: [] },
    { type: "image", url: imageUrl },
  ]);
  assert.deepEqual(steers.map(entry => entry.input), [prompt.metadata.workbench.input]);
});

test("browse screenshot sends nothing unless this session's own live turn is its target", async () => {
  const otherSession = NativeThreadIdSchema.parse("claude-session");
  const cases = {
    "latest turn runs in another provider's session": {
      resolveTurn: async () => ({ threadId, turnId, native: { harness: "claude", nativeThreadId: otherSession, nativeTurnId } }),
    },
    "no live turn": { readPage: async () => ({ thread: { turns: [{ id: turnId, status: "completed", items: [] }] } }) },
  } as const;
  for (const [name, lifecycle] of Object.entries(cases)) {
    const prompts: object[] = [];
    const owner = operations({
      session: {
        prompt: async (input: object) => {
          prompts.push(input);
          return { id: "inbox", sessionID: nativeThreadId, time: { created: 3 }, type: "user" };
        },
      },
    }, {
      recordSteer: async () => undefined,
      record: async () => ({ threadId, latestTurnId: turnId }),
    }, {}, lifecycle as never);
    await assert.rejects(owner.browse.screenshot({ threadId, turnId, imageUrl: "data:image/png;base64,AAAA" }), /turn/u, name);
    assert.deepEqual(prompts, [], `${name}: the session is never prompted, so no turn starts`);
  }
});

test("managed prompt refresh receives the canonical subagent name rather than native session metadata", async () => {
  const names: Array<string | null | undefined> = [];
  const owner = operations({
    session: { prompt: async () => ({
      id: "inbox", sessionID: nativeThreadId, time: { created: 3 },
      type: "user", payload: { text: "work" }, delivery: "steer",
    }) },
  }, { recordSteer: async () => undefined }, {
    controller: { getCanonicalThreadEntry: async () => ({
      entryKind: "subagent", name: "mira",
      lifecycle: { kind: "needsAttention", reason: "noActiveTurn", settled: false },
      profile: { settings: { harness: "opencode", model: null, agentPath: null } },
    }) },
  }, { refresh: async input => { names.push(input.subagentName); } });
  await owner.submit({
    threadId, clientMessageId: "child-audience", intent: "continue",
    input: [{ type: "text", text: "work", text_elements: [] }],
  });
  assert.deepEqual(names, ["mira"]);
});

function profiledOperations(options: { sessionModel?: object; effort: string | null; model?: string | null }) {
  const calls: Array<{ method: string; model?: object }> = [];
  const pending = Promise.withResolvers<object>();
  const owner = operations({
    session: {
      create: async (input: { model?: object }) => {
        calls.push({ method: "create", model: input.model });
        return { ...session, id: "created-session" };
      },
      get: async () => ({ ...session, model: options.sessionModel }),
      prompt: async () => {
        calls.push({ method: "prompt" });
        return await pending.promise;
      },
      switchModel: async (input: { model: object }) => { calls.push({ method: "switchModel", model: input.model }); },
    },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId }),
    recordSteer: async () => undefined,
  }, {
    controller: {
      getCanonicalThreadEntry: async () => ({
        entryKind: "thread",
        profile: { settings: { harness: "opencode", model: options.model === undefined ? "go/flash" : options.model, reasoningEffort: options.effort, agentPath: null } },
      }),
      recordAcceptedSelection: async () => undefined,
    },
  }, { readPage: async () => ({ thread: { turns: [] } }) });
  Object.assign(owner, { read: async () => ({ turns: [{ id: turnId, items: [], status: "inProgress" }] }) });
  const submit = async (intent: "newTurn" | "continue") => await owner.submit({
    threadId, clientMessageId: "00000000-0000-4000-8000-000000000011", intent,
    input: [{ type: "text", text: "work", text_elements: [] }],
  });
  return { calls, owner, submit };
}

test("a new turn moves the session onto its profile's model and effort before prompting", async () => {
  const { calls, submit } = profiledOperations({ sessionModel: { providerID: "go", id: "flash" }, effort: "low" });
  await submit("newTurn");
  assert.deepEqual(calls, [
    { method: "switchModel", model: { providerID: "go", id: "flash", variant: "low" } },
    { method: "prompt" },
  ]);
});

test("a new turn already on its profile's model and effort switches nothing", async () => {
  for (const [sessionModel, effort] of [
    [{ providerID: "go", id: "flash", variant: "low" }, "low"],
    [{ providerID: "go", id: "flash" }, null],
    [{ providerID: "go", id: "flash", variant: "default" }, null],
  ] as const) {
    const { calls, submit } = profiledOperations({ sessionModel, effort });
    await submit("newTurn");
    assert.deepEqual(calls, [{ method: "prompt" }]);
  }
});

test("a profile with no model leaves the session's choice alone", async () => {
  const { calls, submit } = profiledOperations({ sessionModel: { providerID: "go", id: "flash", variant: "low" }, effort: "high", model: null });
  await submit("newTurn");
  assert.deepEqual(calls, [{ method: "prompt" }]);
});

test("a new turn applies the profile its admission resolves, not a stale saved snapshot of the linked profile", async () => {
  const switched: object[] = [];
  const settings = { harness: "opencode", agentPath: null, reasoningEffort: null, serviceTier: null };
  const owner = operations({
    session: {
      get: async () => ({ ...session, model: { providerID: "go", id: "flash" } }),
      prompt: async () => ({}),
      switchModel: async (input: { model: object }) => { switched.push(input.model); },
    },
  }, { record: async () => ({ threadId, latestTurnId: turnId }) }, {
    controller: {
      getCanonicalThreadEntry: async () => ({ entryKind: "thread", profile: { kind: "profile", profileId: "linked", settings: { ...settings, model: "go/flash" } } }),
      withComposerProfileAdmission: async (
        _slot: unknown, _harness: string,
        admit: (resolved: { selection: object; subagentName: null }) => Promise<{ accepted: boolean; result: unknown }>,
      ) => ({
        ...await admit({ selection: { kind: "profile", profileId: "linked", settings: { ...settings, model: "go/pro" } }, subagentName: null }),
        profilePersistenceError: null,
      }),
    },
  }, { readPage: async () => ({ thread: { turns: [] } }) });
  Object.assign(owner, { read: async () => ({ turns: [{ id: turnId, items: [], status: "inProgress" }] }) });
  await owner.submit({ threadId, clientMessageId: "linked", intent: "newTurn", input: [{ type: "text", text: "work", text_elements: [] }] });
  await owner.settle();
  assert.deepEqual(switched, [{ providerID: "go", id: "pro" }]);
});

test("a steer keeps the running turn's model and effort", async () => {
  const { calls, submit } = profiledOperations({ sessionModel: { providerID: "go", id: "flash" }, effort: "low" });
  await submit("newTurn");
  calls.length = 0;
  void submit("continue");
  await new Promise(setImmediate);
  assert.deepEqual(calls, [{ method: "prompt" }]);
});

test("a compaction's fresh session keeps the profile's effort", async () => {
  const { calls, owner, submit } = profiledOperations({ sessionModel: { providerID: "go", id: "flash", variant: "low" }, effort: "low" });
  await submit("newTurn");
  await owner.replaceSession(threadId).catch(() => undefined);
  assert.deepEqual(calls.find(call => call.method === "create")?.model, { providerID: "go", id: "flash", variant: "low" });
});

test("a created session starts on its profile's effort", async () => {
  const { calls, owner } = profiledOperations({ effort: "high" });
  await owner.create({
    cwd: "C:/repo",
    profile: { kind: "profile", profileId: "profile", settings: { agentPath: null, harness: "opencode", model: "go/flash", reasoningEffort: "high", serviceTier: null } },
    projectRoots: ["C:/repo"],
    projectLocation: { id: ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003"), rootPath: "C:/repo", launchId: "84f3661a-1ba2-4191-8118-851255a5f1de" },
  });
  assert.deepEqual(calls, [{ method: "create", model: { providerID: "go", id: "flash", variant: "high" } }]);
});

const unfinished: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "noActiveTurn", settled: false };

test("execution outlives submission and only terminal execution releases the idle boundary", async () => {
  const pending = Promise.withResolvers<object>();
  const owner = operations({
    session: { prompt: async () => pending.promise },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, { record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "inProgress" }) });
  await owner.submit({ threadId, clientMessageId: "idle-boundary", intent: "newTurn",
    input: [{ type: "text", text: "work", text_elements: [] }] });
  assert.equal(owner.hasPendingWork(), true);
  pending.resolve({});
  await owner.settle();
  assert.equal(owner.hasPendingWork(), true);
  owner.markExecutionSettled(nativeThreadId);
  assert.equal(owner.hasPendingWork(), false);
});

test("live usage reports each latest model step while preserving cumulative accounting", async () => {
  const recorded: Array<{
    current: object;
    last: object;
    model: object | null;
    nativeLocation: string;
    modelContextWindow: number | null;
    canCommit(): boolean;
  }> = [];
  const firstTotal = {
    cacheWriteInputTokens: 1, cachedInputTokens: 2, inputTokens: 13,
    outputTokens: 4, reasoningOutputTokens: 1, totalTokens: 17,
  };
  const owner = operations({
    session: { get: async () => ({
      ...session,
      tokens: { input: 10, output: 3, reasoning: 1, cache: { read: 2, write: 1 } },
    }) },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "inProgress" }),
    recordContextUsage: async (input: typeof recorded[number] & { threadId: string }) => {
      recorded.push(input);
      return {
        last: input.last,
        total: {
          cacheWriteInputTokens: 2, cachedInputTokens: 3, inputTokens: 21,
          outputTokens: 6, reasoningOutputTokens: 1, totalTokens: 27,
        },
        modelContextWindow: input.modelContextWindow,
      };
    },
  }, {}, {
    readPage: async () => ({ thread: {
      turns: [{ id: turnId, status: "inProgress", items: [] }],
      tokenUsage: { last: firstTotal, total: firstTotal, modelContextWindow: 200_000 },
    } }),
  });
  owner.markExecutionStarted(nativeThreadId);
  await owner.syncNative(nativeThreadId);
  const usage = await owner.recordUsage(nativeThreadId, {
    input: 16, output: 5, reasoning: 1, cache: { read: 3, write: 2 },
  }, 4);
  assert.equal(usage?.threadId, threadId);
  assert.equal(usage?.turnId, turnId);
  assert.equal(recorded.length, 1);
  assert.deepEqual(recorded[0], {
    threadId,
    last: {
      cacheWriteInputTokens: 1, cachedInputTokens: 1, inputTokens: 8,
      outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 10,
    },
    current: { input: 16, output: 5, reasoning: 1, cache: { read: 3, write: 2 } },
    model: null,
    nativeLocation: "C:/repo",
    modelContextWindow: 200_000,
    canCommit: recorded[0]!.canCommit,
  });
  assert.equal(recorded[0]?.canCommit(), true);
  const secondUsage = await owner.recordUsage(nativeThreadId, {
    input: 20, output: 7, reasoning: 2, cache: { read: 4, write: 3 },
  }, 5);
  assert.equal(secondUsage?.contextTokens, 6);
  assert.deepEqual(secondUsage?.tokenUsage.last, {
    cacheWriteInputTokens: 1, cachedInputTokens: 1, inputTokens: 6,
    outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 9,
  });
  assert.equal(recorded.length, 2);
  assert.deepEqual(recorded[1]?.last, {
    cacheWriteInputTokens: 1, cachedInputTokens: 1, inputTokens: 6,
    outputTokens: 3, reasoningOutputTokens: 1, totalTokens: 9,
  });
});

test("reconnected live usage continues from the persisted cumulative checkpoint", async () => {
  const total = {
    cacheWriteInputTokens: 2, cachedInputTokens: 3, inputTokens: 21,
    outputTokens: 6, reasoningOutputTokens: 1, totalTokens: 27,
  };
  const last = {
    cacheWriteInputTokens: 1, cachedInputTokens: 1, inputTokens: 8,
    outputTokens: 2, reasoningOutputTokens: 0, totalTokens: 10,
  };
  let checkpoint: object | null = null;
  const owner = operations({
    session: { get: async () => ({
      ...session,
      tokens: { input: 16, output: 5, reasoning: 1, cache: { read: 3, write: 2 } },
    }) },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "inProgress" }),
    recordContextUsage: async (input: { last: object }) => {
      checkpoint = input.last;
      return { last, total, modelContextWindow: 200_000 };
    },
  }, {}, {
    readPage: async () => ({ thread: {
      turns: [{ id: turnId, status: "inProgress", items: [] }],
      tokenUsage: { last, total, modelContextWindow: 200_000 },
    } }),
  });
  await owner.syncNative(nativeThreadId);
  await owner.recordUsage(nativeThreadId, {
    input: 16, output: 5, reasoning: 1, cache: { read: 3, write: 2 },
  }, 5);
  assert.deepEqual(checkpoint, {
    cacheWriteInputTokens: 0, cachedInputTokens: 0, inputTokens: 0,
    outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
  });
});

test("execution events are accepted once per durable sequence", async () => {
  const owner = operations({ message: { list: async () => ({ data: [], cursor: {} }) } }, {
    record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "completed" }),
  });
  await owner.syncNative(nativeThreadId);
  assert.equal(owner.acceptExecutionEvent(nativeThreadId, 10), true);
  assert.equal(owner.acceptExecutionEvent(nativeThreadId, 10), false);
  assert.equal(owner.acceptExecutionEvent(nativeThreadId, 9), false);
  await owner.settle();
});

test("a submission refreshes its workflow instructions once, and Workbench context collected at its boundary leads the prompt", async () => {
  const refreshes: Parameters<OpenCodeManagedSessionController["refresh"]>[0][] = [];
  const prompts: string[] = [];
  const owner = operations({
    session: { prompt: async (input: { text: string }) => { prompts.push(input.text); return {}; } },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, { record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "completed" }) },
  { controller: { getCanonicalThreadEntry: async () => ({ entryKind: "thread", lifecycle: unfinished }) } },
  {
    refresh: async input => { refreshes.push(input); },
    collect: async (_threadId, _trigger, deliver) => { deliver("<wb:activated-skills>react</wb:activated-skills>"); },
  });
  await owner.submit({ threadId, clientMessageId: "user", intent: "newTurn",
    input: [{ type: "text", text: "build it", text_elements: [] }], context: { workflowIds: ["default"] } });
  assert.equal(refreshes.length, 1);
  assert.deepEqual(refreshes[0]!.workflowIds, ["default"]);
  assert.match(prompts[0]!, /^<wb:activated-skills>react<\/wb:activated-skills>\n\nbuild it/u);
  await owner.settle();
});

test("late history synchronisation cannot replace a newly admitted turn", async () => {
  const reading = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const nextTurn = WorkbenchTurnIdSchema.parse("new-turn");
  let delayHistory = false;
  const owner = operations({
    session: { prompt: async () => ({}) },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async (_session: object, messages: object[]) => {
      if (messages.length) return { threadId, latestTurnId: nextTurn, latestTurnState: "inProgress" };
      if (delayHistory) { reading.resolve(); await release.promise; }
      return { threadId, latestTurnId: turnId, latestTurnState: "completed" };
    },
  });
  await owner.syncNative(nativeThreadId);
  delayHistory = true;
  const history = owner.syncNative(nativeThreadId);
  await reading.promise;
  await owner.submit({ threadId, clientMessageId: "new", intent: "newTurn",
    input: [{ type: "text", text: "new direction", text_elements: [] }] });
  release.resolve();
  await history;
  assert.equal(owner.currentTurn(nativeThreadId)?.turnId, nextTurn);
  await owner.settle();
});

test("a late rejected prompt cannot make a newer active turn idle", async () => {
  const first = Promise.withResolvers<never>();
  const deliveries: string[] = [];
  let roots = 0;
  const owner = operations({
    session: { prompt: async (input: { delivery: string }) => {
      deliveries.push(input.delivery);
      if (deliveries.length === 1) return first.promise;
      return {};
    } },
  }, {
    record: async () => ({ threadId, latestTurnId: WorkbenchTurnIdSchema.parse(`root-${++roots}`) }),
    recordSteer: async () => undefined,
  });
  for (const id of ["first", "second"]) await owner.submit({
    threadId, clientMessageId: id, intent: "newTurn",
    input: [{ type: "text", text: id, text_elements: [] }],
  });
  first.reject(new Error("old prompt rejected"));
  await owner.settle();
  await owner.submit({ threadId, clientMessageId: "steer", intent: "continue",
    input: [{ type: "text", text: "new direction", text_elements: [] }] });
  assert.deepEqual(deliveries, ["queue", "queue", "steer"]);
  await owner.settle();
});

test("admits a root turn directly without rereading provider history", async () => {
  const previousTurnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000020");
  const recorded: Array<{ session: object; messages: object[] }> = [];
  let owner!: OpenCodeThreadOperations;
  let ownerAtPrompt: object | null = null;
  owner = operations({
    session: {
      get: async () => session,
      prompt: async () => {
        ownerAtPrompt = owner.currentTurn(nativeThreadId);
        return {
          id: "inbox",
          sessionID: nativeThreadId,
          time: { created: 3 },
          type: "user",
          payload: { text: "hello" },
          delivery: "queue",
        };
      },
    },
  }, {
    record: async (nativeSession: object, messages: object[]) => {
      recorded.push({ session: nativeSession, messages });
      return { threadId, latestTurnId: turnId };
    },
  }, {}, {
    readPage: async () => ({
      thread: { turns: [{ id: previousTurnId, status: "completed", items: [] }] },
    }),
  });
  Object.assign(owner, {
    read: async () => ({ turns: [{ id: turnId, status: "inProgress", items: [] }] }),
  });

  const result = await owner.submit({
    threadId,
    clientMessageId: "client-message",
    input: [{ type: "text", text: "hello", text_elements: [] }],
    intent: "newTurn",
    context: { workflowIds: [] },
  });

  assert.equal(recorded.length, 1);
  assert.deepEqual(ownerAtPrompt, { threadId, turnId });
  assert.equal(recorded[0]!.session, session);
  const recordedMessage = recorded[0]!.messages[0] as {
    id: string; text: string; time: { created: unknown }; type: string;
  };
  assert.deepEqual({
    id: recordedMessage.id,
    text: recordedMessage.text,
    type: recordedMessage.type,
  }, { id: "msg_client-message", text: "hello", type: "user" });
  assert.equal(typeof recordedMessage.time.created, "number");
  assert.deepEqual(result, {
    kind: "started",
    turn: { id: turnId, status: "inProgress", items: [] },
  });
});

test("provider-owned idle execution starts an ordinary continuation", async () => {
  const prompts: Array<{ delivery: string }> = [];
  const owner = operations({
    session: {
      get: async () => ({ ...session, outcome: "succeeded" }),
      prompt: async (input: { delivery: string }) => {
        prompts.push(input);
        return { id: "inbox", sessionID: nativeThreadId, time: { created: 3 }, type: "user" };
      },
    },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId }),
  });
  Object.assign(owner, {
    read: async () => ({ turns: [{ id: turnId, status: "inProgress", items: [] }] }),
  });

  const result = await owner.submit({
    threadId,
    clientMessageId: "client-message",
    input: [{ type: "text", text: "hello", text_elements: [] }],
    intent: "continue",
  });

  assert.equal(prompts[0]?.delivery, "queue");
  assert.equal(result.kind, "started");
});

test("provider reload treats a surviving managed inbox prompt as active execution ownership", async () => {
  const prompts: Array<{ delivery: string }> = [];
  const steerObservations: object[] = [];
  const owner = operations({
    session: {
      get: async () => ({ ...session, outcome: "failed" }),
      inbox: {
        list: async () => [{
          id: "pending-inbox",
          sessionID: nativeThreadId,
          time: { created: 2 },
          type: "user",
          payload: {
            text: "earlier work",
            metadata: { workbench: { version: 1 } },
          },
          delivery: "queue",
        }],
      },
      prompt: async (input: { delivery: string }) => {
        prompts.push(input);
        return {
          id: "steer-inbox",
          sessionID: nativeThreadId,
          time: { created: 3 },
          type: "user",
          payload: { text: "please continue" },
          delivery: "steer",
        };
      },
    },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId }),
    recordSteer: async (entry: object) => { steerObservations.push(entry); },
  }, {}, {
    readPage: async () => ({
      thread: { turns: [{ id: turnId, status: "failed", items: [] }] },
    }),
  });

  const result = await owner.submit({
    threadId,
    clientMessageId: "00000000-0000-4000-8000-000000000010",
    input: [{ type: "text", text: "please continue", text_elements: [] }],
    intent: "continue",
  });

  assert.equal(prompts[0]?.delivery, "steer");
  assert.deepEqual(result, { kind: "steered", turnId });
  assert.equal(steerObservations.length, 1);
});

test("preserves a root when an ambiguous prompt failure still exists in the native inbox", async () => {
  let inboxReads = 0;
  let promptCalls = 0;
  const lifecycle: object[] = [];
  const owner = operations({
    session: {
      get: async () => ({ ...session, outcome: "failed" }),
      inbox: {
        list: async () => ++inboxReads === 1 ? [] : [{
          id: "msg_client-message",
          sessionID: nativeThreadId,
          time: { created: 3 },
          type: "user",
          payload: {
            text: "hello",
            metadata: { workbench: { version: 1 } },
          },
          delivery: "queue",
        }],
      },
      prompt: async () => {
        if (++promptCalls === 1) throw new Error("connection closed after admission");
        return { id: "steer", sessionID: nativeThreadId, time: { created: 4 }, type: "user" };
      },
    },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId }),
    recordSteer: async () => undefined,
  }, {}, {
    observe: async facts => { lifecycle.push(facts); },
    readPage: async () => ({
      thread: { turns: [{ id: turnId, status: "completed", items: [] }] },
    }),
  });
  Object.assign(owner, {
    read: async () => ({ turns: [{ id: turnId, status: "inProgress", items: [] }] }),
  });

  assert.equal((await owner.submit({
    threadId,
    clientMessageId: "client-message",
    input: [{ type: "text", text: "hello", text_elements: [] }],
    intent: "newTurn",
  })).kind, "started");
  await owner.settle();
  const continuation = await owner.submit({
    threadId,
    clientMessageId: "00000000-0000-4000-8000-000000000010",
    input: [{ type: "text", text: "continue", text_elements: [] }],
    intent: "continue",
  });

  assert.deepEqual(lifecycle, []);
  assert.deepEqual(continuation, { kind: "steered", turnId });
});

test("fails and releases a root when rejected prompt admission is absent from the native inbox", async () => {
  let promptCalls = 0;
  const deliveries: string[] = [];
  const lifecycle: WorkbenchProviderObservation[] = [];
  const owner = operations({
    session: {
      get: async () => ({ ...session, outcome: "failed" }),
      inbox: { list: async () => [] },
      prompt: async (input: { delivery: string }) => {
        deliveries.push(input.delivery);
        // dxlint-ignore es-no-throw-literal -- simulates non-Error provider throw
        if (++promptCalls === 1) throw { _tag: "ProviderAuthError", message: "This API key has expired." };
        return { id: "root", sessionID: nativeThreadId, time: { created: 4 }, type: "user" };
      },
    },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId }),
    recordSteer: async () => undefined,
  }, {}, {
    observe: async facts => { lifecycle.push(facts); },
    readPage: async () => ({
      thread: { turns: [{ id: turnId, status: "completed", items: [] }] },
    }),
  });
  Object.assign(owner, {
    read: async () => ({ turns: [{ id: turnId, status: "inProgress", items: [] }] }),
  });

  await owner.submit({
    threadId,
    clientMessageId: "client-message",
    input: [{ type: "text", text: "hello", text_elements: [] }],
    intent: "newTurn",
  });
  await owner.settle();
  const continuation = await owner.submit({
    threadId,
    clientMessageId: "next-message",
    input: [{ type: "text", text: "retry", text_elements: [] }],
    intent: "continue",
  });

  assert.equal(lifecycle.length, 1);
  const event = lifecycle[0]?.lifecycle?.event;
  assert.equal(event?.kind === "turnCompleted" && event.status, "failed");
  assert.match(event?.kind === "turnCompleted" && event.error || "", /This API key has expired\./);
  assert.deepEqual(deliveries, ["queue", "queue"]);
  assert.equal(continuation.kind, "started");
});

test("fails an admitted steer without failing its active turn when OpenCode rejects it", async () => {
  const steerObservations: Array<{ status: string }> = [];
  const owner = operations({
    session: {
      prompt: async () => {
        // dxlint-ignore es-no-throw-literal -- simulates non-Error provider throw
        throw {
          _tag: "InvalidRequestError",
          field: "model",
          kind: "validation",
          message: "The selected model is unavailable.",
        };
      },
    },
  }, {
    recordSteer: async (entry: { status: string }) => { steerObservations.push(entry); },
  });

  await assert.rejects(owner.submit({
    threadId,
    clientMessageId: "00000000-0000-4000-8000-000000000010",
    input: [{ type: "text", text: "hello", text_elements: [] }],
    intent: "continue",
  }), /selected model is unavailable/u);
  assert.deepEqual(steerObservations.map(entry => entry.status), ["pending", "failed"]);
});

test("owns provider rejection when root transcript admission fails", async () => {
  const owner = operations({
    session: {
      get: async () => session,
      prompt: async () => {
        throw new Error("provider rejected");
      },
    },
  }, {
    record: async () => {
      await Promise.resolve();
      throw new Error("transcript admission failed");
    },
  });

  await assert.rejects(owner.submit({
    threadId,
    clientMessageId: "client-message",
    input: [{ type: "text", text: "hello", text_elements: [] }],
    intent: "newTurn",
    context: { workflowIds: [] },
  }), /transcript admission failed/u);
  await owner.settle();
});

test("delivers a live Workbench questionnaire through the canonical waiter", async () => {
  const delivered: object[] = [];
  const owner = operations({}, {}, {}, {
    questionnaires: {
      canDeliver: (candidateThreadId: string, requestKey: string) =>
        candidateThreadId === threadId && requestKey === "request",
      deliver: async (input: object) => {
        delivered.push(input);
        return { requestKey: "request" };
      },
      interruptRetainingQuestionnaire: async () => false,
    },
  });
  const response = { answers: { scenario: { answers: ["continue"] } } };

  assert.equal(await owner.interactions.canDeliver(threadId, "request"), true);
  assert.equal(await owner.interactions.deliver({ threadId, requestKey: "request", response }), true);
  assert.deepEqual(delivered, [{ threadId, requestKey: "request", response }]);
});

test("retains a questionnaire while interrupting its exact OpenCode session", async () => {
  const calls: string[] = [];
  const owner = operations({
    session: {
      interrupt: async ({ sessionID }: { sessionID: string }) => {
        calls.push(`interrupt:${sessionID}`);
      },
      get: async () => session,
    },
    message: {
      list: async () => ({ data: [], cursor: {} }),
    },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId }),
    recordTurnState: async (input: { state: string }) => {
      calls.push(`state:${input.state}`);
    },
  }, {}, {
    questionnaires: {
      canDeliver: () => true,
      deliver: async () => null,
      interruptRetainingQuestionnaire: async (
        candidateThreadId: string,
        requestKey: string,
        interrupt: () => Promise<boolean>,
      ) => {
        calls.push(`retain:${candidateThreadId}:${requestKey}`);
        return interrupt();
      },
    },
  });

  assert.equal(await owner.interactions.interruptRetaining({
    threadId,
    turnId,
    requestKey: "request",
  }, async () => true), true);
  assert.deepEqual(calls, [
    `retain:${threadId}:request`,
    `interrupt:${nativeThreadId}`,
    "state:interrupted",
  ]);
});

test("accepted OpenCode roots record their applied model and keep storage failures as warnings", async context => {
  context.mock.method(console, "warn", () => undefined);
  const usage: string[] = [];
  const profile = { kind: "custom", settings: {
    harness: "opencode", model: "opencode-go/model", agentPath: null,    reasoningEffort: null, serviceTier: null,
  } };
  const make = (fail: boolean) => {
    const owner = operations({
      session: { prompt: async () => ({}) },
      message: { list: async () => ({ data: [], cursor: {} }) },
    }, { record: async () => ({ threadId, latestTurnId: turnId }) }, {
      controller: {
        getCanonicalThreadEntry: async () => ({ entryKind: "thread", profile }),
        recordAcceptedSelection: async (selection: typeof profile) => {
          usage.push(selection.settings.model);
          if (fail) throw new Error("history unavailable");
        },
      },
    });
    Object.assign(owner, { read: async () => ({ turns: [{ id: turnId, status: "inProgress", items: [] }] }) });
    return owner;
  };
  const input = { threadId, clientMessageId: "used", intent: "newTurn" as const,
    input: [{ type: "text" as const, text: "hello", text_elements: [] }] };
  const accepted = await make(false).submit(input);
  assert.equal(accepted.kind, "started");
  assert.equal(accepted.warning, undefined);
  const warned = await make(true).submit({ ...input, clientMessageId: "warning" });
  assert.equal(warned.kind, "started");
  assert.match(warned.warning ?? "", /history unavailable/u);
  assert.deepEqual(usage, ["opencode-go/model", "opencode-go/model"]);
});

test("questionnaire continuation keeps a native prompt object while context collected at its boundary leads the prompt", async () => {
  const prompts: Array<{ text: string; metadata: { workbench: { input: object[] } } }> = [];
  const owner = operations({
    session: { prompt: async (input: { text: string; metadata: { workbench: { input: object[] } } }) => {
      prompts.push(input);
      return {};
    } },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, { record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "completed" }) },
  {}, {
    readPage: async () => ({ thread: { turns: [{ id: turnId, status: "interrupted" }] } }),
    collect: async (_threadId, trigger, deliver) => {
      assert.equal(trigger, "start");
      deliver(WORKBENCH_THREAD_WORKING_STATUS_MESSAGE);
    },
  });
  const response = createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["yes"] } } });
  await owner.submit({
    threadId, clientMessageId: "answer", intent: "continue",
    input: [...response, { type: "text", text: "continue working", text_elements: [] }],
  });
  assert.equal(prompts.length, 1);
  assert.ok(prompts[0]!.text.startsWith(WORKBENCH_THREAD_WORKING_STATUS_MESSAGE));
  assert.match(prompts[0]!.text, /<wb:questionnaire-response>/u);
  assert.equal(prompts[0]!.metadata.workbench.input.length, 2);
  await owner.settle();
});

test("connection recovery reads native activity for tracked work and ignores sessions changed by live events", async () => {
  let active = true;
  const owner = operations({
    session: {
      active: async () => active ? {
        [nativeThreadId]: { type: "running" }, "outside-session": { type: "running" },
      } : {},
      get: async () => ({ ...session, ...(active ? {} : { outcome: "succeeded", time: { ...session.time, idle: 4 } }) }),
      inbox: { list: async () => [] },
      message: { list: async () => ({ data: [], cursor: {} }) },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, { record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: active ? "inProgress" : "completed" }) });
  owner.markExecutionStarted(nativeThreadId);
  const signal = new AbortController().signal;
  const running = await owner.reconcileActivity(signal, () => false);
  assert.equal(running.length, 1, "unadmitted native sessions do not enter Workbench recovery");
  assert.equal(running[0]?.active, true);
  assert.equal(running[0]?.turn?.id, turnId);
  active = false;
  const settled = await owner.reconcileActivity(signal, () => false);
  assert.equal(settled[0]?.active, false);
  assert.equal(settled[0]?.outcome, "succeeded");
  assert.deepEqual(await owner.reconcileActivity(signal, id => id === nativeThreadId), []);
});

test("connection recovery includes a persisted working OpenCode thread after its execution owner is lost", async () => {
  const projectId = ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003");
  let latestTurnId = turnId;
  let pending = false;
  const owner = operations({
    session: {
      active: async () => ({}),
      get: async () => ({ ...session, outcome: "interrupted", time: { ...session.time, idle: 4 } }),
      inbox: { list: async () => pending ? [{ type: "user", payload: { metadata: { workbench: {} } } }] : [] },
      message: { list: async () => ({ data: [], cursor: {} }) },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, { record: async () => ({ threadId, latestTurnId, latestTurnState: "interrupted" }) },
  {}, {
    readPage: async () => ({ thread: { turns: [{ id: latestTurnId, status: "interrupted", items: [] }] } }),
    workingRecords: async () => [{
      provider: "opencode", threadId,
      lifecycle: { kind: "working", reason: "acceptedIntent", agent: { agentStatus: "working", turnId }, settled: false },
    }],
  });
  const facts = await owner.reconcileActivity(new AbortController().signal, () => false);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.sessionID, nativeThreadId);
  assert.equal(facts[0]?.active, false);
  assert.equal(facts[0]?.projectId, projectId);
  assert.equal(facts[0]?.turn?.id, turnId);
  assert.deepEqual(await owner.reconcileActivity(new AbortController().signal, () => false, "other-session"), []);
  assert.deepEqual(await owner.reconcileActivity(new AbortController().signal, id => id === nativeThreadId), []);
  pending = true;
  assert.deepEqual(await owner.reconcileActivity(new AbortController().signal, () => false), []);
  pending = false;
  latestTurnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000004");
  assert.deepEqual(await owner.reconcileActivity(new AbortController().signal, () => false), []);
});

test("connection recovery retires only the interrupted turn's undelivered queue item after compaction", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "error", (message: string) => { warnings.push(message); });
  const cancelled: string[] = [];
  let failCancel = false;
  const queued = {
    id: nativeTurnId, sessionID: nativeThreadId, time: { created: 3 }, type: "user",
    delivery: "queue", payload: { text: "undelivered", metadata: { workbench: { version: 1, delivery: "queue" } } },
  };
  let inbox = [queued];
  const owner = operations({
    session: {
      active: async () => ({}),
      get: async () => ({ ...session, outcome: "interrupted", time: { ...session.time, idle: 4 } }),
      inbox: {
        list: async () => inbox,
        cancel: async ({ inboxID }: { inboxID: string }) => {
          if (failCancel) throw new Error("native cancel failed");
          cancelled.push(inboxID);
          inbox = inbox.filter(item => item.id !== inboxID);
        },
      },
      message: { list: async () => ({ data: [], cursor: {} }) },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, { record: async () => ({
    threadId, latestTurnId: turnId, latestTurnState: "interrupted", latestOperation: "compaction",
  }) }, {}, {
    readPage: async () => ({ thread: { turns: [{ id: turnId, status: "interrupted", items: [] }] } }),
    workingRecords: async () => [{
      provider: "opencode", threadId,
      lifecycle: { kind: "working", reason: "acceptedIntent", agent: { agentStatus: "working", turnId }, settled: false },
    }],
  });
  const facts = await owner.reconcileActivity(new AbortController().signal, () => false);
  assert.deepEqual(cancelled, [nativeTurnId]);
  assert.equal(facts.length, 1);
  assert.equal(facts[0]?.maintenance, false);
  assert.equal(facts[0]?.active, false);
  assert.equal(facts[0]?.turn?.id, turnId);
  inbox = [queued];
  failCancel = true;
  // One session's failure must not reject the connection-wide reconciliation.
  assert.deepEqual(await owner.reconcileActivity(new AbortController().signal, () => false), []);
  assert.ok(warnings.some(message => message.includes(nativeThreadId) && message.includes("native cancel failed")));
});

test("a turn OpenCode resumed itself after a restart is reported once, and one in a session its thread left is interrupted", async t => {
  const warnings: string[] = [];
  t.mock.method(console, "error", (message: string) => { warnings.push(message); });
  const restartNotice = (id: string) => ({
    id, type: "synthetic", time: { created: 5 }, metadata: { notice: "restart" },
    text: "The server restarted while you were working. Continue from where you left off without repeating completed work.",
  });
  const root = (id: string) => ({ id, type: "user", time: { created: 1 }, text: "work" });
  const told = { id: "msg_told", type: "synthetic", time: { created: 6 }, text: wrapWorkbenchProviderRestartNotice("told") };
  let current = [restartNotice("msg_notice"), { id: "msg_step", type: "assistant", time: { created: 4 } }, root("msg_root")];
  const interrupted: string[] = [];
  const owner = operations({
    session: {
      active: async () => ({ [nativeThreadId]: { type: "running" }, "left-session": { type: "running" } }),
      get: async ({ sessionID }: { sessionID: string }) => ({ ...session, id: sessionID }),
      interrupt: async ({ sessionID }: { sessionID: string }) => { interrupted.push(sessionID); },
    },
    message: {
      list: async ({ sessionID }: { sessionID: string }) => ({
        data: sessionID === nativeThreadId ? current : [restartNotice("msg_left_notice"), root("msg_left_root")], cursor: {},
      }),
    },
  }, { record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "inProgress" }) });
  const options = Reflect.get(owner, "options") as { identities: object };
  Object.assign(options, { identities: {
    ...options.identities,
    findNativeTurn: ({ nativeThreadId: session, nativeTurnId: root }: { nativeThreadId: string; nativeTurnId: string }) =>
      session === "left-session" && root === "msg_left_root" ? { threadId, turnId } : undefined,
  } });
  owner.markExecutionStarted(nativeThreadId);
  const signal = new AbortController().signal;

  const resumed = await owner.reconcileActivity(signal, () => false);
  assert.deepEqual(resumed.map(fact => [fact.sessionID, fact.active, fact.resumedAfterRestart]), [[nativeThreadId, true, true]]);
  assert.deepEqual(interrupted, ["left-session"], "nobody can be told in a session the thread left");
  assert.ok(warnings.some(message => message.includes("left-session")));
  assert.deepEqual((await owner.reconcileActivity(signal, () => false)).map(fact => fact.resumedAfterRestart), [false], "told once");

  current = [restartNotice("msg_next"), root("msg_next_root")];
  assert.equal(await owner.restartResumption(nativeThreadId), "resumed", "a later resume after another restart");
  current = [told, restartNotice("msg_old_generation"), root("msg_root")];
  assert.equal(await owner.restartResumption(nativeThreadId), null, "Workbench's notice answers it, even from an earlier generation");
  current = [root("msg_new_turn"), restartNotice("msg_before_turn")];
  assert.equal(await owner.restartResumption(nativeThreadId), null, "a turn Workbench admitted since");
});

test("native idle history prevents a stale active snapshot from reopening a turn", async () => {
  const owner = operations({
    session: { active: async () => ({ [nativeThreadId]: { type: "running" } }) },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, { record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "completed" }) },
  {}, { readPage: async () => ({ thread: { turns: [{ id: turnId, status: "completed", items: [] }] } }) });
  owner.markExecutionStarted(nativeThreadId);
  const facts = await owner.reconcileActivity(new AbortController().signal, () => false);
  assert.equal(facts[0]?.active, false);
  assert.equal(facts[0]?.turn?.status, "completed");
});

for (const succeeds of [true, false]) {
  test(`continuing after ${succeeds ? "accepted" : "rejected"} interruption uses the correct execution state`, async () => {
    const deliveries: string[] = [];
    const owner = operations({
      session: {
        interrupt: async () => { if (!succeeds) throw new Error("interrupt rejected"); },
        prompt: async (input: { delivery: string }) => { deliveries.push(input.delivery); return {}; },
      },
      message: { list: async () => ({ data: [], cursor: {} }) },
    }, {
      record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "inProgress" }),
      recordTurnState: async () => undefined,
      recordSteer: async () => undefined,
    });
    await owner.syncNative(nativeThreadId);
    if (succeeds) await owner.interrupt(threadId);
    else await assert.rejects(owner.interrupt(threadId), /interrupt rejected/u);
    await owner.submit({
      threadId, clientMessageId: "after-interrupt", intent: "continue",
      input: [{ type: "text", text: "next message", text_elements: [] }],
    });
    assert.deepEqual(deliveries, [succeeds ? "queue" : "steer"]);
    await owner.settle();
  });
}

test("a late interruption cannot mark a newly admitted execution idle", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const nextTurn = WorkbenchTurnIdSchema.parse("next-turn");
  const deliveries: string[] = [];
  const owner = operations({
    session: {
      interrupt: async () => { entered.resolve(); await release.promise; },
      prompt: async (input: { delivery: string }) => { deliveries.push(input.delivery); return {}; },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async (_session: object, messages: object[]) => ({
      threadId, latestTurnId: messages.length ? nextTurn : turnId, latestTurnState: "inProgress",
    }),
    recordTurnState: async () => undefined,
    recordSteer: async () => undefined,
  });
  await owner.syncNative(nativeThreadId);
  const stopping = owner.interrupt(threadId);
  await entered.promise;
  try {
    await owner.submit({ threadId, clientMessageId: "new-turn", intent: "newTurn",
      input: [{ type: "text", text: "new turn", text_elements: [] }] });
  } finally { release.resolve(); }
  await stopping;
  const steered = await owner.submit({ threadId, clientMessageId: "current-turn", intent: "continue",
    input: [{ type: "text", text: "keep working", text_elements: [] }] });
  assert.deepEqual(steered, { kind: "steered", turnId: nextTurn });
  assert.deepEqual(deliveries, ["queue", "steer"]);
  await owner.settle();
});

test("thread interruption settles its active continuation without a caller turn identity", async () => {
  const continuationTurn = WorkbenchTurnIdSchema.parse("continuation-turn");
  const interrupted: string[] = [];
  const deliveries: string[] = [];
  const owner = operations({
    session: {
      interrupt: async () => undefined,
      prompt: async (input: { delivery: string }) => { deliveries.push(input.delivery); return {}; },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async () => ({
      threadId, latestTurnId: continuationTurn, latestTurnState: "inProgress",
    }),
    recordTurnState: async (input: { turnId: string }) => { interrupted.push(input.turnId); },
    recordSteer: async () => undefined,
  });
  await owner.syncNative(nativeThreadId);
  await owner.interrupt(threadId);
  assert.deepEqual(interrupted, [continuationTurn]);
  await owner.submit({ threadId, clientMessageId: "after-stop", intent: "continue",
    input: [{ type: "text", text: "new work", text_elements: [] }] });
  assert.deepEqual(deliveries, ["queue"]);
  await owner.settle();
});

test("successful stop retires its queued root and settles the matching lifecycle", async () => {
  const cancelled: string[] = [];
  const observed: Array<{ projectId: string | undefined; turnId: string; status: string }> = [];
  let inbox = [{
    id: nativeTurnId, sessionID: nativeThreadId, time: { created: 3 }, type: "user",
    delivery: "queue", payload: { text: "undelivered", metadata: { workbench: { version: 1, delivery: "queue" } } },
  }];
  const owner = operations({
    session: {
      interrupt: async () => undefined,
      active: async () => ({}),
      get: async () => ({ ...session, outcome: "interrupted", time: { ...session.time, idle: 4 } }),
      inbox: {
        list: async () => inbox,
        cancel: async ({ inboxID }: { inboxID: string }) => {
          cancelled.push(inboxID);
          inbox = inbox.filter(item => item.id !== inboxID);
        },
      },
      message: { list: async () => ({ data: [], cursor: {} }) },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async () => ({ threadId, latestTurnId: turnId, latestTurnState: "inProgress" }),
    recordTurnState: async () => undefined,
  }, {}, {
    observe: async facts => {
      const observation = facts as {
        projectId?: string;
        lifecycle?: { event: { kind: string; turnId: string; status: string } };
      };
      if (observation.lifecycle?.event.kind === "turnCompleted") {
        observed.push({ projectId: observation.projectId,
          turnId: observation.lifecycle.event.turnId, status: observation.lifecycle.event.status });
      }
    },
    readPage: async () => ({ thread: { turns: [{ id: turnId, status: "inProgress", items: [] }] } }),
  });
  await owner.syncNative(nativeThreadId);
  await owner.interrupt(threadId);
  assert.deepEqual(cancelled, [nativeTurnId]);
  assert.deepEqual(observed, [{
    projectId: ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003"),
    turnId, status: "interrupted",
  }]);
});

test("stop cancels a compaction steer and records that it was interrupted", async () => {
  const deliveries: string[] = [];
  const cancelled: string[] = [];
  const statuses: string[] = [];
  let inbox: Array<{
    id: string; sessionID: typeof nativeThreadId; time: { created: number }; type: "user";
    delivery: string; payload: { metadata: object };
  }> = [];
  const owner = operations({
    session: {
      interrupt: async () => undefined,
      active: async () => ({}),
      get: async () => ({ ...session, outcome: "interrupted", time: { ...session.time, idle: 4 } }),
      inbox: {
        list: async () => inbox,
        cancel: async ({ inboxID }: { inboxID: string }) => {
          cancelled.push(inboxID);
          inbox = inbox.filter(item => item.id !== inboxID);
        },
      },
      prompt: async (input: { id: string; delivery: string; metadata: object }) => {
        deliveries.push(input.delivery);
        inbox = [{
          id: input.id, sessionID: nativeThreadId, time: { created: 3 },
          type: "user", delivery: input.delivery, payload: { metadata: input.metadata },
        }];
        return {};
      },
      message: { list: async () => ({ data: [], cursor: {} }) },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async () => ({
      threadId, latestTurnId: turnId, latestTurnState: "inProgress", latestOperation: "compaction",
    }),
    recordTurnState: async () => undefined,
    recordSteer: async (entry: { status: string }) => { statuses.push(entry.status); },
  });
  await owner.syncNative(nativeThreadId);
  await owner.submit({
    threadId, clientMessageId: "compaction-steer", intent: "continue",
    input: [{ type: "text", text: "new direction", text_elements: [] }],
  });
  await owner.interrupt(threadId);
  assert.deepEqual(deliveries, ["steer"]);
  assert.deepEqual(cancelled, ["msg_compaction-steer"]);
  assert.deepEqual(statuses, ["pending", "interrupted"]);
});

test("stop after owner reload retires a steer using its native turn identity", async () => {
  const cancelled: string[] = [];
  const recorded: Array<{ turnId: string; status: string; clientUserMessageId?: string | null }> = [];
  let inbox = [{
    id: "msg_waiting-steer", sessionID: nativeThreadId, time: { created: 3 }, type: "user",
    delivery: "steer", payload: { metadata: { workbench: {
      version: 1, delivery: "steer", turnId,
      itemId: "00000000-0000-4000-8000-000000000005",
      clientMessageId: "waiting-steer",
      input: [{ type: "text", text: "new direction", text_elements: [] }],
    } } },
  }];
  const owner = operations({
    session: {
      interrupt: async () => undefined,
      active: async () => ({}),
      get: async () => ({ ...session, outcome: "interrupted", time: { ...session.time, idle: 4 } }),
      inbox: {
        list: async () => inbox,
        cancel: async ({ inboxID }: { inboxID: string }) => {
          cancelled.push(inboxID);
          inbox = inbox.filter(item => item.id !== inboxID);
        },
      },
      message: { list: async () => ({ data: [], cursor: {} }) },
    },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async () => ({
      threadId, latestTurnId: turnId, latestTurnState: "inProgress", latestOperation: "compaction",
    }),
    recordTurnState: async () => undefined,
    recordSteer: async (entry: { turnId: string; status: string; clientUserMessageId?: string | null }) => {
      recorded.push(entry);
    },
  });
  await owner.syncNative(nativeThreadId);
  await owner.interrupt(threadId);
  assert.deepEqual(cancelled, ["msg_waiting-steer"]);
  assert.deepEqual(recorded.map(entry => ({
    turnId: entry.turnId, status: entry.status, clientUserMessageId: entry.clientUserMessageId,
  })), [{ turnId, status: "interrupted", clientUserMessageId: "waiting-steer" }]);
});

test("a native read begun before interruption loses permission to commit or reactivate execution", async () => {
  const entered = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  let hold = false;
  const commits: boolean[] = [];
  const deliveries: string[] = [];
  const owner = operations({
    session: {
      interrupt: async () => undefined,
      prompt: async (input: { delivery: string }) => { deliveries.push(input.delivery); return {}; },
    },
    message: { list: async () => {
      if (hold) { hold = false; entered.resolve(); await release.promise; }
      return { data: [], cursor: {} };
    } },
  }, {
    record: async (_session: object, _messages: object[], _project: object, options?: {
      canCommit?: () => boolean;
    }) => {
      if (options?.canCommit) commits.push(options.canCommit());
      return { threadId, latestTurnId: turnId, latestTurnState: "inProgress" };
    },
    recordTurnState: async () => undefined,
    recordSteer: async () => undefined,
  });
  await owner.syncNative(nativeThreadId);
  hold = true;
  const stale = owner.syncNative(nativeThreadId);
  await entered.promise;
  try { await owner.interrupt(threadId); }
  finally { release.resolve(); }
  await stale;
  assert.equal(commits.at(-1), false);
  await owner.submit({ threadId, clientMessageId: "after-fenced-stop", intent: "continue",
    input: [{ type: "text", text: "new work", text_elements: [] }] });
  assert.deepEqual(deliveries, ["queue"]);
  await owner.settle();
});

test("a current-generation native read cannot commit the old turn while a newer root awaits delivery", async () => {
  const nextTurn = WorkbenchTurnIdSchema.parse("queued-new-turn");
  const commits: boolean[] = [];
  const owner = operations({
    session: { prompt: async () => ({}) },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async (_session: object, messages: object[], _project: object, options?: {
      canCommit?: (id: typeof turnId) => boolean;
    }) => {
      const latestTurnId = messages.length ? nextTurn : turnId;
      if (options?.canCommit) commits.push(options.canCommit(latestTurnId));
      return { threadId, latestTurnId, latestTurnState: "inProgress" };
    },
    recordSteer: async () => undefined,
  });
  await owner.syncNative(nativeThreadId);
  await owner.submit({ threadId, clientMessageId: "queued-root", intent: "newTurn",
    input: [{ type: "text", text: "new work", text_elements: [] }] });
  await owner.syncNative(nativeThreadId);
  assert.equal(commits.at(-1), false);
  assert.equal(owner.currentTurn(nativeThreadId)?.turnId, nextTurn);
  await owner.settle();
});

test("a message during compaction stays a pending steer on the existing user turn", async () => {
  const deliveries: string[] = [];
  let speculativeRoots = 0;
  const owner = operations({
    session: { prompt: async (input: { delivery: string }) => { deliveries.push(input.delivery); return {}; } },
    message: { list: async () => ({ data: [], cursor: {} }) },
  }, {
    record: async (_session: object, messages: object[]) => {
      if (messages.length) speculativeRoots++;
      return {
        threadId, latestTurnId: turnId, latestTurnState: "inProgress",
        latestOperation: messages.length ? "prompt" : "compaction",
      };
    },
    recordSteer: async () => undefined,
  });
  assert.equal((await owner.syncNative(nativeThreadId)).maintenance, true);
  for (const id of ["next-task", "steer-task"]) {
    await owner.submit({ threadId, clientMessageId: id, intent: "continue",
      input: [{ type: "text", text: id, text_elements: [] }] });
  }
  assert.deepEqual(deliveries, ["steer", "steer"]);
  assert.equal(speculativeRoots, 0);
  await owner.settle();
});
