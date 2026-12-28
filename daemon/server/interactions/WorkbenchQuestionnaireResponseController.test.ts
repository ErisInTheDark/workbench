/*
 * No production exports. Tests protect daemon-owned questionnaire response routing, waiter liveness, delivery fencing, and settlement order,
 * plus background answers (held, kept by their questionnaire, delivered as the user's steer and never recorded on the way, reopened
 * when never sent), typed words waking the thread and reaction picks alone queueing quietly, and background questionnaires the user
 * sets aside unanswered without the agent hearing.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import Database from "better-sqlite3";
import { installWorkbenchDatabaseSchema } from "../database/workbench-database-schema";
import WorkbenchThreadIdentityRepository from "../database/thread-identity/WorkbenchThreadIdentityRepository";
import WorkbenchThreadStateQuestionnaireRepository from "../database/thread-state/WorkbenchThreadStateQuestionnaireRepository";

import type { JsonRpcRequest } from "../bridge-types";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import WorkbenchQuestionnaireResponseController, {
  type WorkbenchQuestionnaireResponseStatePort,
} from "./WorkbenchQuestionnaireResponseController";
import {
  NativeThreadIdSchema,
  NativeTurnIdSchema,
  WorkbenchItemIdSchema,
  WorkbenchThreadIdSchema,
  WorkbenchTurnIdSchema,
} from "workbench-shared/workbench/identity";
import { testProjectIds } from "workbench-shared/workbench/test-identities";
import type {
  WorkbenchBackgroundQuestionnaire,
  WorkbenchThreadLifecycle,
} from "workbench-shared/workbench/thread/thread-state";
import type { WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import { WorkbenchSkillActivationMismatchError } from "workbench-shared/workbench/thread/thread-skill-mentions";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import { readQuestionnaireAnswerHoldInput } from "workbench-shared/workbench/thread/thread-held-steer-owners";
import { isWorkbenchQuietAnswerInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import { questionnaireAttachmentsClientId } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import type { WorkbenchAdmissionHold } from "../thread/WorkbenchInputAdmissionController";

const projectId = testProjectIds.project;
const threadId = WorkbenchThreadIdSchema.parse("thread");
const nativeThreadId = NativeThreadIdSchema.parse("native-thread");
const turnId = WorkbenchTurnIdSchema.parse("turn");
const latestTurnId = WorkbenchTurnIdSchema.parse("latest-turn");
const admittedTurnId = WorkbenchTurnIdSchema.parse("admitted-turn");
const HELD_ITEM_ID = WorkbenchItemIdSchema.parse("held-answer");
const nativeAdmittedTurnId = NativeTurnIdSchema.parse("native-admitted-turn");
const response = { answers: { route: { answers: ["approve", "use /review"] } } };
const reviewSkill = { name: "review", description: "", path: "C:/skills/review/SKILL.md", relativePath: "skills/review/SKILL.md" };
const questionnaire = {
  itemId: "item",
  request: {
    id: "request",
    questions: [{
      allowOther: false,
      header: "route",
      id: "route",
      isSecret: false,
      options: [{ description: "continue", label: "approve" }],
      question: "continue?",
    }],
    submitLabel: "submit",
    summary: "",
    title: "questionnaire",
  },
  requestKey: "workbench-mcp:question",
  turnId,
};

function createHarness(lifecycle: WorkbenchThreadLifecycle, options: {
  admissionError?: string;
  admissionWarning?: string;
  admissionKind?: "started" | "steered";
  missingTurnIdentity?: boolean;
  liveApprovalKey?: string;
  deliverable?: boolean;
  harness?: "codex" | "copilot" | "opencode";
  latestTurnId?: typeof latestTurnId | null;
  pendingTurnId?: typeof turnId | null;
  requestKey?: string;
  virtualSteers?: WorkbenchUserInput[][];
  optionLabel?: string;
  providerPendingKey?: string;
  /** The compaction cause due when the answer arrives. */
  dueCause?: "noCache";
  heldSteers?: WorkbenchSteerHistoryEntry[];
  /** The thread compacts when the answer routes; its hold releases the live waiter before it settles. */
  compacting?: true;
  /** A questionnaire the agent asked without waiting. */
  background?: WorkbenchBackgroundQuestionnaire;
  /** Routing the background answer as a message fails. */
  routeError?: string;
  /** Adding a thread todo fails. */
  todoError?: string;
} = {}) {
  const events: string[] = [];
  let deliverable = options.deliverable ?? true;
  const admitted: Array<{ hold: WorkbenchAdmissionHold; compaction: string; route: () => Promise<void> }> = [];
  const requests: JsonRpcRequest[] = [];
  let historyTurnId: string | null = null;
  let settled = false;
  let pendingRequestKey: string | null = options.requestKey ?? questionnaire.requestKey;
  let stateQueue = Promise.resolve();
  const state: WorkbenchQuestionnaireResponseStatePort = {
    resolvePendingQuestionnaire: async (input, deliver) => {
      const previous = stateQueue;
      let release = () => {};
      stateQueue = new Promise<void>((resolve) => { release = resolve; });
      await previous;
      try {
        if (pendingRequestKey !== input.requestKey) return null;
        const pendingQuestionnaire = {
          ...questionnaire,
          ...(options.optionLabel ? { request: { ...questionnaire.request, questions: questionnaire.request.questions.map(question => ({
            ...question, options: [{ description: "", label: options.optionLabel! }],
          })) } } : {}),
          requestKey: pendingRequestKey!,
          turnId: options.pendingTurnId === undefined ? questionnaire.turnId : options.pendingTurnId,
        };
        const accepted = await deliver({ lifecycle, questionnaire: pendingQuestionnaire });
        const historyEntry = {
          ...pendingQuestionnaire,
          insertAfterItemId: accepted.insertAfterItemId,
          insertAfterItemIndex: accepted.insertAfterItemIndex,
          resolvedAt: input.resolvedAt,
          response: input.response,
          threadId,
          turnId: accepted.turnId,
        };
        historyTurnId = historyEntry.turnId;
        events.push("settled");
        pendingRequestKey = null;
        settled = true;
        return { delivery: accepted.delivery, historyEntry };
      } finally {
        release();
      }
    },
  };
  const unused = async (): Promise<never> => { throw new Error("Unexpected provider operation."); };
  const observe = (method: string, params: object) => {
    requests.push({ method, params });
    events.push(method);
  };
  const provider: WorkbenchProvider = {
    configuration: { modelContext: { read: unused }, models: { read: unused }, guidance: { contains: unused } },
    threads: {
      reconcile: unused, readLatest: unused, messageAgent: unused,
      latestTurn: unused, admitTurn: unused,
      history: { materialize: unused },
      create: unused, list: unused, read: unused, rename: unused,
      replaceSession: unused, relocate: unused, interrupt: unused, isTurnLive: unused, materialize: unused,
      submit: async input => {
        observe("submit", input);
        if (options.admissionError) throw new Error(options.admissionError);
        if (options.missingTurnIdentity) throw new Error("The accepted turn has no canonical identity.");
        return options.admissionKind === "steered"
          ? { kind: "steered", turnId: admittedTurnId, warning: options.admissionWarning }
          : { kind: "started", warning: options.admissionWarning, turn: {
            id: admittedTurnId, status: "inProgress", items: [], itemsView: "full",
            error: null, startedAt: null, completedAt: null, durationMs: null,
          } };
      },
    },
    interactions: {
      interruptRetaining: unused,
      pending: async () => options.providerPendingKey ? [{
        harness: "codex", threadId, requestKey: options.providerPendingKey, turnId, itemId: null, request: questionnaire.request,
      }] : [],
      canDeliver: async () => deliverable,
      deliver: async () => { events.push("waiter"); return true; },
      respond: async input => { observe("respond", input); return {}; },
      supplement: async input => { observe("supplement", input); },
      record: async entry => { observe("record", entry); return {}; },
    },
  };
  const controller = new WorkbenchQuestionnaireResponseController({
    approvals: {
      owns: (_thread, key) => key === options.liveApprovalKey,
      list: () => options.liveApprovalKey ? [{
        harness: "codex", threadId, requestKey: options.liveApprovalKey, turnId, itemId: null, request: questionnaire.request,
      }] : [],
      respond: async input => { observe("approval", input); return { ok: true }; },
    },
    providers: { get: () => provider },
    harnesses: {
      resolveThreadIdentity: async () => ({
        bindings: [{
          harness: options.harness ?? "codex",
          nativeLocation: "C:/project",
          nativeThreadId,
          pending: false,
          turnIndex: 0,
        }],
        projectId,
        projectRoot: "C:/project",
        threadId,
      }),
    },
    resolveLatestTurn: async () => options.latestTurnId === undefined ? latestTurnId : options.latestTurnId,
    readSkills: async () => [reviewSkill],
    questionnaireSteers: {
      deliverWith: async (_thread, admit) => {
        const result = await admit(options.virtualSteers ?? []);
        if (options.virtualSteers?.length) events.push("steers retired");
        return result;
      },
    },
    state,
    // The inbox as its contract reads: an unconfirmed user turn bounces while a cause is due and no live turn takes it; otherwise
    // it is held, and an answering one routes back here once its hold's turn comes.
    inbox: {
      userTurn: async (_thread, message, { compaction, answering }) => {
        const bounces = compaction === "unconfirmed" && options.dueCause !== undefined && (!answering || !deliverable);
        if (!answering) {
          observe("steer", { ...message, compaction });
          if (options.routeError) throw new Error(options.routeError);
          return bounces ? { kind: "autoCompactDue" } : { kind: "queued" };
        }
        if (bounces) return { kind: "autoCompactDue" };
        const turnId = options.latestTurnId === undefined ? latestTurnId : options.latestTurnId;
        if (!turnId) throw new Error("The questionnaire thread has no history point for its response.");
        const hold: WorkbenchAdmissionHold = {
          threadId, turnId, entryKey: `answer:${answering.request.requestKey}:1`, clientId: answering.request.requestKey,
          input: answering.holdInput,
        };
        const { skipAutoCompact: _skip, expectAutoCompact: _expect, ...routed } = answering.request;
        admitted.push({ hold, compaction, route: async () => {
          const result = await controller.route({ ...routed, ...(compaction === "skip" ? { skipAutoCompact: true } : {}) },
            { heldItemId: HELD_ITEM_ID });
          if (!result.ok) throw new Error("The answer could not be delivered.");
        } });
        events.push("admitted");
        return { kind: "queued" };
      },
      deliverAnswer: async (_thread, message, { quiet, skip, heldItemId }) => {
        observe(quiet ? "quiet" : "steer", { ...message, skip, heldItemId });
        if (options.routeError) throw new Error(options.routeError);
      },
      // Its lane admits the continuation straight to the provider; compaction policy has its own owner tests.
      answerContinuation: async (thread, message, { skip }) => await provider.threads.submit({
        ...message, intent: "continue", threadId: thread, ...(skip ? { skipAutoCompact: true } : {}),
      }),
    },
    readHeldSteers: async () => options.heldSteers ?? [],
    readPendingQuestionnaire: async () => pendingRequestKey ? { ...questionnaire, requestKey: pendingRequestKey } : null,
    compactionSettled: async () => {
      if (!options.compacting) return;
      events.push("compacted");
      deliverable = false;
    },
    backgroundQuestionnaires: {
      find: async (_thread, key) => options.background?.requestKey === key ? options.background : null,
      remove: async (_thread, key) => {
        if (options.background?.requestKey !== key) return null;
        events.push("removed");
        return options.background;
      },
      answer: async (_thread, requestKey, answered, delegate) => observe("answered", { requestKey, response: answered, delegate }),
      reopen: async (_thread, requestKey) => observe("reopened", { requestKey }),
    },
    recallCommand: (_thread, itemId) => `recall ${itemId}`,
    addTodo: async (_thread, text) => {
      observe("todo", { text });
      if (options.todoError) throw new Error(options.todoError);
    },
  });
  return { controller, events, admitted, historyTurnId: () => historyTurnId, requests, settled: () => settled };
}

