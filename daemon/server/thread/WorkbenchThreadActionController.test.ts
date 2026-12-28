/* Exports: none. Protect WB action ownership, accepted-message settlement, orphaned stop settlement, parent-agent stop questionnaire dismissal, stops halting the stopped thread's subagents with their cause, compaction opening before its questionnaire hold, queued messages kept for an answer, undelivered steer resend/dismiss (a dismissed background answer reopening its questionnaire), user shell stops, agent messages queued behind compaction, held agent messages opening the next admitted input, user-stopped sidebar threads awaiting resume, agent-message redelivery, reactions steering a running turn or held without starting one, and Browse screenshots steering only their command's live turn. */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import { test } from "node:test";
import WorkbenchThreadActionController, { type WorkbenchThreadActionOwners } from "./WorkbenchThreadActionController";
import { WorkbenchThreadCreationNotDispatchedError } from "workbench-shared/workbench/provider/provider-thread";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import { NativeThreadIdSchema, ProjectIdSchema, WorkbenchItemIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import {
  createWorkbenchAgentMessageText, readWorkbenchAgentMessageInput, readWorkbenchAgentMessageText,
} from "workbench-shared/workbench/thread/thread-agent-message";
import {
  WORKBENCH_THREAD_RECOVERY_MESSAGE, WORKBENCH_UNFINISHED_TURN_MESSAGE, createWorkbenchQuestionnaireResponseInput, createWorkbenchThreadRecoveryInput,
  createWorkbenchUnfinishedTurnInput, isWorkbenchQuietAnswerInput,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import { HELD_STEER_ENTRY_PREFIXES } from "workbench-shared/workbench/thread/thread-held-steer-owners";
import type { WorkbenchAdmissionHold } from "./WorkbenchInputAdmissionController";
import WorkbenchThreadAdmissionController, { type WorkbenchThreadAdmissionTicket } from "./WorkbenchThreadAdmissionController";
import WorkbenchThreadInbox, { type WorkbenchThreadInboxOwners } from "./WorkbenchThreadInbox";
import { WorkbenchSkillActivationMismatchError } from "workbench-shared/workbench/thread/thread-skill-mentions";

const review = { name: "review", description: "", path: "C:/skills/review/SKILL.md", relativePath: "skills/review/SKILL.md" };

function fixture(providerWarning?: string) {
  const unused = async (): Promise<never> => { throw new Error("Unexpected operation."); };
  const projectId = ProjectIdSchema.parse("project");
  const threadId = WorkbenchThreadIdSchema.parse("wb-thread");
  const messages: object[] = [];
  const connections: string[] = [];
  const warnings: string[] = [];
  const stops: string[] = [];
  const mutations: object[] = [];
  const stopOrder: string[] = [];
  const stoppedTurns: string[] = [];
  /** Subagent halts each stop asked for, with what the stop had done by then. */
  const halts: string[] = [];
  let interruptFailure = false;
  let titleFailure = false;
  const provider: WorkbenchProvider = {
    threads: {
      reconcile: unused, readLatest: unused, messageAgent: unused,
      latestTurn: async () => ({ id: "wb-turn", status: "inProgress" }) as never, admitTurn: unused,
      history: { materialize: unused },
      create: unused, list: unused, read: unused,
      submit: async input => { messages.push(input); return { kind: "steered", turnId: "wb-turn", ...(providerWarning ? { warning: providerWarning } : {}) }; },
      rename: unused, replaceSession: unused, relocate: unused,
      interrupt: async threadId => {
        stopOrder.push("interrupt");
        if (interruptFailure) throw new Error("interruption failed");
        stops.push(threadId);
      },
      isTurnLive: unused,
      materialize: unused,
    },
    configuration: { modelContext: { read: unused }, models: { read: unused }, guidance: { contains: unused } },
  };
  const recorded: object[] = [];
  /** What the stop had done by the time each virtual-steer release ran. */
  const releases: string[] = [];
  /** Holds admitted with their routes, which run only when a test runs them. */
  const admitted: Array<{ hold: WorkbenchAdmissionHold; route: () => Promise<void> }> = [];
  /** The thread's latest turn; a thread without one routes its first message before answering. */
  const history = { turnId: null as string | null, dueCause: null as "noCache" | null };
  const admission = new WorkbenchThreadAdmissionController();
  const steers: WorkbenchThreadInboxOwners["questionnaireSteers"] & WorkbenchThreadActionOwners["questionnaireSteers"] = {
    hold: async () => false,
    keep: unused,
    release: async threadId => { releases.push(`${threadId}:${stopOrder.join(",")}`); },
    awaitsAnswer: async () => false,
  };
  const autoCompact: WorkbenchThreadInboxOwners["autoCompact"] & WorkbenchThreadActionOwners["autoCompact"] = {
    observe: async () => "noCache",
    // The lane admits inside its own ticket, as the real one does.
    submit: async (threadId, _provider, message, deliver, _due, options) => {
      const preempted = await options?.beforeAdmission?.();
      if (preempted !== null && preempted !== undefined) return preempted;
      return await admission.run(threadId, ticket => deliver(message, { admission: ticket }));
    },
    run: unused,
    adopt: unused,
    queueBehindCompaction: unused,
    bounceCause: async () => history.dueCause,
  };
  const admissions: WorkbenchThreadInboxOwners["admissions"] = {
    admit: async (hold, route) => {
      admitted.push({ hold, route: () => route(WorkbenchItemIdSchema.parse(`item:${hold.entryKey}`)) });
      return WorkbenchItemIdSchema.parse(`item:${hold.entryKey}`);
    },
  };
  let controller: WorkbenchThreadActionController | null = null;
  const actions = () => {
    if (!controller) throw new Error("The controller is not built yet.");
    return controller;
  };
  const owners: WorkbenchThreadActionOwners = {
    admission,
    components: { extensions: unused, images: unused, keep: unused, kept: unused, results: unused },
    questionnaireSteers: steers,
    inbox: {
      userTurn: (...args) => inbox.userTurn(...args),
      adoptCompactionQueue: (...args) => inbox.adoptCompactionQueue(...args),
    },
    questionnaireAnswers: { resendAnswer: unused },
    usageLimits: { limitedProvider: async () => null },
    autoCompact,
    compaction: { compact: unused },
    approvals: { list: () => [] },
    reconciliation: { reconcile: unused },
    transcripts: { readPage: unused, history: unused, heldSteers: unused, readItem: unused },
    transcript: {
      record: async observations => { recorded.push(...observations); return undefined as never; },
      read: async () => (history.turnId ? { turns: [{ id: history.turnId }] } : null) as never,
      recordThreadStop: async (_threadId, turnId) => { stoppedTurns.push(turnId); },
    },
    shells: {
      stopCall: () => { throw new Error("Unexpected call stop."); },
      startShellNow: () => { throw new Error("Unexpected shell start."); },
      interruptForSteer: () => { throw new Error("Unexpected wait cut."); },
    },
    settlement: { settleIfOrphaned: async () => { stopOrder.push("settle"); return false; } },
    continuations: { cancel: async () => undefined },
    handoffs: { stop: async () => undefined },
    providers: {
      get: key => { assert.equal(key, "codex"); return provider; },
      submitWithinAdmission: (async (key: string, input: Parameters<WorkbenchProvider["threads"]["submit"]>[0], ticket: WorkbenchThreadAdmissionTicket) => {
        assert.equal(key, "codex");
        assert.equal(admission.admits(input.threadId, ticket), true, "delivered inside the admission it holds");
        return await provider.threads.submit(input);
      }) as never,
    },
    projects: { resolveProjectById: unused },
    identities: { resolveTurn: unused, resolve: async () => ({
      projectId, projectRoot: "C:/project", threadId,
      bindings: [{
        harness: "codex", nativeLocation: "C:/project",
        nativeThreadId: NativeThreadIdSchema.parse("native-thread"), pending: false, turnIndex: 0,
      }],
    }) },
    profiles: { captureCreationProfile: unused, captureCreationProfileForProject: unused },
    skills: { read: unused, deactivate: unused },
    goals: { set: unused, clear: unused },
    todos: { add: unused, remove: unused, setRequired: unused, setText: unused },
    addressedFeedback: { detach: unused },
    taskSlices: { start: unused, stopRun: unused, resolve: unused },
    vis: { setControl: unused, endById: unused },
    backgroundQuestionnaires: { read: async () => [], reopen: unused },
    subagents: { takeBack: unused, promoteForUser: unused, haltChildren: async (threadId, cause) => { halts.push(`${threadId}:${cause}:${stopOrder.join(",")}`); } },
    readSkills: async () => [review],
    state: {
      getCanonicalThreadEntry: async () => null,
      reportAgentMessageHeld: unused,
      listPendingQuestionnaires: () => [],
      readGitCommitDetails: unused,
      readGitCommitRefs: unused,
      handleRequest: async (connectionId, request) => {
        connections.push(connectionId);
        mutations.push(request);
        stopOrder.push("mutation");
        return titleFailure
          ? { error: { code: "invalidProjectObservation", message: "The connection does not observe this project." } }
          : { result: { accepted: true, revision: 1 } };
      },
    },
    log: entry => warnings.push(formatProcessLog(entry)),
  };
  const inbox = new WorkbenchThreadInbox({
    identities: owners.identities, transcript: owners.transcript, admissions, admission,
    // Read at call time, so a test replacing a provider port reaches the inbox too.
    providers: {
      get: key => owners.providers.get(key),
      submitWithinAdmission: (key, input, ticket) => owners.providers.submitWithinAdmission(key, input, ticket),
      renderAgentMessage: async (_key, _threadId, message) => message,
      messageAgentWithinAdmission: unused,
      hiddenTurnWithinAdmission: unused,
    },
    questionnaireSteers: steers, autoCompact,
    holds: {
      usageLimited: threadId => actions().usageLimited(threadId),
      awaitsResume: threadId => actions().awaitsResume(threadId),
      holdAgentMessage: (threadId, message) => actions().holdAgentMessage(threadId, message),
      recordUsageLimitHold: (threadId, message) => actions().recordUsageLimitHoldFor(threadId, message),
      recordReactionHold: (threadId, input, heldItemId) => actions().recordReactionHold(threadId, input, heldItemId),
    },
    questionnaires: { route: unused },
    readSkills: (...args) => owners.readSkills(...args),
    log: owners.log,
  });
  controller = new WorkbenchThreadActionController(owners);
  return {
    provider, owners, steers, autoCompact, inbox,
    controller, messages, connections, warnings, stops, mutations, stopOrder, stoppedTurns, halts, recorded, releases,
    admitted, history, admission,
    failInterrupt: () => { interruptFailure = true; },
    failTitle: () => { titleFailure = true; },
  };
}

test("shell stops reach Codex call ids through item source aliases and reject commands that already ended", async () => {
  const f = fixture();
  const stops: Array<{ threadId: string; references: readonly string[] }> = [];
  let running = true;
  f.owners.shells.stopCall = (threadId, references) => { stops.push({ threadId, references }); return running; };
  f.owners.transcript.read = async request => {
    assert.deepEqual(request, { threadId: "wb-thread", turnLimit: 1 });
    return { rows: { itemSourceAliases: [
      { item_identity_id: "shell-item", reference: "call_native" },
      { item_identity_id: "other-item", reference: "call_other" },
    ] } } as never;
  };
  assert.deepEqual(await f.controller.handle("thread/call/stop", { threadId: "native-thread", itemId: "shell-item" }), { ok: true });
  assert.deepEqual(stops, [{ threadId: "wb-thread", references: ["shell-item", "call_native"] }]);
  running = false;
  await assert.rejects(f.controller.handle("thread/call/stop", { threadId: "wb-thread", itemId: "shell-item" }), /no longer running/);
});

test("starting a queued shell now reaches it through the same aliases and rejects one that already left the queue", async () => {
  const f = fixture();
  const starts: Array<{ threadId: string; references: readonly string[] }> = [];
  let queued = true;
  f.owners.shells.startShellNow = (threadId, references) => { starts.push({ threadId, references }); return queued; };
  f.owners.transcript.read = async () => ({ rows: { itemSourceAliases: [
    { item_identity_id: "shell-item", reference: "call_native" },
  ] } }) as never;
  assert.deepEqual(await f.controller.handle("thread/shell/start", { threadId: "native-thread", itemId: "shell-item" }), { ok: true });
  assert.deepEqual(starts, [{ threadId: "wb-thread", references: ["shell-item", "call_native"] }]);
  queued = false;
  await assert.rejects(f.controller.handle("thread/shell/start", { threadId: "wb-thread", itemId: "shell-item" }), /no longer queued/);
});

test("a user cutting waits reaches the Workbench thread as a user steer, not the native id it was named by", async () => {
  const f = fixture();
  const cuts: Array<{ threadId: string; sender: unknown }> = [];
  f.owners.shells.interruptForSteer = (threadId, sender) => { cuts.push({ threadId, sender }); return 0; };
  assert.deepEqual(await f.controller.handle("thread/waits/interrupt", { threadId: "native-thread" }), { ok: true });
  assert.deepEqual(cuts, [{ threadId: "wb-thread", sender: undefined }]);
});

test("a user ending a vis from its card records a Workbench vis end item in the thread's latest turn", async () => {
  const f = fixture();
  const sessionId = "4b6d8f0e-6a52-4d2f-9c1e-2f5a7b3c9d10";
  f.owners.vis.endById = async (threadId, id) => {
    assert.deepEqual([threadId, id], ["native-thread", sessionId]);
    return { sessionId, path: "mock.tsx", failure: null };
  };
  f.owners.transcript.read = async request => {
    assert.deepEqual(request, { threadId: "wb-thread", turnLimit: 1 });
    return { turns: [{ id: "wb-turn-latest" }] } as never;
  };
  assert.deepEqual(await f.controller.handle("thread/vis/end", { threadId: "native-thread", sessionId }), { ok: true });
  assert.equal(f.recorded.length, 1);
  const [observation] = f.recorded as Array<{ kind: string; threadId: string; turnId: string; lifecycle: string; item: Record<string, unknown> }>;
  assert.equal(observation.kind, "item");
  assert.equal(observation.threadId, "wb-thread");
  assert.equal(observation.turnId, "wb-turn-latest");
  assert.equal(observation.lifecycle, "completed");
  assert.deepEqual({ ...observation.item, id: "" }, { type: "visEnd", id: "", sessionId, path: "mock.tsx" });

  f.owners.vis.endById = async () => { throw new Error("That vis session is no longer live."); };
  await assert.rejects(f.controller.handle("thread/vis/end", { threadId: "wb-thread", sessionId }), /no longer live/);
  assert.equal(f.recorded.length, 1, "a session that did not end records nothing");
});

test("provider deletion resolves aliases without mutating WB state and preserves failures", async () => {
  const f = fixture();
  const deleted: string[] = [];
  f.provider.threads.delete = async threadId => { deleted.push(threadId); };
  assert.deepEqual(await f.controller.handle("thread/provider/delete", { threadId: "native-thread" }), { ok: true });
  assert.deepEqual(deleted, ["wb-thread"]);
  assert.deepEqual(f.mutations, []);
  f.provider.threads.delete = async () => { throw new Error("provider refused deletion"); };
  await assert.rejects(f.controller.handle("thread/provider/delete", { threadId: "wb-thread" }), /provider refused deletion/);
  assert.deepEqual(f.mutations, []);
});

test("creation preparation failure is distinct from an uncertain provider failure", async () => {
  const f = fixture();
  const input = { projectId: "project", profile: { kind: "snapshot" as const,
    selection: { kind: "custom" as const, settings: {
      agentPath: null, harness: "codex" as const, model: "test",
      reasoningEffort: null, serviceTier: null,
    } },
  } };
  const location = { rootPath: "C:/project", roots: ["C:/project"] };
  f.owners.projects.resolveProjectById = async () => { throw new Error("project unavailable"); };
  await assert.rejects(f.controller.createForLaunch(input, "launch", location), error =>
    error instanceof WorkbenchThreadCreationNotDispatchedError);
  f.owners.projects.resolveProjectById = async () => ({
    id: ProjectIdSchema.parse("project"), kind: "git", root: "C:/project",
    rootPath: "C:/project", roots: [{ id: "root", name: "project",
      root: "C:/project", rootPath: "C:/project", relativePath: "." }],
  });
  f.owners.profiles.captureCreationProfileForProject = async () => ({
    cwd: "C:/project",
    selection: { kind: "custom", settings: {
      agentPath: null, harness: "codex", model: "test",
      reasoningEffort: null, serviceTier: null,
    } },
  }) as never;
  f.provider.threads.create = async () => { throw new Error("native response lost"); };
  await assert.rejects(f.controller.createForLaunch(input, "launch", location), error =>
    error instanceof Error && !(error instanceof WorkbenchThreadCreationNotDispatchedError)
    && error.message === "native response lost");
});

test("canonical page reads do not require an available provider", async () => {
  const f = fixture();
  const reads: string[] = [];
  const page = {
    nextCursor: null, questionnaireEntries: [], steerEntries: [], browseResultEntries: [],
    thread: { harness: "codex", id: "wb-thread", isDraft: false },
  };
  Object.assign(f.owners, {
    transcripts: {
      readPage: async (input: { threadId: string }) => {
        reads.push(input.threadId);
        return page as never;
      },
    },
  });
  f.owners.providers.get = () => { throw new Error("provider unavailable"); };
  const identity = await f.owners.identities.resolve({ threadId: WorkbenchThreadIdSchema.parse("wb-thread") });
  assert.ok(identity);
  f.owners.identities.resolve = async () => ({ ...identity, bindings: [
    ...identity.bindings,
    { harness: "opencode", nativeLocation: "C:/project", nativeThreadId: NativeThreadIdSchema.parse("other-native"), pending: false, turnIndex: 1 },
  ] });
  assert.deepEqual(await f.controller.handle("thread/page/read", { threadId: "wb-thread", cursor: null }), {
    ...page,
    thread: { ...page.thread, autoCompactCause: "noCache" },
  });
  assert.deepEqual(reads, ["wb-thread"]);
});

test("missing targets identify durable identity resolution and the requested thread", async () => {
  const f = fixture();
  f.owners.identities.resolve = async () => null;
  await assert.rejects(
    f.controller.handle("thread/compact", { threadId: "missing-thread" }),
    /durable Workbench identity.*missing-thread/iu,
  );
});

test("provider deletion rejects unsupported and ambiguous targets before any destructive call", async () => {
  const f = fixture();
  await assert.rejects(f.controller.handle("thread/provider/delete", { threadId: "wb-thread" }), /does not support/);
  const identity = await f.owners.identities.resolve({ threadId: WorkbenchThreadIdSchema.parse("wb-thread") });
  assert.ok(identity);
  f.owners.identities.resolve = async () => ({ ...identity, bindings: [
    ...identity.bindings, { ...identity.bindings[0]!, harness: "claude" },
  ] });
  f.provider.threads.delete = async () => assert.fail("Ambiguous deletion must not reach the provider");
  await assert.rejects(f.controller.handle("thread/provider/delete", { threadId: "wb-thread" }), /unambiguous/);
  assert.deepEqual(f.mutations, []);
});

test("provider deletion delegates to the current provider after compaction adds historical bindings", async () => {
  const f = fixture();
  const identity = await f.owners.identities.resolve({ threadId: WorkbenchThreadIdSchema.parse("wb-thread") });
  assert.ok(identity);
  f.owners.identities.resolve = async () => ({ ...identity, bindings: [
    ...identity.bindings,
    { ...identity.bindings[0]!, nativeThreadId: NativeThreadIdSchema.parse("older-native-thread") },
  ] });
  const deleted: string[] = [];
  f.provider.threads.delete = async threadId => { deleted.push(threadId); };
  await f.controller.handle("thread/provider/delete", { threadId: "wb-thread" });
  assert.deepEqual(deleted, ["wb-thread"]);
  assert.deepEqual(f.mutations, [], "deletion must not mutate Workbench state or history");
});

test("message admission ignores browser steer classification", async () => {
  const f = fixture();
  await f.controller.handle("thread/message/submit", {
    threadId: "wb-thread", clientMessageId: "message", input: [], intent: "steer", expectedTurnId: "stale-turn",
  });
  assert.deepEqual(f.messages, [{
    threadId: "wb-thread", clientMessageId: "message", input: [], intent: "continue",
  }]);
});

test("claimed skill activations that disagree with the daemon's catalog reject the message before it is held or sent", async () => {
  const f = fixture();
  let held = 0;
  f.steers.hold = async () => { held += 1; return false; };
  const submit = (activatedSkillPaths?: string[]) => f.controller.handle("thread/message/submit", {
    threadId: "wb-thread", clientMessageId: "message", intent: "continue",
    input: [{ type: "text", text: "/review please", text_elements: [] }],
    ...(activatedSkillPaths ? { context: { activatedSkillPaths } } : {}),
  });
  const rejected = await submit(["C:/gone/stale/SKILL.md"]).catch(error => error);
  assert.ok(rejected instanceof WorkbenchSkillActivationMismatchError);
  assert.deepEqual(rejected.mismatch.activatableSkills, [review]);
  assert.equal(held, 0);
  assert.deepEqual(f.messages, []);

  await submit([review.path]);
  await submit();
  assert.equal(f.messages.length, 2, "matching claims and senders that claim nothing go through");
});

test("a message to a held questionnaire's ended turn is held as a virtual steer, never sent to the provider", async () => {
  const f = fixture();
  const held: object[] = [];
  f.steers.hold = async (threadId, message) => { held.push({ threadId, message }); return true; };
  const result = await f.controller.handle("thread/message/submit", {
    threadId: "native-thread", clientMessageId: "message", input: [{ type: "text", text: "later", text_elements: [] }], intent: "continue",
  });
  assert.equal(result.kind, "queued");
  assert.deepEqual(f.messages, []);
  assert.deepEqual(held, [{ threadId: "wb-thread", message: {
    clientMessageId: "message", input: [{ type: "text", text: "later", text_elements: [] }], intent: "continue", heldForAnswer: "steer",
  } }]);
});

test("a message to a thread with history is held before any routing, its sender answered at once, and routed afterwards", async () => {
  const f = fixture();
  f.history.turnId = "wb-turn";
  let checkedSkills = false;
  f.owners.readSkills = async () => { checkedSkills = true; return [review]; };
  const result = await f.controller.handle("thread/message/submit", {
    threadId: "wb-thread", clientMessageId: "message", intent: "continue",
    input: [{ type: "text", text: "/review please", text_elements: [] }], context: { activatedSkillPaths: [review.path] },
  });
  assert.deepEqual(result, { kind: "queued" });
  assert.deepEqual([f.messages, checkedSkills], [[], false], "nothing but the hold happens before the sender hears back");
  const [{ hold, route }] = f.admitted as [typeof f.admitted[number]];
  assert.deepEqual([hold.entryKey, hold.clientId, hold.turnId], ["admission:message", "message", "wb-turn"]);
  await route();
  assert.equal(checkedSkills, true);
  assert.deepEqual(f.messages.map(message => (message as { clientMessageId: string }).clientMessageId), ["message"]);
  assert.ok(f.messages.every(message => !("heldItemId" in message)), "the hold's id never reaches the provider");
});

test("a held message that fails routing fails its hold, never its already-answered sender", async () => {
  const f = fixture();
  f.history.turnId = "wb-turn";
  await f.controller.handle("thread/message/submit", {
    threadId: "wb-thread", clientMessageId: "message", intent: "continue",
    input: [{ type: "text", text: "/review", text_elements: [] }], context: { activatedSkillPaths: ["C:/gone/stale/SKILL.md"] },
  });
  await assert.rejects(f.admitted[0].route(), WorkbenchSkillActivationMismatchError);
});

test("a badge-less send bounces on any cause due when it arrives, published or not, and never while a questionnaire takes it as a virtual steer", async () => {
  const f = fixture();
  f.history.turnId = "wb-turn";
  f.history.dueCause = "noCache";
  const send = () => f.controller.handle("thread/message/submit", {
    threadId: "wb-thread", clientMessageId: "message", intent: "continue", input: [], expectAutoCompact: false,
  });
  assert.deepEqual(await send(), { kind: "autoCompactDue" });
  assert.deepEqual(f.admitted, []);
  f.steers.awaitsAnswer = async () => true;
  assert.deepEqual(await send(), { kind: "queued" });
  f.history.dueCause = null;
  f.steers.awaitsAnswer = async () => false;
  assert.deepEqual(await send(), { kind: "queued" });
  assert.equal(f.admitted.length, 2);
});

test("stopping releases virtual steers only after the questionnaire is dismissed", async () => {
  const f = fixture();
  await f.controller.handle("thread/stop", { threadId: "wb-thread", intent: "stop", requestKey: "held-question" });
  assert.deepEqual(f.releases, ["wb-thread:interrupt,settle,mutation"]);
});

test("questionnaire-only stop interrupts provider work before dismissing the question", async () => {
  const f = fixture();
  await f.controller.handle("thread/stop", {
    threadId: "wb-thread", intent: "stop", requestKey: "preserved-question",
  });
  assert.deepEqual(f.stops, ["wb-thread"]);
  assert.deepEqual(f.stopOrder, ["interrupt", "settle", "mutation"]);
});

test("a stop settles Workbench hidden-turn admissions before interrupting, so a turn they start is interrupted", async () => {
  const f = fixture();
  const admitting = Promise.withResolvers<void>();
  f.owners.continuations.cancel = async threadId => {
    assert.equal(threadId, "wb-thread");
    f.stopOrder.push("cancel");
    await admitting.promise;
    f.stopOrder.push("admitted");
  };
  const stopping = f.controller.handle("thread/stop", { threadId: "wb-thread", intent: "stop" });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.stopOrder, ["cancel"]);
  admitting.resolve();
  await stopping;
  assert.deepEqual(f.stopOrder, ["cancel", "admitted", "interrupt", "settle", "mutation"]);
});

test("user and parent stops fail the thread's compaction before interrupting, so the interrupted turn never resumes it", async () => {
  for (const stop of ["user", "parent"] as const) {
    const f = fixture();
    f.owners.handoffs.stop = async threadId => {
      assert.equal(threadId, "wb-thread");
      f.stopOrder.push("compaction stopped");
    };
    if (stop === "user") await f.controller.handle("thread/stop", { threadId: "wb-thread", intent: "stop" });
    else await f.controller.stopThread(WorkbenchThreadIdSchema.parse("wb-thread"));
    assert.equal(f.stopOrder.indexOf("compaction stopped"), 0, stop);
    assert.ok(f.stopOrder.includes("interrupt"), stop);
  }
});

for (const turn of [null, { id: "wb-turn", status: "interrupted" }]) {
  test(`stop with ${turn ? "an ended turn" : "no turn"} still requests thread interruption and dismisses its question`, async () => {
    const f = fixture();
    f.provider.threads.latestTurn = async () => turn as never;
    await f.controller.handle("thread/stop", {
      threadId: "wb-thread", intent: "stop", requestKey: "held-question",
    });
    assert.deepEqual(f.stops, ["wb-thread"]);
    assert.deepEqual(f.stopOrder, ["interrupt", "mutation"]);
    assert.deepEqual(f.stoppedTurns, []);
  });
}

test("a stop names the turn it cut short, and only that turn, as the thread's stopped moment", async () => {
  const f = fixture();
  await f.controller.handle("thread/stop", { threadId: "wb-thread", intent: "stop" });
  assert.deepEqual(f.stoppedTurns, ["wb-turn"]);
});

test("repeated stop does not need the previous turn's identity", async () => {
  const f = fixture();
  await f.controller.handle("thread/stop", { threadId: "wb-thread", intent: "stop" });
  f.provider.threads.latestTurn = async () => ({ id: "wb-turn", status: "interrupted" }) as never;
  await f.controller.handle("thread/stop", { threadId: "wb-thread", intent: "stop" });
  assert.deepEqual(f.stops, ["wb-thread", "wb-thread"]);
  assert.deepEqual(f.stopOrder, ["interrupt", "settle", "mutation", "interrupt", "mutation"]);
});

test("failed post-interruption turn lookup does not dismiss the pending questionnaire", async () => {
  const f = fixture();
  f.provider.threads.latestTurn = async () => { throw new Error("turn metadata unavailable"); };
  await assert.rejects(f.controller.handle("thread/stop", {
    threadId: "wb-thread", intent: "stop", requestKey: "seen-question",
  }), /turn metadata unavailable/);
  assert.deepEqual(f.stops, ["wb-thread"]);
  assert.deepEqual(f.mutations, []);
});

test("title actions preserve connection authorisation and propagate mutation rejection", async () => {
  const f = fixture();
  await f.controller.handle("thread/title/set", { threadId: "wb-thread", title: "new title" }, "observing-connection");
  assert.deepEqual(f.connections, ["observing-connection"]);
  f.failTitle();
  await assert.rejects(f.controller.handle("thread/title/set", { threadId: "wb-thread", title: "not saved" }, "other-connection"), /does not observe/);
  await assert.rejects(f.controller.handle("thread/title/set", { threadId: "wb-thread", title: "not saved" }), /observing connection/);
});

test("stop retains the caller's questionnaire identity instead of selecting a replacement", async () => {
  const f = fixture();
  await f.controller.handle("thread/stop", {
    threadId: "wb-thread", turnId: "obsolete-turn", intent: "stop", requestKey: "seen-question",
  });
  assert.deepEqual(f.stops, ["wb-thread"]);
  assert.equal(f.mutations.length, 1);
  assert.ok("requestKey" in f.mutations[0]);
  assert.equal(f.mutations[0].requestKey, "seen-question");
  assert.deepEqual(f.stopOrder, ["interrupt", "settle", "mutation"]);
});

test("stop without a questionnaire still marks the thread stopped after interrupting", async () => {
  const f = fixture();
  await f.controller.handle("thread/stop", { threadId: "wb-thread", turnId: "wb-turn", intent: "stop" });
  assert.deepEqual(f.stopOrder, ["interrupt", "settle", "mutation"]);
  assert.ok("method" in f.mutations[0]);
  assert.equal(f.mutations[0].method, "workbench/thread-state/stop");
  assert.equal("requestKey" in f.mutations[0], false);
  assert.deepEqual(f.halts, ["wb-thread:userStopped:interrupt,settle,mutation"], "the user's stop halts subagents once it is stopped");
});

test("interrupt holds the questionnaire it names without stopping the thread", async () => {
  const f = fixture();
  await f.controller.handle("thread/interrupt", { threadId: "wb-thread", requestKey: "held-question" });
  assert.deepEqual(f.stops, []);
  assert.deepEqual(f.mutations.map(mutation => "method" in mutation ? mutation.method : null), ["workbench/thread-state/questionnaire/hold"]);
});

function compactFixture(entry: object | null) {
  const f = fixture();
  f.owners.state.getCanonicalThreadEntry = async () => entry as never;
  // Compaction is open from the moment it is requested; its preparation runs inside it.
  f.owners.compaction.compact = async (_threadId, _provider, options) => {
    f.stopOrder.push("compact");
    await options?.prepare?.();
  };
  return f;
}

const threadWaitingOnQuestion = { entryKind: "thread", pendingQuestionnaire: { requestKey: "live-question" } };

test("compact opens compaction first, then holds a sidebar thread's waiting questionnaire inside it", async () => {
  const f = compactFixture(threadWaitingOnQuestion);
  await f.controller.handle("thread/compact", { threadId: "wb-thread" });
  assert.deepEqual(f.stopOrder, ["compact", "mutation"]);
  assert.ok("requestKey" in f.mutations[0]);
  assert.equal(f.mutations[0].requestKey, "live-question");
});

test("compact fails when the questionnaire changed before it could be held", async () => {
  const f = compactFixture(threadWaitingOnQuestion);
  f.owners.state.handleRequest = async () => ({ result: { accepted: false, revision: 1 } });
  await assert.rejects(f.controller.handle("thread/compact", { threadId: "wb-thread" }), /changed before it could be held/u);
});

test("compact holds nothing without a waiting questionnaire or for a subagent's", async () => {
  for (const entry of [
    null,
    { entryKind: "thread", pendingQuestionnaire: null },
    { entryKind: "subagent", pendingQuestionnaire: { requestKey: "child-question" } },
  ]) {
    const f = compactFixture(entry);
    await f.controller.handle("thread/compact", { threadId: "wb-thread" });
    assert.deepEqual(f.stopOrder, ["compact"]);
  }
});

test("messages a compaction kept for a waiting questionnaire become virtual steers and agent holds; none without one", async () => {
  const f = fixture();
  const kept: string[] = [];
  f.owners.questionnaireSteers.keep = async (_threadId, message) => { kept.push(message.clientMessageId); };
  f.owners.state.reportAgentMessageHeld = async () => null;
  f.history.turnId = "wb-turn";
  const agentInput = [{ type: "text" as const, text: createWorkbenchAgentMessageText({ message: "done", senderName: "child", senderThreadId: "child" }), text_elements: [] }];
  const messages = [
    { clientMessageId: "user", intent: "continue" as const, input: [{ type: "text" as const, text: "wait", text_elements: [] }], heldForAnswer: "steer" as const },
    { clientMessageId: "agent", intent: "continue" as const, input: agentInput, heldForAnswer: "agentHold" as const },
  ];
  f.steers.awaitsAnswer = async () => false;
  f.owners.state.getCanonicalThreadEntry = async () => null;
  assert.equal(await f.controller.holdForAnswer(WorkbenchThreadIdSchema.parse("wb-thread"), messages), false);
  assert.deepEqual([kept, f.recorded], [[], []]);
  f.owners.state.getCanonicalThreadEntry = async () => threadWaitingOnQuestion as never;
  assert.equal(await f.controller.holdForAnswer(WorkbenchThreadIdSchema.parse("wb-thread"), messages), true);
  assert.deepEqual(kept, ["user"]);
  const holds = f.recorded as Array<{ entry: { entryKey: string; status: string; input: unknown } }>;
  assert.deepEqual(holds.map(hold => [hold.entry.entryKey.startsWith(HELD_STEER_ENTRY_PREFIXES.agentHold), hold.entry.status]), [[true, "pending"]]);
  assert.equal(readWorkbenchAgentMessageInput(holds[0].entry.input as never)?.message, "done");
});

function agentStopFixture(turnStatus: "inProgress" | "interrupted") {
  const f = fixture();
  const interrupts: string[] = [];
  f.provider.threads.latestTurn = async () => ({ id: "wb-turn", status: turnStatus }) as never;
  f.provider.threads.interrupt = async threadId => {
    f.stopOrder.push("interrupt");
    interrupts.push(threadId);
  };
  f.owners.state.getCanonicalThreadEntry = async () => ({ pendingQuestionnaire: { requestKey: "waiting-question" } }) as never;
  return { ...f, interrupts };
}

test("parent-agent stop interrupts the live turn, then dismisses the questionnaire it retained", async () => {
  const f = agentStopFixture("inProgress");
  await f.controller.stopThread(WorkbenchThreadIdSchema.parse("wb-thread"));
  assert.deepEqual(f.interrupts, ["wb-thread"]);
  assert.deepEqual(f.stopOrder, ["interrupt", "settle", "mutation"]);
  assert.ok("requestKey" in f.mutations[0]);
  assert.equal(f.mutations[0].requestKey, "waiting-question");
  assert.deepEqual(f.halts, ["wb-thread:parentStopped:interrupt,settle,mutation"]);
});

test("parent-agent stop dismisses a questionnaire whose turn already ended", async () => {
  const f = agentStopFixture("interrupted");
  await f.controller.stopThread(WorkbenchThreadIdSchema.parse("wb-thread"), "ancestorStopped");
  assert.deepEqual(f.interrupts, []);
  assert.deepEqual(f.stopOrder, ["mutation"]);
  assert.deepEqual(f.halts, ["wb-thread:ancestorStopped:mutation"], "a stop for an ancestor's halt passes that on to its own subagents");
});

function heldSteer(status: string) {
  return {
    itemId: "steer-item", entryKey: "steer-item", threadId: "wb-thread", turnId: "wb-turn", status,
    input: [{ type: "text", text: "use the DX language features", text_elements: [] }],
    attemptedAt: 1, resolvedAt: 2, requestId: null, canonicalItemId: null, clientUserMessageId: "old-client", error: null,
  };
}

function withSteer(f: ReturnType<typeof fixture>, status: string) {
  f.owners.transcripts.heldSteers = async () => [heldSteer(status)] as never;
}

test("dismissing an undelivered steer records the user's final word, and held steers cannot be dismissed", async () => {
  const f = fixture();
  withSteer(f, "interrupted");
  assert.deepEqual(await f.controller.handle("thread/steer/dismiss", { threadId: "wb-thread", itemId: "steer-item" }), { ok: true });
  assert.equal(f.recorded.length, 1);
  assert.deepEqual((f.recorded[0] as { entry: { status: string }; publicItemId: string }).entry.status, "dismissed");
  assert.equal((f.recorded[0] as { publicItemId: string }).publicItemId, "steer-item");
  withSteer(f, "pending");
  await assert.rejects(f.controller.handle("thread/steer/dismiss", { threadId: "wb-thread", itemId: "steer-item" }), /undelivered/);
  assert.equal(f.recorded.length, 1);
});

test("dismissing an undelivered background answer gives back only the answered questionnaires it carried", async () => {
  const f = fixture();
  const response = { answers: { route: { answers: ["yes"] } } };
  const carrying = (questionnaire: number) => createWorkbenchQuestionnaireResponseInput(response, {
    questionnaire, questions: [{ id: "route", question: "Ship it?" }], context: null,
  });
  f.owners.transcripts.heldSteers = async () => [{ ...heldSteer("failed"), input: [...carrying(2), ...carrying(3)] }] as never;
  const asked = (id: number, answered: boolean) => ({
    id, requestKey: `mcp:${id}`, request: {} as never, askedAfterItemId: null, createdAt: 1, waiting: false,
    ...answered ? { answer: { response, answeredAt: 2 } } : {},
  });
  f.owners.backgroundQuestionnaires.read = async () => [asked(1, true), asked(2, true), asked(3, false)];
  const reopened: string[] = [];
  f.owners.backgroundQuestionnaires.reopen = async (_thread, requestKey) => { reopened.push(requestKey); };
  await f.controller.handle("thread/steer/dismiss", { threadId: "wb-thread", itemId: "steer-item" });
  assert.equal((f.recorded[0] as { entry: { status: string } }).entry.status, "dismissed");
  assert.deepEqual(reopened, ["mcp:2"]);
});

test("resending submits the held input as a fresh message before retiring the undelivered copy", async () => {
  const f = fixture();
  withSteer(f, "failed");
  const result = await f.controller.handle("thread/steer/resend", { threadId: "wb-thread", itemId: "steer-item" });
  assert.equal(result.kind, "steered");
  assert.equal(f.messages.length, 1);
  const message = f.messages[0] as { intent: string; input: unknown; clientMessageId: string };
  assert.equal(message.intent, "continue");
  assert.deepEqual(message.input, heldSteer("failed").input);
  assert.notEqual(message.clientMessageId, "old-client");
  assert.equal((f.recorded[0] as { entry: { status: string } }).entry.status, "dismissed");

  const failed = fixture();
  withSteer(failed, "failed");
  failed.provider.threads.submit = async () => { throw new Error("provider unavailable"); };
  await assert.rejects(failed.controller.handle("thread/steer/resend", { threadId: "wb-thread", itemId: "steer-item" }), /provider unavailable/);
  assert.deepEqual(failed.recorded, []);
});

function agentSteer(itemId: string, status: string, attemptedAt: number, sender = "Rose") {
  return {
    ...heldSteer(status), itemId, entryKey: itemId, turnId: "dead-turn", attemptedAt,
    input: [{ type: "text", text: createWorkbenchAgentMessageText({ message: `note ${itemId}`, senderName: sender, senderThreadId: "child" }), text_elements: [] }],
  };
}

test("a new turn receives the thread's undelivered agent messages oldest first, and their stranded copies retire", async () => {
  const f = fixture();
  const live: string[] = [];
  f.provider.threads.isTurnLive = async (_threadId, turnId) => { live.push(turnId); return true; };
  f.owners.transcripts.heldSteers = async () => [
    agentSteer("later", "interrupted", 30),
    { ...heldSteer("interrupted"), itemId: "user-steer" },
    agentSteer("earlier", "failed", 10),
    agentSteer("still-held", "pending", 20),
    agentSteer("already-dismissed", "dismissed", 5),
  ] as never;
  await f.controller.resendUndeliveredAgentMessages("wb-thread", "new-turn");
  const sent = f.messages as Array<{ intent: string; expectedTurnId: string; input: Array<{ text: string }>; clientMessageId: string }>;
  assert.deepEqual(sent.map(message => [message.intent, message.expectedTurnId, message.input[0].text.includes("note earlier")]), [
    ["steer", "new-turn", true], ["steer", "new-turn", false],
  ]);
  assert.ok(sent[1].input[0].text.includes("note later"));
  assert.ok(sent.every(message => message.clientMessageId !== "old-client"));
  assert.deepEqual((f.recorded as Array<{ publicItemId: string; entry: { status: string } }>)
    .map(entry => [entry.publicItemId, entry.entry.status]), [["earlier", "dismissed"], ["later", "dismissed"]]);
  assert.deepEqual(live, ["new-turn"]);
});

test("agent messages stay undelivered when the new turn already ended or the steer fails", async () => {
  const ended = fixture();
  ended.provider.threads.isTurnLive = async () => false;
  ended.owners.transcripts.heldSteers = async () => [agentSteer("held", "interrupted", 1)] as never;
  await ended.controller.resendUndeliveredAgentMessages("wb-thread", "gone-turn");
  assert.deepEqual([ended.messages, ended.recorded], [[], []]);

  const failed = fixture();
  failed.provider.threads.isTurnLive = async () => true;
  failed.owners.transcripts.heldSteers = async () => [agentSteer("first", "interrupted", 1), agentSteer("second", "interrupted", 2)] as never;
  failed.provider.threads.submit = async () => { throw new Error("turn ended meanwhile"); };
  await assert.rejects(failed.controller.resendUndeliveredAgentMessages("wb-thread", "new-turn"), /turn ended meanwhile/);
  assert.deepEqual(failed.recorded, []);
});

test("a held agent message is recorded pending on the latest turn, needs the user's attention, and steers the next running turn", async () => {
  const f = fixture();
  const attention: string[] = [];
  f.owners.state.reportAgentMessageHeld = async (projectId, threadId) => { attention.push(`${projectId}:${threadId}`); return null as never; };
  f.owners.transcript.read = async () => ({ turns: [{ id: "ended-turn" }] }) as never;
  await f.controller.holdAgentMessage("wb-thread", { message: "review is done", senderName: "Rose", senderThreadId: "child" });
  const [held] = f.recorded as Array<{ kind: string; entry: { entryKey: string; status: string; turnId: string; input: Array<{ text: string }> } }>;
  assert.equal(held?.kind, "steer");
  assert.equal(held.entry.status, "pending");
  assert.equal(held.entry.turnId, "ended-turn");
  assert.ok(held.entry.entryKey.startsWith(HELD_STEER_ENTRY_PREFIXES.agentHold));
  assert.deepEqual(readWorkbenchAgentMessageInput(held.entry.input as never)?.message, "review is done");
  assert.deepEqual(attention, ["project:wb-thread"]);

  const next = fixture();
  next.provider.threads.isTurnLive = async () => true;
  next.owners.transcripts.heldSteers = async () => [
    { ...agentSteer("waiting", "pending", 1), entryKey: `${HELD_STEER_ENTRY_PREFIXES.agentHold}waiting` },
    agentSteer("other-pending", "pending", 2),
  ] as never;
  await next.controller.resendUndeliveredAgentMessages("wb-thread", "new-turn");
  assert.deepEqual((next.messages as Array<{ intent: string; input: Array<{ text: string }> }>)
    .map(message => [message.intent, message.input[0].text.includes("note waiting")]), [["steer", true]]);
  assert.deepEqual((next.recorded as Array<{ publicItemId: string; entry: { status: string } }>)
    .map(entry => [entry.publicItemId, entry.entry.status]), [["waiting", "dismissed"]]);
});

function reactionFixture(live: boolean) {
  const f = fixture();
  f.owners.transcript.read = async () => ({ turns: [{ id: "latest-turn" }] }) as never;
  f.provider.threads.isTurnLive = async () => live;
  // The reaction hold reads back as a held steer once recorded; the dismissal that retires it is recorded after.
  f.owners.transcripts.heldSteers = async () => (f.recorded as Array<{ kind: string; entry: { entryKey: string } }>)
    .filter(({ kind }) => kind === "steer").slice(0, 1).map(({ entry }) => ({ ...entry, itemId: entry.entryKey })) as never;
  const input = createWorkbenchQuestionnaireResponseInput({ answers: { reaction: { answers: ["perfect"] } } }, {
    questionnaire: 2, questions: [{ id: "reaction", question: "Sqlite?", reaction: true }], context: null,
  });
  return { f, input };
}

test("a reaction-only answer is admitted as the user's steer under its key, and steers a running turn without asking for attention", async () => {
  const { f, input } = reactionFixture(true);
  await f.inbox.liveSteer("wb-thread", { clientMessageId: "workbench-mcp:ask", input }, { otherwise: "hold" });
  const [{ hold, route }] = f.admitted as [typeof f.admitted[number]];
  assert.deepEqual([hold.entryKey, hold.clientId, hold.turnId], ["admission:workbench-mcp:ask", "workbench-mcp:ask", "latest-turn"]);
  assert.equal(isWorkbenchQuietAnswerInput(hold.input as never), true, "the held steer's text is the answer");
  assert.deepEqual(f.messages, [], "nothing routes before its admission does");
  await route();
  const sent = f.messages as Array<{ intent: string; expectedTurnId: string; clientMessageId: string; input: typeof input }>;
  assert.deepEqual(sent.map(message => [message.intent, message.expectedTurnId, message.clientMessageId]), [
    ["steer", "wb-turn", "workbench-mcp:ask"],
  ], "steer-only, so a turn that ended meanwhile is never restarted");
  assert.deepEqual(f.recorded, [], "the admission settles its own hold, as for any steer");
});

test("a reaction-only answer to a thread with no running turn adopts its admission hold as a reaction hold for the next input, never starting a turn", async () => {
  const { f, input } = reactionFixture(false);
  await f.inbox.liveSteer("wb-thread", { clientMessageId: "workbench-mcp:ask", input }, { otherwise: "hold" });
  await f.admitted[0].route();
  assert.deepEqual(f.messages, []);
  const [held] = f.recorded as Array<{ publicItemId: string; entry: { entryKey: string; status: string } }>;
  assert.deepEqual([held.publicItemId, held.entry.status], ["item:admission:workbench-mcp:ask", "pending"], "one bubble stays pending");
  assert.ok(held.entry.entryKey.startsWith(HELD_STEER_ENTRY_PREFIXES.reactionHold));
  const opened = await f.controller.withHeldAgentMessages("wb-thread", [{ type: "text", text: "next", text_elements: [] }],
    async carried => ({ result: carried, delivered: true }));
  assert.deepEqual(opened.map(part => part.type === "text" && isWorkbenchQuietAnswerInput([part])), [true, false]);
});

function screenshotFixture({ live, latestTurnId }: { live: boolean; latestTurnId: string }) {
  const f = fixture();
  const delivered: string[] = [];
  f.provider.threads.latestTurn = async () => ({ id: latestTurnId, status: "inProgress" }) as never;
  f.provider.threads.isTurnLive = async () => live;
  Object.assign(f.provider, { browse: { screenshot: async ({ turnId }: { turnId: string }) => {
    delivered.push(turnId);
    return { kind: "injected", acceptedAt: 1, turnId };
  } } });
  return { f, delivered };
}

test("a Browse screenshot steers the running provider's live turn its command ran in, only once the thread's admission lane is free", async () => {
  const { f, delivered } = screenshotFixture({ live: true, latestTurnId: "command-turn" });
  const lane = Promise.withResolvers<void>();
  const busy = f.admission.run("wb-thread", () => lane.promise);
  const delivery = f.controller.deliverScreenshot("wb-thread", { turnId: "command-turn", imageUrl: "image" });
  await Promise.resolve();
  assert.deepEqual(delivered, [], "admission work ahead of it finishes first");
  lane.resolve();
  await busy;
  assert.deepEqual(await delivery, { kind: "injected", acceptedAt: 1, turnId: "command-turn" });
  assert.deepEqual(delivered, ["command-turn"]);
});

test("a Browse screenshot whose turn ended or was superseded reports turnEnded without reaching the provider", async () => {
  for (const { live, latestTurnId } of [{ live: false, latestTurnId: "command-turn" }, { live: true, latestTurnId: "newer-turn" }]) {
    const { f, delivered } = screenshotFixture({ live, latestTurnId });
    assert.deepEqual(await f.controller.deliverScreenshot("wb-thread", { turnId: "command-turn", imageUrl: "image" }), { kind: "turnEnded" });
    assert.deepEqual([delivered, f.messages], [[], []], "never steered, never started a turn");
  }
});

function texts(input: readonly { type: string; text?: string }[]) {
  return input.map(part => part.type === "text" ? readWorkbenchAgentMessageText(part.text!)?.message ?? part.text : part.type);
}

test("the next admitted input opens with the thread's held and undelivered agent messages, oldest first, retiring their copies", async () => {
  const f = fixture();
  f.owners.transcripts.heldSteers = async () => [
    agentSteer("later", "interrupted", 30),
    { ...heldSteer("interrupted"), itemId: "user-steer" },
    agentSteer("earlier", "failed", 10),
    { ...agentSteer("waiting", "pending", 20), entryKey: `${HELD_STEER_ENTRY_PREFIXES.agentHold}waiting` },
    agentSteer("other-pending", "pending", 2),
    agentSteer("already-dismissed", "dismissed", 5),
  ] as never;
  const admitted: unknown[][] = [];
  const steer = [{ type: "text" as const, text: "that bug is the coordinator's", text_elements: [] }];
  const result = await f.controller.withHeldAgentMessages("wb-thread", steer, async input => {
    admitted.push(texts(input));
    return { result: "started", delivered: true };
  });
  assert.equal(result, "started");
  assert.deepEqual(admitted, [["note earlier", "note waiting", "note later", "that bug is the coordinator's"]]);
  assert.deepEqual((f.recorded as Array<{ publicItemId: string; entry: { status: string } }>)
    .map(entry => [entry.publicItemId, entry.entry.status]), [["earlier", "dismissed"], ["waiting", "dismissed"], ["later", "dismissed"]]);
});

test("held agent messages replace a bare resume, and input without held messages passes through untouched", async () => {
  const f = fixture();
  f.owners.transcripts.heldSteers = async () => [agentSteer("only", "interrupted", 1)] as never;
  const admitted: unknown[][] = [];
  const admit = async (input: Parameters<Parameters<typeof f.controller.withHeldAgentMessages>[2]>[0]) => {
    admitted.push(texts(input));
    return { result: null, delivered: true };
  };
  await f.controller.withHeldAgentMessages("wb-thread", createWorkbenchThreadRecoveryInput(), admit);
  const unfinished = createWorkbenchUnfinishedTurnInput();
  await f.controller.withHeldAgentMessages("wb-thread", unfinished, admit);
  f.owners.transcripts.heldSteers = async () => [];
  await f.controller.withHeldAgentMessages("wb-thread", createWorkbenchThreadRecoveryInput(), admit);
  assert.deepEqual(admitted, [["note only"], ["note only", WORKBENCH_UNFINISHED_TURN_MESSAGE], [WORKBENCH_THREAD_RECOVERY_MESSAGE]]);
});

test("held agent messages stay held when their input was not delivered or its admission failed", async () => {
  const f = fixture();
  f.owners.transcripts.heldSteers = async () => [agentSteer("held", "interrupted", 1)] as never;
  assert.equal(await f.controller.withHeldAgentMessages("wb-thread", [], async () => ({ result: "superseded", delivered: false })), "superseded");
  await assert.rejects(f.controller.withHeldAgentMessages("wb-thread", [], async () => { throw new Error("provider unavailable"); }), /provider unavailable/);
  assert.deepEqual(f.recorded, []);
});

test("a turn start's redelivery waits for the admission carrying its agent messages, so none is sent twice", async () => {
  const f = fixture();
  f.provider.threads.isTurnLive = async () => true;
  let steers = [agentSteer("only", "interrupted", 1)];
  f.owners.transcripts.heldSteers = async () => steers as never;
  f.owners.transcript.record = async observations => {
    f.recorded.push(...observations);
    steers = [];
    return undefined as never;
  };
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const carried = f.admission.run("wb-thread", () => f.controller.withHeldAgentMessages("wb-thread", [], async () => {
    started.resolve();
    await release.promise;
    return { result: "started", delivered: true };
  }));
  await started.promise;
  const redelivery = f.controller.resendUndeliveredAgentMessages("wb-thread", "new-turn");
  release.resolve();
  await Promise.all([carried, redelivery]);
  assert.deepEqual(f.messages, []);
  assert.equal(f.recorded.length, 1);
});

test("an agent message to a compacting thread joins its queue as agent-message input, delivered inside the compaction's admission", async () => {
  const f = fixture();
  const ticket = Object.freeze({ threadId: "wb-thread" }) as never;
  const within: Array<{ input: unknown; admission: unknown }> = [];
  f.owners.providers.submitWithinAdmission = (async (_key: string, input: { input: unknown }, admission: unknown) => {
    within.push({ input: input.input, admission });
    return { kind: "steered", turnId: "fresh-turn" };
  }) as never;
  f.autoCompact.queueBehindCompaction = async (threadId, message, deliver) => {
    assert.equal(threadId, "wb-thread");
    assert.equal(message.intent, "continue");
    await deliver(message, { admission: ticket });
    return true;
  };
  const sent = { message: "audit pass ready", senderName: "parent agent", senderThreadId: "parent" };
  assert.deepEqual(await f.inbox.agentTurn("wb-thread", { cwd: "C:/project", message: sent }, { holdFor: "user" }), { kind: "queued" });
  assert.equal(within.length, 1);
  assert.equal(within[0].admission, ticket);
  assert.equal(readWorkbenchAgentMessageInput(within[0].input as never)?.message, "audit pass ready");
});

test("overlapping turn starts resend each stranded agent message once", async () => {
  const f = fixture();
  f.provider.threads.isTurnLive = async () => true;
  let steers = [agentSteer("only", "interrupted", 1)];
  f.owners.transcripts.heldSteers = async () => steers as never;
  f.owners.transcript.record = async observations => {
    f.recorded.push(...observations);
    steers = [];
    return undefined as never;
  };
  await Promise.all([
    f.controller.resendUndeliveredAgentMessages("wb-thread", "new-turn"),
    f.controller.resendUndeliveredAgentMessages("wb-thread", "new-turn"),
  ]);
  assert.equal(f.messages.length, 1);
});

test("messages and background answers queue as usage-limit holds before the reset without reaching the provider", async () => {
  const f = fixture();
  type RecordedSteer = { kind: string; publicItemId?: string; entry: {
    entryKey: string; status: string; clientUserMessageId: string | null; dispatchSequence: number | null;
  } };
  const steers = () => (f.recorded as RecordedSteer[]).filter(observation => observation.kind === "steer");
  f.history.turnId = "wb-turn";
  f.owners.state.getCanonicalThreadEntry = async () => ({ entryKind: "thread", provider: "codex", lifecycle: { kind: "stopped", reason: "userMarkedStopped", settled: false } }) as never;
  f.owners.usageLimits.limitedProvider = async () => "codex";
  f.owners.transcripts.heldSteers = async () => steers()
    .filter(observation => observation.entry.entryKey.startsWith(HELD_STEER_ENTRY_PREFIXES.usageLimit))
    .map(({ entry, publicItemId }) => ({ ...entry, itemId: publicItemId })) as never;
  const input = [{ type: "text" as const, text: "queued", text_elements: [] }];
  await f.controller.handle("thread/message/submit", { threadId: "wb-thread", clientMessageId: "message", intent: "continue", input });
  await f.admitted.at(-1)!.route();
  await f.inbox.userTurn("wb-thread", { clientMessageId: "answer", intent: "continue", input }, { compaction: "confirmed" });
  await f.admitted.at(-1)!.route();
  assert.deepEqual(f.messages, []);
  const holds = steers().map(({ entry, publicItemId }) => ({
    entryKey: entry.entryKey, publicItemId, status: entry.status,
    client: entry.clientUserMessageId, sequence: entry.dispatchSequence,
  }));
  assert.deepEqual(holds, [
    { entryKey: `${HELD_STEER_ENTRY_PREFIXES.usageLimit}message`, publicItemId: "item:admission:message", status: "pending", client: "message", sequence: 0 },
    { entryKey: `${HELD_STEER_ENTRY_PREFIXES.usageLimit}answer`, publicItemId: "item:admission:answer", status: "pending", client: "answer", sequence: 1 },
  ]);

  await assert.rejects(f.controller.handle("thread/message/submit", {
    threadId: "wb-thread", clientMessageId: "resume", intent: "continue", input: createWorkbenchThreadRecoveryInput(),
  }), /usage limited/);
  assert.equal(f.admitted.length, 2, "a refused resume holds nothing");
});

test("only a stopped user-facing thread with no live turn awaits its user's resume; a live turn means it already resumed", async () => {
  const awaits = async (entryKind: "thread" | "subagent", lifecycle: "stopped" | "completed", live: boolean | null, forwarded = false) => {
    const f = fixture();
    f.owners.state.getCanonicalThreadEntry = async () => ({ entryKind, forwarded, lifecycle: { kind: lifecycle, settled: false } }) as never;
    f.provider.threads.latestTurn = async () => (live === null ? null : { id: "wb-turn" }) as never;
    f.provider.threads.isTurnLive = async () => live === true;
    return await f.controller.awaitsResume("wb-thread");
  };
  assert.equal(await awaits("thread", "stopped", false), true);
  assert.equal(await awaits("thread", "stopped", null), true);
  assert.equal(await awaits("thread", "stopped", true), false, "a message right behind a resume steers its turn");
  assert.equal(await awaits("thread", "completed", false), false);
  assert.equal(await awaits("subagent", "stopped", false), false, "a stopped subagent stays wakeable by its parent");
  assert.equal(await awaits("subagent", "stopped", false, true), true, "only the user stops a forwarded child, so only the user resumes it");
});

test("selecting another provider escapes its usage limit: messages go through instead of queuing", async () => {
  const f = fixture();
  f.history.turnId = "wb-turn";
  f.owners.state.getCanonicalThreadEntry = async () => ({
    entryKind: "thread", provider: "codex", profile: { settings: { harness: "claude" } },
    lifecycle: { kind: "needsAttention", reason: "providerFailed", settled: false },
  }) as never;
  f.owners.usageLimits.limitedProvider = async () => "codex";
  const input = [{ type: "text" as const, text: "switched", text_elements: [] }];
  await f.controller.handle("thread/message/submit", { threadId: "wb-thread", clientMessageId: "message", intent: "continue", input });
  await f.admitted.at(-1)!.route();
  assert.equal(f.messages.length, 1);
  assert.deepEqual(f.recorded, []);
  assert.equal(await f.controller.usageLimited("wb-thread"), false);
});

test("after the reset, the next user input opens with pending usage-limit holds and retires them only on success", async () => {
  const f = fixture();
  const held = (itemId: string, attempt: number) => ({
    ...heldSteer("pending"), itemId, entryKey: `${HELD_STEER_ENTRY_PREFIXES.usageLimit}${itemId}`, attemptedAt: attempt, dispatchSequence: 0,
  });
  const old = held("old", 1);
  const newer = { ...held("newer", 2), dispatchSequence: 1 };
  f.owners.transcripts.heldSteers = async () => [newer, old] as never;
  const input = [{ type: "text" as const, text: "next", text_elements: [] }];
  const carried = await f.controller.withHeldUsageLimitSteers("wb-thread", input, async received => texts(received));
  assert.deepEqual(carried, ["use the DX language features", "use the DX language features", "next"]);
  assert.deepEqual((f.recorded as Array<{ publicItemId: string; entry: { status: string } }>)
    .map(entry => [entry.publicItemId, entry.entry.status]), [["old", "dismissed"], ["newer", "dismissed"]]);

  const resumed = fixture();
  resumed.owners.transcripts.heldSteers = async () => [old] as never;
  assert.deepEqual(await resumed.controller.withHeldUsageLimitSteers("wb-thread", createWorkbenchThreadRecoveryInput(), async received => texts(received)),
    ["use the DX language features"], "a bare resume gives way to the queued messages");

  const failed = fixture();
  failed.owners.transcripts.heldSteers = async () => [old] as never;
  await assert.rejects(failed.controller.withHeldUsageLimitSteers("wb-thread", input, async () => { throw new Error("provider unavailable"); }), /provider unavailable/);
  assert.deepEqual(failed.recorded, []);

  const limited = fixture();
  limited.owners.transcripts.heldSteers = async () => [old] as never;
  limited.owners.state.getCanonicalThreadEntry = async () => ({ entryKind: "thread", provider: "codex" }) as never;
  limited.owners.usageLimits.limitedProvider = async () => "codex";
  assert.deepEqual(await limited.controller.withHeldUsageLimitSteers("wb-thread", input, async received => texts(received)), ["next"],
    "holds wait while the selected provider is still limited");
  assert.deepEqual(limited.recorded, []);
});

test("auto resume carries pending usage-limit holds in order and retires them, while retire accepts pending holds", async () => {
  const f = fixture();
  const pending = {
    ...heldSteer("pending"), itemId: "queued", entryKey: `${HELD_STEER_ENTRY_PREFIXES.usageLimit}queued`,
    attemptedAt: 20, dispatchSequence: 1, turnId: "other-turn",
  };
  const failed = { ...heldSteer("failed"), itemId: "failed", turnId: "wb-turn", attemptedAt: 10 };
  f.owners.transcripts.heldSteers = async () => [pending, failed] as never;
  const undelivered = await f.controller.undeliveredUserSteers("wb-thread", "wb-turn");
  assert.deepEqual(undelivered.map(entry => entry.itemId), ["failed", "queued"]);
  await f.controller.retireUserSteers("wb-thread", ["queued"]);
  assert.deepEqual((f.recorded as Array<{ publicItemId: string; entry: { status: string } }>)
    .map(entry => [entry.publicItemId, entry.entry.status]), [["queued", "dismissed"]]);
});

test("failed interruption preserves the pending questionnaire", async () => {
  const f = fixture();
  f.failInterrupt();
  await assert.rejects(f.controller.handle("thread/stop", {
    threadId: "wb-thread", intent: "stop", requestKey: "seen-question",
  }), /interruption failed/);
  assert.deepEqual(f.mutations, []);
});