function request() {
  return {
    activatedSkillPaths: ["C:/skills/review/SKILL.md"],
    harness: "codex" as const,
    projectId,
    requestKey: questionnaire.requestKey,
    response,
    supplementalInput: [
      { text: "extra context", text_elements: [], type: "text" as const },
      { type: "image" as const, url: "data:image/png;base64,aGVsbG8=" },
    ],
    threadId,
    turnId,
  };
}

test("an answer delivered into a native turn settles under its canonical turn and clears the waiting questionnaire", async () => {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  installWorkbenchDatabaseSchema(database);
  try {
    const identities = new WorkbenchThreadIdentityRepository(database);
    const native = { harness: "codex" as const, nativeLocation: "C:/project", nativeThreadId };
    const thread = identities.observe({
      native, projectId, projectRoot: "C:/project", title: "thread", createdAt: 1, updatedAt: 1, activityAt: 1,
    });
    const turn = identities.observeTurn({
      kind: "turn", threadId: thread.threadId, turnId: nativeAdmittedTurnId,
      nativeTurnId: nativeAdmittedTurnId, nativeThreadId, nativeLocation: native.nativeLocation,
      harnessId: "codex", state: "inProgress", createdAt: 1, startedAt: 1, endedAt: null, durationMs: null,
    });
    assert.notEqual(turn.turnId, nativeAdmittedTurnId);
    database.prepare(`INSERT INTO workbench_thread_states(thread_id, thread_kind, title, activity_at, provider_observed)
      VALUES (?, 'topLevel', 'thread', 1, 1)`).run(thread.threadId);
    const repository = new WorkbenchThreadStateQuestionnaireRepository(database);
    const pending = { ...questionnaire, turnId: null, itemId: null };
    repository.replace(thread.threadId, pending);
    const settled: Array<{ turnId: string; response: unknown }> = [];
    const unused = async (): Promise<never> => { throw new Error("Unexpected operation."); };
    const controller = new WorkbenchQuestionnaireResponseController({
      approvals: { owns: () => false, list: () => [], respond: unused },
      providers: { get: () => ({
        configuration: { modelContext: { read: unused }, models: { read: unused }, guidance: { contains: unused } },
        threads: {
          reconcile: unused, readLatest: unused, messageAgent: unused,
          latestTurn: unused, admitTurn: unused,
          history: { materialize: unused },
          create: unused, list: unused, read: unused, rename: unused,
          replaceSession: unused, relocate: unused, interrupt: unused, isTurnLive: unused, materialize: unused,
          submit: unused,
        },
        interactions: {
          interruptRetaining: unused,
          pending: unused,
          canDeliver: async () => false, deliver: async () => false,
          respond: unused, supplement: unused, record: async () => ({}),
        },
      }) },
      harnesses: {
        resolveThreadIdentity: async () => thread,
      },
      resolveLatestTurn: async () => null,
      readSkills: async () => [reviewSkill],
      questionnaireSteers: { deliverWith: (_thread, admit) => admit([]) },
      state: {
        resolvePendingQuestionnaire: async (input, deliver) => {
          const accepted = await deliver({ questionnaire: pending, lifecycle: { kind: "stopped", reason: "userMarkedStopped", settled: false } });
          const historyEntry = {
            ...pending, turnId: accepted.turnId, threadId: thread.threadId,
            insertAfterItemId: accepted.insertAfterItemId, insertAfterItemIndex: accepted.insertAfterItemIndex,
            resolvedAt: input.resolvedAt, response: input.response,
          };
          repository.replace(thread.threadId, null);
          settled.push(historyEntry);
          return { delivery: accepted.delivery, historyEntry };
        },
      },
      inbox: {
        userTurn: unused, deliverAnswer: unused,
        answerContinuation: async () => ({ kind: "steered", turnId: turn.turnId }),
      },
      readHeldSteers: unused,
      readPendingQuestionnaire: unused,
      compactionSettled: async () => {},
      backgroundQuestionnaires: { find: async () => null, remove: async () => null, answer: unused, reopen: unused },
      recallCommand: () => "",
      addTodo: unused,
    });
    await controller.route({ ...request(), threadId: thread.threadId });
    assert.equal(repository.read(thread.threadId), null);
    assert.deepEqual(settled.map(({ turnId, response }) => ({ turnId, response })), [{ turnId: turn.turnId, response }]);
    assert.deepEqual(database.pragma("foreign_key_check"), []);
  } finally {
    database.close();
  }
});

test("interrupted lifecycle admits even when the daemon still exposes an orphan waiter", async () => {
  const harness = createHarness({
    kind: "needsAttention",
    reason: "interrupted",
    turnId,
    settled: false,
  });

  const result = await harness.controller.route(request());

  assert.equal(result.ok && result.route,"admitted");
  assert.equal(harness.events.includes("waiter"), false);
  assert.deepEqual(harness.events.slice(0, 2), ["submit", "settled"]);
  const admission = harness.requests.find(({ method }) => method === "submit");
  const [answer, image] = (admission?.params as { input: WorkbenchUserInput[] }).input;
  assert.ok(answer?.type === "text" && answer.text.endsWith("</wb:questionnaire-response>\n\nextra context"), "extra text joins the answer");
  assert.deepEqual(image, request().supplementalInput[1]);
  assert.deepEqual(
    (admission?.params as { context?: { activatedSkillPaths?: string[] } } | undefined)?.context?.activatedSkillPaths,
    request().activatedSkillPaths,
  );
  assert.equal(harness.settled(), true);
  const recorded = harness.requests.find(({ method }) => method === "record");
  assert.equal((recorded?.params as { turnId?: string } | undefined)?.turnId, admittedTurnId);
  assert.equal((recorded?.params as { insertAfterItemId?: string | null } | undefined)?.insertAfterItemId, null);
});

test("blocked and completed questionnaires retain live answer delivery", async () => {
  for (const lifecycle of [
    { agent: { agentStatus: "blocked" as const, turnId }, kind: "needsAttention" as const, reason: "agentBlocked" as const, settled: false },
    { agent: { agentStatus: "completed" as const, turnId }, kind: "completed" as const, reason: "agentCompleted" as const, settled: false },
  ] satisfies WorkbenchThreadLifecycle[]) {
    const harness = createHarness(lifecycle);
    const result = await harness.controller.route({ ...request(), supplementalInput: undefined, activatedSkillPaths: undefined });
    assert.equal(result.ok && result.route,"live");
    assert.deepEqual(harness.events, ["waiter", "settled", "record"]);
  }
});

test("matching pending-input lifecycle resolves its live waiter before settlement", async () => {
  const harness = createHarness({
    kind: "needsAttention",
    reason: "pendingInput",
    requestKey: questionnaire.requestKey,
    settled: false,
    turnId,
  }, { pendingTurnId: null });

  const result = await harness.controller.route({ ...request(), activatedSkillPaths: undefined, supplementalInput: undefined });

  assert.equal(result.ok && result.route,"live");
  assert.deepEqual(harness.events, ["waiter", "settled", "record"]);
  assert.equal(harness.requests.some(({ method }) => method === "submit"), false);
  const recorded = harness.requests.find(({ method }) => method === "record");
  assert.equal((recorded?.params as { turnId?: string } | undefined)?.turnId, latestTurnId);
  assert.equal((recorded?.params as { insertAfterItemId?: string | null } | undefined)?.insertAfterItemId, null);
});

test("an answer sent while its thread compacts waits for the compaction, then continues instead of reaching the old turn", async () => {
  const harness = createHarness({
    kind: "needsAttention", reason: "pendingInput", requestKey: questionnaire.requestKey, settled: false, turnId,
  }, { compacting: true });
  const result = await harness.controller.route({ ...request(), activatedSkillPaths: undefined, supplementalInput: undefined });
  assert.equal(result.ok && result.route, "admitted");
  assert.deepEqual(harness.events, ["compacted", "submit", "settled", "record"]);
});

test("missing live history placement leaves the ordinary questionnaire pending", async () => {
  const harness = createHarness({
    kind: "needsAttention",
    reason: "pendingInput",
    requestKey: questionnaire.requestKey,
    settled: false,
  }, { latestTurnId: null, pendingTurnId: null });

  await assert.rejects(
    harness.controller.route({ ...request(), activatedSkillPaths: undefined, supplementalInput: undefined }),
    /no history point/u,
  );

  assert.equal(harness.settled(), false);
  assert.deepEqual(harness.events, []);
});

test("detached admission stamps a steered response onto the accepted active turn", async () => {
  const harness = createHarness({
    agent: { agentStatus: "blocked", turnId },
    kind: "needsAttention",
    reason: "agentBlocked",
    settled: false,
  }, { admissionKind: "steered", deliverable: false });

  const result = await harness.controller.route(request());

  assert.equal(result.ok && result.route,"admitted");
  const recorded = harness.requests.find(({ method }) => method === "record");
  assert.equal((recorded?.params as { turnId?: string } | undefined)?.turnId, admittedTurnId);
});

test("detached provider admission stamps its response onto the started turn", async () => {
  const requestKey = "provider-question";
  const harness = createHarness({
    agent: { agentStatus: "blocked", turnId },
    kind: "needsAttention",
    reason: "agentBlocked",
    settled: false,
  }, { requestKey, deliverable: false });

  const result = await harness.controller.route({
    ...request(),
    requestKey,
  });

  assert.equal(result.ok && result.route,"admitted");
  assert.equal(harness.historyTurnId(), admittedTurnId);
  assert.equal(harness.requests.some(({ method }) => method === "submit"), true);
});

test("provider questionnaire with pending lifecycle but no live waiter admits a continuation", async () => {
  const requestKey = "provider-question";
  const harness = createHarness({
    kind: "needsAttention",
    reason: "pendingInput",
    requestKey,
    settled: false,
    turnId,
  }, { deliverable: false, requestKey });

  const result = await harness.controller.route({ ...request(), requestKey });

  assert.equal(result.ok && result.route,"admitted");
  assert.deepEqual(harness.events.slice(0, 2), ["submit", "settled"]);
  assert.equal(harness.requests.some(({ method }) => method === "respond"), false);
});

test("a held questionnaire's continuation is one message: the answer, then each virtual steer, retiring them once accepted", async () => {
  const requestKey = "provider-question";
  const text = (value: string) => ({ text: value, text_elements: [], type: "text" as const });
  const harness = createHarness({
    kind: "needsAttention", reason: "pendingInput", requestKey, settled: false, turnId,
  }, { deliverable: false, requestKey, virtualSteers: [[text("first")], [text("second")]] });

  await harness.controller.route({ ...request(), requestKey, supplementalInput: [] });

  const submitted = harness.requests.find(({ method }) => method === "submit")?.params as { input: WorkbenchUserInput[] };
  assert.equal(submitted.input.length, 1);
  const [joined] = submitted.input;
  assert.ok(joined?.type === "text");
  assert.match(joined.text, /<\/wb:questionnaire-response>\n\nfirst\n\nsecond$/u);
  assert.deepEqual(harness.events.slice(0, 3), ["submit", "steers retired", "settled"]);
});

test("claimed skill activations in free-text answers are checked before any delivery; option labels are not skills", async () => {
  const harness = createHarness({
    kind: "needsAttention", reason: "pendingInput", requestKey: questionnaire.requestKey, settled: false, turnId,
  });
  const answer = (...answers: string[]) => ({ answers: { route: { answers } } });
  const rejected = await harness.controller.route({
    ...request(), activatedSkillPaths: ["C:/gone/stale/SKILL.md"], response: answer("approve", "use /review"),
  }).catch(error => error);
  assert.ok(rejected instanceof WorkbenchSkillActivationMismatchError);
  assert.deepEqual(harness.events, []);

  const optionLabel = createHarness({
    kind: "needsAttention", reason: "pendingInput", requestKey: questionnaire.requestKey, settled: false, turnId,
  }, { optionLabel: "/review" });
  await optionLabel.controller.route({ ...request(), activatedSkillPaths: [], response: answer("/review") });
  assert.equal(optionLabel.settled(), true);
});

test("live approval and provider-native answers check claimed skill activations before delivery", async () => {
  const lifecycle = {
    kind: "needsAttention", reason: "pendingInput", requestKey: questionnaire.requestKey, settled: false, turnId,
  } as const;
  const stale = { ...request(), activatedSkillPaths: ["C:/gone/stale/SKILL.md"] };
  const approval = createHarness(lifecycle, { liveApprovalKey: questionnaire.requestKey });
  assert.ok(await approval.controller.route(stale).catch(error => error) instanceof WorkbenchSkillActivationMismatchError);
  assert.deepEqual(approval.events, []);

  const native = createHarness(lifecycle, { providerPendingKey: "native-question" });
  assert.ok(await native.controller.route({ ...stale, requestKey: "native-question" }).catch(error => error)
    instanceof WorkbenchSkillActivationMismatchError);
  assert.deepEqual(native.events, []);

  const accepted = createHarness(lifecycle, { providerPendingKey: "native-question" });
  const routed = await accepted.controller.route({ ...request(), requestKey: "native-question" });
  assert.equal(routed.ok && routed.route, "provider");
});

test("live approvals answer through their owner and never touch durable questionnaire state", async () => {
  const live = createHarness({
    kind: "needsAttention",
    reason: "pendingInput",
    requestKey: questionnaire.requestKey,
    settled: false,
    turnId,
  }, { liveApprovalKey: questionnaire.requestKey });

  const result = await live.controller.route(request());
  assert.equal(result.ok && result.route,"live");
  assert.deepEqual(live.events, ["supplement", "approval"]);
  const steer = live.requests.find(({ method }) => method === "supplement");
  assert.equal((steer?.params as { turnId?: string } | undefined)?.turnId, turnId);
  // The answer card finds its attachments by this id, which never collides with the answer's own hold.
  assert.equal((steer?.params as { clientMessageId?: string } | undefined)?.clientMessageId,
    questionnaireAttachmentsClientId(questionnaire.requestKey));
  assert.equal(live.settled(), false);
  assert.equal(live.requests.some(({ method }) => method === "record" || method === "submit"), false);
});

test("failed detached admission leaves durable settlement untouched", async () => {
  const harness = createHarness({
    agent: { agentStatus: "blocked", turnId },
    kind: "needsAttention",
    reason: "agentBlocked",
    settled: false,
  }, { admissionError: "admission failed", deliverable: false });

  await assert.rejects(harness.controller.route(request()), /admission failed/u);

  assert.equal(harness.settled(), false);
  assert.deepEqual(harness.events, ["submit"]);
});

test("missing accepted turn identity cannot settle history with a native id", async () => {
  const harness = createHarness({
    kind: "stopped", reason: "userMarkedStopped", settled: false,
  }, { missingTurnIdentity: true });
  await assert.rejects(harness.controller.route(request()), /no canonical identity/u);
  assert.equal(harness.settled(), false);
  assert.equal(harness.requests.some(({ method }) => method === "record"), false);
});

test("a replaced request key cannot deliver or settle the old answer", async () => {
  const harness = createHarness({
    agent: { agentStatus: "blocked", turnId },
    kind: "needsAttention",
    reason: "agentBlocked",
    settled: false,
  }, { requestKey: "workbench-mcp:replacement" });

  await assert.rejects(harness.controller.route(request()), /no longer pending/u);

  assert.equal(harness.settled(), false);
  assert.deepEqual(harness.events, []);
  assert.deepEqual(harness.requests, []);
});

test("concurrent duplicate answers admit and settle exactly once", async () => {
  const harness = createHarness({
    agent: { agentStatus: "blocked", turnId },
    kind: "needsAttention",
    reason: "agentBlocked",
    settled: false,
  }, { deliverable: false });

  const results = await Promise.allSettled([
    harness.controller.route(request()),
    harness.controller.route(request()),
  ]);

  assert.equal(results.filter(({ status }) => status === "fulfilled").length, 1);
  assert.equal(results.filter(({ status }) => status === "rejected").length, 1);
  assert.equal(harness.requests.filter(({ method }) => method === "submit").length, 1);
  assert.equal(harness.requests.filter(({ method }) => method === "record").length, 1);
  assert.deepEqual(harness.events.slice(0, 2), ["submit", "settled"]);
});

test("accepted continuation warnings survive successful history recording without resending", async () => {
  const harness = createHarness({
    kind: "stopped", reason: "userMarkedStopped", settled: false,
  }, { admissionWarning: "Accepted, but provider metadata settlement failed." });
  const result = await harness.controller.route(request());
  assert.equal(result.ok && result.warning, "Accepted, but provider metadata settlement failed.");
  assert.equal(harness.requests.filter(({ method }) => method === "submit").length, 1);
  assert.equal(harness.settled(), true);
});

const held = { kind: "stopped", reason: "userMarkedStopped", settled: false } as const;

test("a durable questionnaire's answer is admitted as a hold before any routing, and routes after its sender is answered", async () => {
  const harness = createHarness(held);
  assert.deepEqual(await harness.controller.respond(request()), { ok: true, route: "admitted" });
  assert.deepEqual(harness.events, ["admitted"], "nothing is delivered before the sender hears back");
  const [{ hold, route }] = harness.admitted as [typeof harness.admitted[number]];
  assert.ok(hold.entryKey.startsWith("answer:"));
  assert.equal(hold.clientId, questionnaire.requestKey, "the continuation's own client id replaces the hold once delivered");
  assert.deepEqual(readQuestionnaireAnswerHoldInput(hold.input)?.response, response);
  assert.equal(hold.turnId, latestTurnId);
  await route();
  assert.deepEqual(harness.events.slice(1), ["submit", "settled", "record"]);
});

test("a routed answer that cannot be delivered fails its hold instead of its sender", async () => {
  const harness = createHarness(held, { admissionError: "provider unavailable" });
  assert.deepEqual(await harness.controller.respond(request()), { ok: true, route: "admitted" });
  await assert.rejects(harness.admitted[0].route(), /provider unavailable/u);
});

test("an answer already on its way cannot be sent twice", async () => {
  const harness = createHarness(held, { heldSteers: [{
    threadId, turnId, itemId: "item", entryKey: `answer:${questionnaire.requestKey}:1`, input: [], status: "pending",
    attemptedAt: 1, resolvedAt: null, requestId: null, canonicalItemId: null, clientUserMessageId: questionnaire.requestKey, error: null,
  }] });
  await assert.rejects(harness.controller.respond(request()), /already on its way/u);
  assert.deepEqual(harness.admitted, []);
});

test("a badge-less answer that would start a turn bounces on any cause due when it arrives, before admission; a live waiter never bounces", async () => {
  const bounced = createHarness(held, { dueCause: "noCache", deliverable: false });
  assert.deepEqual(await bounced.controller.respond({ ...request(), expectAutoCompact: false }), { ok: false, reason: "autoCompactDue" });
  assert.deepEqual(bounced.admitted, []);

  const live = createHarness({ kind: "needsAttention", reason: "pendingInput", requestKey: questionnaire.requestKey, settled: false, turnId },
    { dueCause: "noCache" });
  assert.deepEqual(await live.controller.respond({ ...request(), expectAutoCompact: false }), { ok: true, route: "admitted" });
});

const background: WorkbenchBackgroundQuestionnaire = {
  id: 3, requestKey: "workbench-mcp:background", request: { ...questionnaire.request, id: "workbench-mcp:background" },
  askedAfterItemId: "item-7", createdAt: 1, waiting: false,
};
const working = { agent: { agentStatus: "working", turnId }, kind: "working", reason: "acceptedIntent", settled: false } as const;

type RecordedEntry = {
  request: unknown; response: unknown; requestKey: string; turnId: string; resolvedAt: number; askedAfterItemId?: string; setAside?: string;
};
const recorded = (harness: ReturnType<typeof createHarness>) => harness.requests.find(({ method }) => method === "record")?.params as RecordedEntry;

test("a background answer is held as an answer, kept by its questionnaire, then sent as the user's steer, recorded only where delivered", async () => {
  const harness = createHarness(working, { background, requestKey: "workbench-mcp:blocking" });
  const answer = { ...request(), requestKey: background.requestKey, activatedSkillPaths: undefined, delegate: { threadId: "personal", title: "Me" } };
  assert.deepEqual(await harness.controller.respond(answer), { ok: true, route: "admitted" });
  assert.deepEqual(harness.events, ["admitted"], "nothing is delivered before the sender hears back");
  const [{ hold, route }] = harness.admitted as [typeof harness.admitted[number]];
  assert.ok(hold.entryKey.startsWith("answer:"));
  assert.deepEqual(readQuestionnaireAnswerHoldInput(hold.input)?.request, background.request, "the held answer shows its whole questionnaire");
  await route();
  assert.deepEqual(harness.events.slice(1), ["answered", "steer"],
    "the questionnaire keeps the answer before the steer can reach the agent; the transcript records it where it does");
  assert.deepEqual(harness.requests.find(({ method }) => method === "answered")?.params,
    { requestKey: background.requestKey, response, delegate: { threadId: "personal", title: "Me" } });
  const sent = harness.requests.find(({ method }) => method === "steer")?.params as {
    clientMessageId: string; input: WorkbenchUserInput[]; heldItemId: string;
  };
  assert.equal(sent.clientMessageId, background.requestKey);
  assert.equal(sent.heldItemId, HELD_ITEM_ID, "the delivery adopts the answer's hold");
  const [text, image] = sent.input;
  assert.ok(text?.type === "text");
  assert.match(text.text, /"questionnaire": 3/u);
  assert.match(text.text, /"context": "recall item-7"/u);
  assert.match(text.text, /extra context$/u);
  assert.deepEqual(image, request().supplementalInput[1]);
});

test("a background answer carries the sender's compaction choice, and a bounce admits nothing", async () => {
  const bounced = createHarness(working, { background, requestKey: "workbench-mcp:blocking", dueCause: "noCache", deliverable: false });
  const answer = { ...request(), requestKey: background.requestKey, activatedSkillPaths: undefined, expectAutoCompact: false };
  assert.deepEqual(await bounced.controller.respond(answer), { ok: false, reason: "autoCompactDue" });
  assert.deepEqual(bounced.events, [], "the questionnaire stays for a deliberate resend");

  const skipping = createHarness(working, { background, requestKey: "workbench-mcp:blocking", dueCause: "noCache", deliverable: false });
  assert.deepEqual(await skipping.controller.respond({ ...answer, expectAutoCompact: undefined, skipAutoCompact: true }), { ok: true, route: "admitted" });
  await skipping.admitted[0].route();
  const skipped = skipping.requests.find(({ method }) => method === "steer")?.params as { skip: boolean };
  assert.equal(skipped.skip, true);
});

const reactionAsk: WorkbenchBackgroundQuestionnaire = {
  ...background,
  request: buildWorkbenchQuestionnaireRequest({ id: background.requestKey, questions: [{ id: "route", question: "continue?", options: null, reaction: true }], waiting: false }),
};
const reacting = (answers: string[]) => ({
  ...request(), requestKey: reactionAsk.requestKey, response: { answers: { route: { answers } } }, supplementalInput: undefined,
  activatedSkillPaths: undefined,
});

test("reaction picks alone are held without compacting, then queue quietly, keyed by the ask and carrying what each pick asks", async () => {
  const harness = createHarness(working, { background: reactionAsk, requestKey: "workbench-mcp:blocking", dueCause: "noCache", deliverable: false });
  assert.deepEqual(await harness.controller.respond({ ...reacting(["perfect", "defer"]), expectAutoCompact: false }), { ok: true, route: "admitted" });
  assert.equal(harness.admitted[0].compaction, "skip", "a quiet answer starts no turn, so a due compaction never bounces it");
  await harness.admitted[0].route();
  assert.deepEqual(harness.events, ["admitted", "answered", "quiet"]);
  const { clientMessageId, input } = harness.requests.find(({ method }) => method === "quiet")!.params as {
    clientMessageId: string; input: WorkbenchUserInput[];
  };
  assert.equal(clientMessageId, reactionAsk.requestKey, "keyed like an answer, so its card finds it while it waits");
  assert.equal(isWorkbenchQuietAnswerInput(input), true);
  assert.match((input[0] as { text: string }).text, /"reaction": "Perfect",\s*"meaning": "your call was exactly right/u);
});

test("a reaction answer with a typed note wakes the thread as the user's own steer", async () => {
  const harness = createHarness(working, { background: reactionAsk, requestKey: "workbench-mcp:blocking" });
  await harness.controller.respond(reacting(["perfect", "sqlite is right"]));
  await harness.admitted[0].route();
  assert.deepEqual(harness.events, ["admitted", "answered", "steer"]);
  const { input } = harness.requests.find(({ method }) => method === "steer")!.params as { input: WorkbenchUserInput[] };
  assert.equal(isWorkbenchQuietAnswerInput(input), false);
});

test("a background answer whose steer is never sent fails its hold and reopens its questionnaire, unrecorded", async () => {
  for (const [ask, answer, sent] of [
    [reactionAsk, reacting(["up"]), "quiet"],
    [background, { ...request(), requestKey: background.requestKey, activatedSkillPaths: undefined }, "steer"],
  ] as const) {
    const harness = createHarness(working, { background: ask, requestKey: "workbench-mcp:blocking", routeError: "provider unavailable" });
    assert.deepEqual(await harness.controller.respond(answer), { ok: true, route: "admitted" });
    await assert.rejects(harness.admitted[0].route(), /provider unavailable/u);
    assert.deepEqual(harness.events.slice(1), ["answered", sent, "reopened"]);
  }
});

test("an answer or reaction still on its way is refused a second send", async () => {
  const pending = { entryKey: "admission:x", clientUserMessageId: background.requestKey, status: "pending" } as WorkbenchSteerHistoryEntry;
  const held = createHarness(working, { background, requestKey: "workbench-mcp:blocking", heldSteers: [pending] });
  const answered = createHarness(working, {
    background: { ...background, answer: { response, answeredAt: 2 } }, requestKey: "workbench-mcp:blocking",
  });
  for (const harness of [held, answered]) {
    await assert.rejects(harness.controller.respond({ ...request(), requestKey: background.requestKey, activatedSkillPaths: undefined }),
      /already on its way/u);
    assert.deepEqual(harness.events, []);
  }
});

const settingAside = (outcome: "dismissed" | "todo") => ({
  projectId, threadId, requestKey: background.requestKey, ...outcome === "todo" ? { outcome, todo: "Ship it? — continue?" } : { outcome },
});

test("dismissing a background questionnaire records it set aside and removes it, telling the agent nothing", async () => {
  const harness = createHarness(working, { background, requestKey: "workbench-mcp:blocking" });
  await harness.controller.setAside(settingAside("dismissed"));
  assert.deepEqual(harness.events, ["record", "removed"], "no steer, quiet or otherwise");
  assert.deepEqual([recorded(harness).request, recorded(harness).response, recorded(harness).setAside, recorded(harness).askedAfterItemId],
    [background.request, { answers: {} }, "dismissed", "item-7"]);
});

test("turning a background questionnaire into a todo adds the todo first, and a failed todo keeps it open", async () => {
  const harness = createHarness(working, { background, requestKey: "workbench-mcp:blocking" });
  await harness.controller.setAside(settingAside("todo"));
  assert.deepEqual(harness.events, ["todo", "record", "removed"]);
  assert.deepEqual(harness.requests[0].params, { text: "Ship it? — continue?" });
  assert.equal(recorded(harness).setAside, "todo");

  const failing = createHarness(working, { background, requestKey: "workbench-mcp:blocking", todoError: "todo store down" });
  await assert.rejects(failing.controller.setAside(settingAside("todo")), /todo store down/u);
  assert.deepEqual(failing.events, ["todo"], "nothing recorded, nothing removed");
});

test("only open background questionnaires the agent is not waiting on can be set aside", async () => {
  const waited = createHarness(working, { background: { ...background, waiting: true }, requestKey: "workbench-mcp:blocking" });
  await assert.rejects(waited.controller.setAside(settingAside("dismissed")), /waiting on/u);
  const gone = createHarness(working, { requestKey: "workbench-mcp:blocking" });
  await assert.rejects(gone.controller.setAside(settingAside("todo")), /no longer open/u);
  const answered = createHarness(working, { background: { ...background, answer: { response, answeredAt: 2 } }, requestKey: "workbench-mcp:blocking" });
  await assert.rejects(answered.controller.setAside(settingAside("dismissed")), /no longer open/u, "its answer is already on its way");
  assert.deepEqual([...waited.events, ...gone.events, ...answered.events], []);
});

test("a waited-on background questionnaire leaves with its blocking answer, recorded with where it was asked", async () => {
  const harness = createHarness({
    kind: "needsAttention", reason: "pendingInput", requestKey: background.requestKey, settled: false, turnId,
  }, { background: { ...background, waiting: true }, requestKey: background.requestKey });
  await harness.controller.route({ ...request(), requestKey: background.requestKey, activatedSkillPaths: undefined, supplementalInput: undefined });
  assert.deepEqual(harness.events, ["waiter", "settled", "removed", "record"]);
  assert.equal(recorded(harness).askedAfterItemId, "item-7");
});

test("live approvals are answered at once without an admission hold", async () => {
  const harness = createHarness(held, { liveApprovalKey: "approval" });
  assert.deepEqual(await harness.controller.respond({ ...request(), requestKey: "approval" }), { ok: true, route: "live" });
  assert.deepEqual(harness.admitted, []);
});
