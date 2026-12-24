/*
 * No production exports. Tests protect provider handles across real graph replacement, account sign-in, shared message admission (reaction steers waking no waits), held agent messages opening admitted input, stopped threads holding agent messages, option pass-through, instruction selection and hidden turns.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import ReloadableNode, { defineReloadableNodeGraph } from "../../../shared/reload/ReloadableNode";
import ReloadableNodeHost from "../../../shared/reload/ReloadableNodeHost";
import WorkbenchProviderDispatcher from "./WorkbenchProviderDispatcher";
import WorkbenchProviderHandle from "./WorkbenchProviderHandle";
import type WorkbenchProvider from "./WorkbenchProvider";
import ProviderSignInSession from "./ProviderSignInSession";
import providerRegistrations from "workbench-shared/workbench/provider/provider-registrations";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchToolTranscriptReference } from "./provider-execution";
import WorkbenchThreadAutoCompactController from "../turn/WorkbenchThreadAutoCompactController";
import WorkbenchThreadAdmissionController from "../thread/WorkbenchThreadAdmissionController";
import WorkbenchThreadCompactionController from "../turn/WorkbenchThreadCompactionController";
import { THREAD_AUTO_COMPACT_DEFAULTS } from "workbench-shared/workbench/settings/thread-auto-compact";
import WorkbenchMessageWaitController from "../agent/WorkbenchMessageWaitController";
import type { WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import { createWorkbenchQuestionnaireResponseInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";
import { listWorkbenchAgentCommands } from "../lib/workbench/commands/workbench-agent-command-registry";
import { getWorkbenchAgentCommandToolName } from "../lib/workbench/commands/workbench-agent-command-definition";
import WorkbenchThreadInstructionSelectionController from "../thread/WorkbenchThreadInstructionSelectionController";
import type { WorkbenchInstructionSelection, WorkbenchMessageContext } from "workbench-shared/workbench/provider/provider-input";

/** Compaction stands in as the fake provider's `compactNow`, so tests see when it runs relative to admissions. */
const compaction = {
  compactInsideAdmission: async <T>(
    _threadId: string,
    provider: { threads: object },
    _ticket: unknown,
    options: { signal?: AbortSignal; then?: () => Promise<T> } = {},
  ) => {
    await (provider.threads as { compactNow(): Promise<void> }).compactNow();
    return await options.then?.();
  },
  enqueue: async () => false,
  adopt: async () => {},
  retireStranded: async () => {},
};

function trackIn(owner: WorkbenchMessageWaitController) {
  return async (threadId: string, message: WorkbenchAgentMessage) => {
    const admission = owner.admitting(threadId, message);
    return { settle: async (steered: boolean) => { owner.admitted(admission, steered); } };
  };
}

test("hold policies: `user` holds for a due compaction or awaited questionnaire, `questionnaire` compacts first and holds only for the questionnaire", async () => {
  const threadId = WorkbenchThreadIdSchema.parse("questionnaire-thread");
  const send = async ({ awaiting = false, due = false, hold }: { awaiting?: boolean; due?: boolean; hold?: "user" | "questionnaire" }) => {
    const effects: string[] = [];
    let inAdmission = false;
    const provider = { threads: {
      messageAgent: async () => { effects.push("provider"); return { kind: "started", turnId: "turn" }; },
    } } as unknown as WorkbenchProvider;
    const dispatcher = new WorkbenchProviderDispatcher(async (_definition, operation) => operation(provider), {
      // A due compaction takes the run options' hold when one is given, heads its queue with a queueable message nothing holds,
      // and otherwise compacts before admitting.
      messageAdmission: async (thread, _provider, admit, options) => {
        inAdmission = true;
        try {
          if (due && options?.hold) return await options.hold();
          if (due && options?.queueWhenDue && !await options.queueWhenDue.heldInstead?.()) {
            effects.push("queued");
            return options.queueWhenDue.queued;
          }
          if (due) effects.push("compact");
          return await admit(Object.freeze({ threadId: thread }));
        } finally { inAdmission = false; }
      },
      awaitsQuestionnaireAnswer: async () => { assert.equal(inAdmission, true); return awaiting; },
      holdAgentMessage: async () => { effects.push("hold"); },
      onMessageAdmitted: () => { effects.push("admitted"); },
    });
    const result = await dispatcher.get("claude").threads.messageAgent({
      threadId, cwd: "C:/repo", message: { senderThreadId: "sender", senderName: "clover", message: "hello" }, ...hold ? { hold } : {},
    });
    return { kind: result.kind, effects };
  };

  assert.deepEqual(await send({ awaiting: true, hold: "user" }), { kind: "held", effects: ["hold"] });
  assert.deepEqual(await send({ hold: "user" }), { kind: "started", effects: ["provider", "admitted"] });
  assert.deepEqual(await send({ due: true, hold: "user" }), { kind: "held", effects: ["hold"] });
  assert.deepEqual(await send({ due: true, hold: "questionnaire" }), { kind: "queued", effects: ["queued"] },
    "an MCP event heads a due thread's compaction queue, reaching it with the fresh session");
  assert.deepEqual(await send({ due: true }), { kind: "queued", effects: ["queued"] },
    "a sibling's message opens the fresh session together with everything queued behind it");
  assert.deepEqual(await send({ due: true, awaiting: true, hold: "questionnaire" }), { kind: "held", effects: ["compact", "hold"] },
    "a questionnaire awaiting its answer holds the message instead of queueing a turn over it");
  assert.deepEqual(await send({ awaiting: true, hold: "questionnaire" }), { kind: "held", effects: ["hold"] });
  assert.deepEqual(await send({ awaiting: true }), { kind: "started", effects: ["provider", "admitted"] },
    "a subagent's question ends only when its parent's message settles it");
});

test("an agent message holds during a usage-limit wait instead of reaching its provider or compaction queue", async () => {
  const effects: string[] = [];
  const provider = { threads: {
    messageAgent: async () => { effects.push("provider"); return { kind: "started", turnId: "turn" }; },
    compactNow: async () => { effects.push("compact"); },
  } } as unknown as WorkbenchProvider;
  const admission = new WorkbenchThreadAdmissionController();
  const compact = new WorkbenchThreadAutoCompactController(admission, compaction, {
    readSettings: async () => THREAD_AUTO_COMPACT_DEFAULTS,
    readEvidence: async () => ({ harness: "claude", nextHarness: null, activityAt: 0, contextTokens: 200_000 }),
    readRuntime: async () => ({ latestTurn: { id: "previous" }, status: "idle", turnLive: false }),
    publish: () => {},
    now: () => 30 * 60_000,
    log: () => {},
  });
  const dispatcher = new WorkbenchProviderDispatcher(async (_definition, operation) => operation(provider), {
    messageAdmission: compact.run.bind(compact),
    usageLimitedWaiting: async () => true,
    holdAgentMessage: async () => { effects.push("hold"); },
  });
  try {
    const result = await dispatcher.get("claude").threads.messageAgent({
      threadId: WorkbenchThreadIdSchema.parse("limited"), cwd: "C:/repo",
      message: { senderThreadId: "sender", senderName: "clover", message: "hello" },
    });
    assert.deepEqual(result, { kind: "held" });
    assert.deepEqual(effects, ["hold"]);
  } finally {
    await compact.dispose();
    await admission.dispose();
  }
});

test("a stopped sidebar thread holds agent messages instead of waking or compacting, whatever their hold policy", async () => {
  const send = async ({ stopped, hold }: { stopped: boolean; hold?: "user" | "questionnaire" }) => {
    const effects: string[] = [];
    const provider = { threads: {
      messageAgent: async () => { effects.push("provider"); return { kind: "started", turnId: "turn" }; },
      compactNow: async () => { effects.push("compact"); },
      read: async () => ({ status: "idle" }),
      latestTurn: async () => ({ id: "previous" }),
      isTurnLive: async () => false,
    } } as unknown as WorkbenchProvider;
    const admission = new WorkbenchThreadAdmissionController();
    const compact = new WorkbenchThreadAutoCompactController(admission, compaction, {
      readSettings: async () => THREAD_AUTO_COMPACT_DEFAULTS,
      // A stopped thread's cache has gone cold, so only the hold keeps it from compacting.
      readEvidence: async () => ({ harness: "claude", nextHarness: null, activityAt: 0, contextTokens: stopped ? 200_000 : 0 }),
      readRuntime: async () => ({ latestTurn: { id: "previous" }, status: "idle", turnLive: false }),
      publish: () => {},
      now: () => stopped ? 2 * 60 * 60_000 : 0,
      log: () => {},
    });
    const dispatcher = new WorkbenchProviderDispatcher(async (_definition, operation) => operation(provider), {
      messageAdmission: compact.run.bind(compact),
      awaitsResume: async () => stopped,
      holdAgentMessage: async () => { effects.push("hold"); },
    });
    try {
      const result = await dispatcher.get("claude").threads.messageAgent({
        threadId: WorkbenchThreadIdSchema.parse("stopped"), cwd: "C:/repo",
        message: { senderThreadId: "child", senderName: "clover", message: "done" }, ...hold ? { hold } : {},
      });
      return { kind: result.kind, effects };
    } finally {
      await compact.dispose();
      await admission.dispose();
    }
  };

  for (const hold of [undefined, "user", "questionnaire"] as const) {
    assert.deepEqual(await send({ stopped: true, hold }), { kind: "held", effects: ["hold"] }, `hold policy ${hold ?? "none"}`);
  }
  assert.deepEqual(await send({ stopped: false, hold: "user" }), { kind: "started", effects: ["provider"] });
});

test("accepted agent messages wake matching message waits and end others without registry cancellation, while user steers still cancel", async () => {
  const definition = listWorkbenchAgentCommands().find(command => getWorkbenchAgentCommandToolName(command) === "message_wait");
  assert.ok(definition);
  for (const harness of ["codex", "claude", "opencode"] as const) {
    const threadId = WorkbenchThreadIdSchema.parse(`message-caller-${harness}`);
    const registry = getProcessWorkbenchAgentMcpRequestRegistry();
    const registration = registry.register(`message-test-${harness}`, "wait", {
      owner: {}, toolName: getWorkbenchAgentCommandToolName(definition), steerInterruptible: definition.mcpSteerInterruptible === true,
    });
    registration.setWorkbenchThreadId(threadId);
    const owner = new WorkbenchMessageWaitController();
    let rejectMessage = false;
    const provider = { threads: {
      messageAgent: async () => {
        if (rejectMessage) throw new Error("rejected admission");
        return { kind: "steered", turnId: "turn" };
      },
      submit: async () => ({ kind: "steered", turnId: "turn" }),
    } } as unknown as WorkbenchProvider;
    const dispatcher = new WorkbenchProviderDispatcher(
      async (_definition, operation) => operation(provider),
      { trackAgentMessage: trackIn(owner) },
    );
    const handle = dispatcher.get(harness);
    const waiter = owner.wait({
      waitId: "filtered", callerThreadId: threadId, senderThreadIds: [WorkbenchThreadIdSchema.parse("selected")],
    }, registration.signal);
    const send = (senderThreadId: string, text: string) => handle.threads.messageAgent({
      threadId, cwd: "C:/repo", message: { senderThreadId, senderName: "luna", message: text },
    });
    try {
      rejectMessage = true;
      await assert.rejects(send("selected", "rejected reply"), /rejected admission/u);
      rejectMessage = false;
      await send("unselected", "unrelated reply");
      assert.deepEqual(await waiter, { kind: "interrupted", by: { senderName: "luna", senderThreadId: "unselected" } });
      assert.equal(registration.signal.aborted, false);
      // The interrupted wait returned, so the agent now receives the unrelated message.
      owner.delivered(threadId, { senderThreadId: "unselected", senderName: "luna", message: "unrelated reply" });
      const selected = owner.wait({
        waitId: "selected", callerThreadId: threadId, senderThreadIds: [WorkbenchThreadIdSchema.parse("selected")],
      }, registration.signal);
      await send("selected", "accepted reply");
      assert.deepEqual(await selected, {
        kind: "message", message: { senderThreadId: "selected", senderName: "luna", message: "accepted reply" },
      });
      assert.equal(registration.signal.aborted, false);
      const second = owner.wait({
        waitId: "user-steer", callerThreadId: threadId, senderThreadIds: [WorkbenchThreadIdSchema.parse("selected")],
      }, registration.signal);
      const interrupted = assert.rejects(second);
      await handle.threads.submit({ threadId, clientMessageId: "user", input: [], intent: "continue" });
      assert.equal(registration.signal.aborted, true);
      await interrupted;
      assert.equal(owner.hasWait("user-steer"), false);
    } finally {
      registration.unregister();
      owner.dispose();
    }
  }
});

test("only steered agent messages wait in undelivered mail; one that starts a turn is its prompt", async () => {
  const threadId = WorkbenchThreadIdSchema.parse("mail-recipient");
  let kind: "started" | "steered" = "started";
  const provider = { threads: { messageAgent: async () => ({ kind, turnId: "turn" }) } } as unknown as WorkbenchProvider;
  const owner = new WorkbenchMessageWaitController();
  const handle = new WorkbenchProviderDispatcher(
    async (_definition, operation) => operation(provider),
    { interruptSteerWaits: () => undefined, trackAgentMessage: trackIn(owner) },
  ).get("claude");
  const send = () => handle.threads.messageAgent({
    threadId, cwd: "C:/repo", message: { senderThreadId: "child", senderName: "iris", message: "done" },
  });
  try {
    await send();
    assert.deepEqual(owner.undeliveredSenders(threadId), []);
    kind = "steered";
    await send();
    assert.deepEqual(owner.undeliveredSenders(threadId), [{ senderThreadId: "child" }]);
  } finally {
    owner.dispose();
  }
});

test("a steered MCP event interrupts waits as its server's events, not as an agent message", async () => {
  const threadId = WorkbenchThreadIdSchema.parse("listener");
  const provider = { threads: { messageAgent: async () => ({ kind: "steered", turnId: "turn" }) } } as unknown as WorkbenchProvider;
  let server: string | undefined;
  const handle = new WorkbenchProviderDispatcher(
    async (_definition, operation) => operation(provider),
    { interruptSteerWaits: (_threadId, sender) => { server = sender?.senderServer; } },
  ).get("claude");
  await handle.threads.messageAgent({
    threadId, cwd: "C:/repo", message: { senderThreadId: "mcp:wb", senderServer: "wb", senderName: "wb", message: "timer fired" },
  });
  assert.equal(server, "wb");
});

test("a steer its model saw before admission returned never becomes undelivered mail", async () => {
  const threadId = WorkbenchThreadIdSchema.parse("fast-recipient");
  const message = { senderThreadId: "child", senderName: "iris", message: "done" };
  const owner = new WorkbenchMessageWaitController();
  const provider = { threads: { messageAgent: async () => {
    owner.delivered(threadId, message);
    return { kind: "steered", turnId: "turn" };
  } } } as unknown as WorkbenchProvider;
  const handle = new WorkbenchProviderDispatcher(
    async (_definition, operation) => operation(provider),
    { interruptSteerWaits: () => undefined, trackAgentMessage: trackIn(owner) },
  ).get("claude");
  try {
    await handle.threads.messageAgent({ threadId, cwd: "C:/repo", message });
    assert.deepEqual(owner.undeliveredSenders(threadId), []);
  } finally {
    owner.dispose();
  }
});

test("user and agent messages on every provider share compact-before-start admission and steer safely after overlap", async () => {
  for (const harness of ["codex", "claude", "opencode"] as const) {
    for (const firstRoute of ["user", "agent"] as const) {
      const compacting = Promise.withResolvers<void>();
      const completed = Promise.withResolvers<void>();
      const calls: string[] = [];
      const waits: string[] = [];
      let active = false;
      const provider = { threads: {
        read: async () => ({ status: active ? "active" : "idle" }),
        latestTurn: async () => ({ id: "previous", status: "completed" }),
        isTurnLive: async () => active,
        compactNow: async () => { calls.push("compact"); compacting.resolve(); await completed.promise; },
        submit: async () => {
          calls.push("user");
          const wasActive = active;
          active = true;
          return wasActive ? { kind: "steered", turnId: "new" } : { kind: "started", turn: { id: "new" } };
        },
        messageAgent: async () => {
          calls.push("agent");
          const wasActive = active;
          active = true;
          return { kind: wasActive ? "steered" : "started", turnId: "new" };
        },
      } } as unknown as WorkbenchProvider;
      const admission = new WorkbenchThreadAdmissionController();
      const queue = new WorkbenchThreadCompactionController(admission, {
        compactInTurn: async () => await (provider.threads as unknown as { compactNow(): Promise<void> }).compactNow(),
        record: async () => ({ changedThreadIds: [] }),
        now: () => 1,
      });
      const owner = new WorkbenchThreadAutoCompactController(admission, queue, {
        readSettings: async () => THREAD_AUTO_COMPACT_DEFAULTS,
        readEvidence: async () => ({ harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: 200_000 }),
        readRuntime: async () => ({ latestTurn: { id: "previous" }, status: active ? "active" : "idle", turnLive: active }),
        publish: () => {},
        now: () => 30 * 60_000,
        log: () => {},
      });
      const dispatcher = new WorkbenchProviderDispatcher(
        async (_registration, operation) => operation(provider),
        {
          interruptSteerWaits: threadId => { waits.push(threadId); },
          messageAdmission: owner.run.bind(owner),
        },
      );
      const send = (route: "user" | "agent") => route === "user"
        ? dispatcher.get(harness).threads.submit({ threadId: "thread", clientMessageId: "message", input: [], intent: "continue" })
        : dispatcher.get(harness).threads.messageAgent({ threadId: "thread", cwd: "C:/repo",
          message: { message: "next", senderName: "luna", senderThreadId: "sender" } });
      const first = send(firstRoute);
      if (firstRoute === "agent") {
        assert.equal((await first).kind, "queued", "the agent message heads the compaction's queue and its sender moves on");
        await compacting.promise;
      } else {
        await Promise.race([compacting.promise, first.then(() => assert.fail("inactive message started before compaction"))]);
      }
      const next = send(firstRoute === "user" ? "agent" : "user");
      assert.deepEqual(calls, ["compact"]);
      completed.resolve();
      await Promise.all([first, next]);
      // A queued agent message opens the fresh session as input; the user's message then steers that turn.
      assert.deepEqual(calls, firstRoute === "user" ? ["compact", "user", "agent"] : ["compact", "user", "user"]);
      assert.deepEqual(waits, ["thread"]);
      await owner.dispose();
      await admission.dispose();
    }
  }
});

test("admitted input opens with held agent messages, while Workbench's own redelivery steers pass straight through", async () => {
  const received: string[][] = [];
  const carried: string[] = [];
  const provider = { threads: {
    submit: async (input: { input: Array<{ text: string }> }) => {
      received.push(input.input.map(part => part.text));
      return { kind: "started", turn: { id: "turn" } };
    },
  } } as unknown as WorkbenchProvider;
  const text = (value: string) => ({ type: "text" as const, text: value, text_elements: [] });
  const dispatcher = new WorkbenchProviderDispatcher(async (_registration, operation) => operation(provider), {
    interruptSteerWaits: () => undefined,
    withHeldAgentMessages: async (threadId, input, admit) => {
      carried.push(threadId);
      return (await admit([text("held"), ...input])).result;
    },
  });
  const handle = dispatcher.get("claude");
  await handle.threads.submit({ threadId: "thread", clientMessageId: "user", input: [text("user")], intent: "continue" });
  await dispatcher.admitHiddenTurn("claude", { threadId: "thread", clientMessageId: "hidden", input: [text("resume")], isCurrent: async () => true });
  // Redelivery steers already carry the stranded messages themselves.
  await handle.threads.submit({ threadId: "thread", clientMessageId: "redelivery", input: [text("stranded")], intent: "steer", expectedTurnId: "turn" });
  assert.deepEqual(received, [["held", "user"], ["held", "resume"], ["stranded"]]);
  assert.deepEqual(carried, ["thread", "thread"]);
});

test("every handle option reaches the dispatcher's handles, so agent messages join a running compaction's queue", async () => {
  const provider = { threads: { messageAgent: async () => assert.fail("a compacting thread queues the message") } } as unknown as WorkbenchProvider;
  const handle = new WorkbenchProviderDispatcher(async (_registration, operation) => operation(provider), {
    interruptSteerWaits: () => undefined,
    queueAgentMessage: async () => true,
  }).get("codex");
  assert.deepEqual(await handle.threads.messageAgent({
    threadId: "thread", cwd: "C:/repo", message: { message: "done", senderName: "luna", senderThreadId: "child" },
  }), { kind: "queued" });
});

test("user bypass skips Workbench compaction and is stripped before provider submission", async () => {
  const received: object[] = [];
  const provider = { threads: {
    read: async () => ({ status: "idle" }),
    latestTurn: async () => ({ id: "previous", status: "completed" }),
    isTurnLive: async () => false,
    compactNow: async () => assert.fail("Bypassed admission must not compact."),
    submit: async (input: object) => {
      received.push(input);
      return { kind: "steered", turnId: "turn" };
    },
  } } as unknown as WorkbenchProvider;
  const admission = new WorkbenchThreadAdmissionController();
  const owner = new WorkbenchThreadAutoCompactController(admission, compaction, {
    readSettings: async () => THREAD_AUTO_COMPACT_DEFAULTS,
    readEvidence: async () => ({ harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: 200_000 }),
    readRuntime: async () => ({ latestTurn: { id: "previous" }, status: "idle", turnLive: false }),
    publish: () => {},
    now: () => 30 * 60_000,
    log: () => {},
  });
  const dispatcher = new WorkbenchProviderDispatcher(
    async (_registration, operation) => operation(provider),
    { messageAdmission: owner.run.bind(owner) },
  );
  await dispatcher.get("codex").threads.submit({
    threadId: "thread",
    clientMessageId: "message",
    input: [],
    intent: "continue",
    skipAutoCompact: true,
  });
  assert.deepEqual(received, [{
    threadId: "thread",
    clientMessageId: "message",
    input: [],
    intent: "continue",
  }]);
  await owner.dispose();
  await admission.dispose();
});

test("a compaction queue's delivery admits inside the admission its compaction holds, never with a stale ticket", async () => {
  const received: object[] = [];
  const provider = { threads: {
    read: async () => ({ status: "idle" }),
    latestTurn: async () => ({ id: "previous", status: "completed" }),
    isTurnLive: async () => false,
    compactNow: async () => assert.fail("Queued delivery must not compact again."),
    submit: async (input: object) => { received.push(input); return { kind: "started", turn: { id: "turn" } }; },
  } } as unknown as WorkbenchProvider;
  const admission = new WorkbenchThreadAdmissionController();
  const owner = new WorkbenchThreadAutoCompactController(admission, compaction, {
    readSettings: async () => THREAD_AUTO_COMPACT_DEFAULTS,
    readEvidence: async () => ({ harness: "opencode", nextHarness: null, activityAt: 0, contextTokens: 200_000 }),
    readRuntime: async () => ({ latestTurn: { id: "previous" }, status: "idle", turnLive: false }),
    publish: () => {},
    now: () => 30 * 60_000,
    log: () => {},
  });
  const dispatcher = new WorkbenchProviderDispatcher(
    async (_registration, operation) => operation(provider),
    { interruptSteerWaits: () => undefined, messageAdmission: owner.run.bind(owner) },
  );
  const merged = { threadId: "thread", clientMessageId: "queue", input: [], intent: "continue" as const };
  let stale: Parameters<typeof dispatcher.submitWithinAdmission>[2] | null = null;
  const result = await admission.run("thread", async ticket => {
    stale = ticket;
    return await dispatcher.submitWithinAdmission("claude", merged, ticket);
  });
  assert.equal(result.kind, "started");
  assert.deepEqual(received, [merged]);
  await assert.rejects(dispatcher.submitWithinAdmission("claude", merged, stale!), /no longer holds/u);
  assert.equal(received.length, 1);
  await owner.dispose();
  await admission.dispose();
});

test("the shared provider admission gate wakes waits only for accepted steers", async () => {
  const interrupted: string[] = [];
  let agentAdmission: "started" | "steered" | "failed" = "steered";
  let userAdmission: "started" | "steered" | "failed" = "steered";
  const provider = {
    threads: {
      submit: async () => {
        if (userAdmission === "failed") throw new Error("user admission failed");
        return userAdmission === "steered"
          ? { kind: "steered" as const, turnId: "turn" }
          : { kind: "started" as const, turn: { id: "new-turn" } as never };
      },
      messageAgent: async () => {
        if (agentAdmission === "failed") throw new Error("admission failed");
        return { kind: agentAdmission, turnId: "turn" };
      },
    },
  } as unknown as WorkbenchProvider;
  const handle = new WorkbenchProviderHandle(
    "codex",
    async (_registration, operation) => operation(provider),
    { interruptSteerWaits: threadId => { interrupted.push(threadId); } },
  );
  const userMessage = {
    threadId: "parent", clientMessageId: "user-1", input: [], intent: "continue" as const,
  };
  await handle.threads.submit(userMessage);
  assert.deepEqual(interrupted, ["parent"]);
  await handle.threads.submit({
    ...userMessage, intent: "steer", expectedTurnId: "turn", input: createWorkbenchQuestionnaireResponseInput({ answers: { reaction: { answers: ["defer"] } } }, {
      questionnaire: 1, questions: [{ id: "reaction", question: "Later?", reaction: true }], context: null, askedAfterItemId: null,
    }),
  });
  assert.deepEqual(interrupted, ["parent"], "a steered reaction-only answer leaves waits alone");

  userAdmission = "started";
  await handle.threads.submit(userMessage);
  userAdmission = "failed";
  await assert.rejects(handle.threads.submit(userMessage), /user admission failed/u);
  assert.deepEqual(interrupted, ["parent"]);

  const message = { threadId: "parent", cwd: "C:/repo", message: {
    message: "review ready", senderName: "luna", senderThreadId: "child",
  } };
  await handle.threads.messageAgent(message);
  assert.deepEqual(interrupted, ["parent", "parent"]);

  agentAdmission = "started";
  await handle.threads.messageAgent(message);
  assert.deepEqual(interrupted, ["parent", "parent"]);

  agentAdmission = "failed";
  await assert.rejects(handle.threads.messageAgent(message), /admission failed/u);
  assert.deepEqual(interrupted, ["parent", "parent"]);
});

test("an approval or answer's typed extra input wakes waits once its steer is accepted", async () => {
  const interrupted: string[] = [];
  let supplementFails = false;
  const provider = {
    interactions: {
      supplement: async () => {
        if (supplementFails) throw new Error("steer rejected");
      },
    },
  } as unknown as WorkbenchProvider;
  const handle = new WorkbenchProviderHandle(
    "claude",
    async (_registration, operation) => operation(provider),
    { interruptSteerWaits: threadId => { interrupted.push(threadId); } },
  );
  const supplement = { threadId: "thread", turnId: "turn", clientMessageId: "answer:attachments", input:[{ type: "text" as const, text: "also check the logs", text_elements: [] }] };
  await handle.interactions.supplement(supplement);
  assert.deepEqual(interrupted, ["thread"]);

  supplementFails = true;
  await assert.rejects(handle.interactions.supplement(supplement), /steer rejected/u);
  assert.deepEqual(interrupted, ["thread"]);
});

test("a merged thread's native session moves before its next turn, once, and never when nothing moved", async () => {
  const events: string[] = [];
  const pending = new Map([["merged", "C:/git/new"]]);
  const provider = {
    threads: {
      // Providers may spell the moved folder their own way; that spelling is what later reports repeat.
      relocate: async (threadId: string, location: string) => {
        events.push(`relocate ${threadId} ${location}`);
        return location.replaceAll("/", "\\");
      },
      submit: async (input: { threadId: string }) => {
        events.push(`submit ${input.threadId}`);
        return { kind: "started" as const, turn: { id: "turn" } as never };
      },
    },
  } as unknown as WorkbenchProvider;
  const handle = new WorkbenchProviderHandle("codex", async (_registration, operation) => operation(provider), {
    interruptSteerWaits: () => {},
    nativeLocations: {
      pending: threadId => pending.get(threadId) ?? null,
      settle: async (threadId, location) => { events.push(`settle ${threadId} ${location}`); pending.delete(threadId); },
    },
  });
  const message = (threadId: string) => ({ threadId, clientMessageId: threadId, input: [], intent: "newTurn" as const });
  await handle.threads.submit(message("merged"));
  await handle.threads.submit(message("merged"));
  await handle.threads.submit(message("other"));
  assert.deepEqual(events, [
    "relocate merged C:/git/new", "settle merged C:\\git\\new", "submit merged", "submit merged", "submit other",
  ]);
});

test("the shared provider handle publishes each provider-chosen message admission once", async () => {
  const admissions: Array<{ firstMessagePreview?: string; harness: string; kind: string; threadId: string; turnId: string }> = [];
  let userAdmission: "failed" | "started" | "steered" = "started";
  let agentAdmission: "started" | "steered" = "steered";
  const provider = {
    threads: {
      submit: async () => {
        if (userAdmission === "failed") throw new Error("provider rejected message");
        return userAdmission === "started"
          ? { kind: "started" as const, turn: { id: "user-started" } as never }
          : { kind: "steered" as const, turnId: "user-steered" };
      },
      messageAgent: async () => ({
        kind: agentAdmission,
        turnId: agentAdmission === "started" ? "agent-started" : "agent-steered",
      }),
    },
  } as unknown as WorkbenchProvider;
  const handle = new WorkbenchProviderHandle(
    "codex",
    async (_registration, operation) => operation(provider),
    {
      interruptSteerWaits: () => undefined,
      onMessageAdmitted: admission => { admissions.push(admission); },
    },
  );

  await handle.threads.submit({
    threadId: "thread", clientMessageId: "user-start",
    input: [{ type: "text", text: "First user message", text_elements: [] }],
    intent: "newTurn",
  });
  userAdmission = "steered";
  await handle.threads.submit({
    threadId: "thread", clientMessageId: "user-steer", input: [], intent: "continue",
  });
  await handle.threads.messageAgent({
    threadId: "thread", cwd: "C:/repo",
    message: { message: "continue", senderName: "luna", senderThreadId: "sender" },
  });
  agentAdmission = "started";
  await handle.threads.messageAgent({
    threadId: "thread", cwd: "C:/repo",
    message: { message: "restart", senderName: "luna", senderThreadId: "sender" },
  });

  assert.deepEqual(admissions, [
    {
      firstMessagePreview: "First user message",
      harness: "codex", kind: "started", threadId: "thread", turnId: "user-started",
    },
    { harness: "codex", kind: "steered", threadId: "thread", turnId: "user-steered" },
    { harness: "codex", kind: "steered", threadId: "thread", turnId: "agent-steered" },
    { harness: "codex", kind: "started", threadId: "thread", turnId: "agent-started" },
  ]);
  userAdmission = "failed";
  await assert.rejects(handle.threads.submit({
    threadId: "thread", clientMessageId: "rejected", input: [], intent: "continue",
  }), /provider rejected message/u);
  assert.equal(admissions.length, 4);
});

test("an accepted user message returns a warning when lifecycle publication fails", async context => {
  const warned = context.mock.method(console, "warn", () => undefined);
  const provider = { threads: {
    submit: async () => ({ kind: "steered" as const, turnId: "turn", warning: "Provider warning." }),
  } } as unknown as WorkbenchProvider;
  const handle = new WorkbenchProviderHandle(
    "codex",
    async (_registration, operation) => operation(provider),
    {
      interruptSteerWaits: () => undefined,
      onMessageAdmitted: () => { throw new Error("state unavailable"); },
    },
  );

  const result = await handle.threads.submit({
    threadId: "thread", clientMessageId: "accepted", input: [], intent: "continue",
  });

  assert.equal(result.kind, "steered");
  assert.match(result.warning ?? "", /Provider warning/u);
  assert.match(result.warning ?? "", /could not update its thread state/u);
  assert.equal(warned.mock.callCount(), 1);
});

function selectionStore() {
  const stored = new Map<string, WorkbenchInstructionSelection>();
  return {
    stored,
    selection: new WorkbenchThreadInstructionSelectionController({
      store: async command => {
        if (command.kind === "record") stored.set(command.threadId, command.selection);
        return stored.get(command.threadId) ?? null;
      },
      readThreadKind: async () => "thread",
      readSkills: async () => [],
      recordSkillActivations: async () => {},
      now: () => 1,
      log: entry => assert.fail(entry.subject),
    }),
  };
}

test("messages without a selection launch with the thread's accepted selection, keeping their own skills", async () => {
  const received: Array<WorkbenchMessageContext | undefined> = [];
  let reject = false;
  const provider = { threads: {
    submit: async (input: { context?: WorkbenchMessageContext }) => {
      received.push(input.context);
      if (reject) throw new Error("rejected");
      return { kind: "steered", turnId: "turn" };
    },
    messageAgent: async (input: { context?: WorkbenchMessageContext }) => {
      received.push(input.context);
      return { kind: "steered", turnId: "turn" };
    },
  } } as unknown as WorkbenchProvider;
  const { stored, selection } = selectionStore();
  const handle = new WorkbenchProviderDispatcher(
    async (_registration, operation) => operation(provider),
    { interruptSteerWaits: () => undefined, instructionSelection: selection },
  ).get("opencode");
  const submit = (context?: WorkbenchMessageContext) => handle.threads.submit({
    threadId: "thread", clientMessageId: "message", input: [], intent: "continue", ...(context ? { context } : {}),
  });

  await submit({ workflowIds: ["review"], workbenchOrigin: "http://wb", activatedSkillPaths: ["skills/a"] });
  await handle.threads.messageAgent({ threadId: "thread", cwd: "C:/repo",
    message: { message: "next", senderName: "luna", senderThreadId: "sender" } });
  await submit({ activatedSkillPaths: ["skills/b"] });
  reject = true;
  await assert.rejects(submit({ workflowIds: [] }), /rejected/u);

  assert.deepEqual(received, [
    { workflowIds: ["review"], workbenchOrigin: "http://wb", activatedSkillPaths: ["skills/a"] },
    { workflowIds: ["review"], workbenchOrigin: "http://wb" },
    { workflowIds: ["review"], workbenchOrigin: "http://wb", activatedSkillPaths: ["skills/b"] },
    { workflowIds: [] },
  ]);
  assert.deepEqual(stored.get("thread"), { workflowIds: ["review"], workbenchOrigin: "http://wb" });
});

test("a hidden turn checks currency after earlier admissions in its lane and starts only when still current", async () => {
  const userEntered = Promise.withResolvers<void>();
  const releaseUser = Promise.withResolvers<void>();
  const order: string[] = [];
  const submitted: Array<{ intent: string; context?: WorkbenchMessageContext }> = [];
  const admissions: Array<{ kind: string; firstMessagePreview?: string }> = [];
  const skipsCompaction: Array<boolean | undefined> = [];
  const provider = { threads: {
    submit: async (input: { intent: string; clientMessageId: string; context?: WorkbenchMessageContext }) => {
      if (input.clientMessageId === "user") { userEntered.resolve(); await releaseUser.promise; }
      order.push(`submit:${input.clientMessageId}`);
      submitted.push({ intent: input.intent, ...(input.context ? { context: input.context } : {}) });
      return { kind: "started", turn: { id: input.clientMessageId } };
    },
  } } as unknown as WorkbenchProvider;
  const admission = new WorkbenchThreadAdmissionController();
  const { stored, selection } = selectionStore();
  stored.set("thread", { workflowIds: ["review"] });
  const dispatcher = new WorkbenchProviderDispatcher(async (_registration, operation) => operation(provider), {
    interruptSteerWaits: () => undefined,
    instructionSelection: selection,
    messageAdmission: (threadId, _provider, admit, options) => {
      skipsCompaction.push(options?.skipAutoCompact);
      if (threadId === "held-thread" && options?.hold) return options.hold();
      return admission.run(threadId, admit);
    },
    onMessageAdmitted: received => { admissions.push(received); },
  });
  const user = dispatcher.get("claude").threads.submit({ threadId: "thread", clientMessageId: "user", input: [], intent: "newTurn" });
  await userEntered.promise;
  let current = false;
  const hidden = dispatcher.admitHiddenTurn("claude", {
    threadId: "thread", clientMessageId: "hidden", input: [],
    isCurrent: async () => { order.push("check"); return current; },
  });
  releaseUser.resolve();
  await user;
  assert.equal(await hidden, "superseded");
  assert.deepEqual(order, ["submit:user", "check"]);

  current = true;
  assert.equal(await dispatcher.admitHiddenTurn("claude", {
    threadId: "thread", clientMessageId: "hidden", input: [], isCurrent: async () => current,
  }), "started");
  assert.deepEqual(submitted.at(-1), { intent: "newTurn", context: { workflowIds: ["review"] } });
  assert.deepEqual(admissions.map(received => received.kind), ["started", "started"]);
  assert.equal(admissions[1]!.firstMessagePreview, undefined);
  assert.equal(skipsCompaction.at(-1), true, "a hidden turn never compacts unless it asks to");
  await dispatcher.admitHiddenTurn("claude", {
    threadId: "thread", clientMessageId: "hidden-compacting", input: [], whenCompactionDue: () => "compact", isCurrent: async () => current,
  });
  assert.notEqual(skipsCompaction.at(-1), true);
  const admittedBefore = admissions.length;
  assert.equal(await dispatcher.admitHiddenTurn("claude", {
    threadId: "held-thread", clientMessageId: "hidden-held", input: [], whenCompactionDue: () => "hold", isCurrent: async () => assert.fail("a held turn is never checked"),
  }), "held");
  assert.equal(admissions.length, admittedBefore, "a held turn publishes no admission");
  await admission.dispose();
});

test("tool capture finishes through the replacement owner with the original pinned identity", async () => {
  const f = fixture();
  const unused = async (): Promise<never> => { throw new Error("unexpected tool execution"); };
  const reference = { threadId: "thread", turnId: "old-turn", itemId: "item", sourceId: "child",
    parentId: "parent", tool: "task_get", arguments: {}, startedAt: 1 } as WorkbenchToolTranscriptReference;
  const tools: NonNullable<WorkbenchProvider["tools"]> = {
    patchClaims: unused, describe: unused, caller: unused,
    transcript: { start: async () => reference, finish: async () => assert.fail("old owner retained"), spilled: unused },
  };
  f.setTools(tools);
  await f.host.start();
  await f.host.reload(["server:codex/def"]);
  try {
    const capture = f.providers.get("codex").tools?.transcript;
    assert.ok(capture);
    const pinned = await capture.start({ tool: "task_get", arguments: {}, metadata: {} }, new AbortController().signal);
    assert.equal(pinned, reference);
    let finished = false;
    f.setTools({ ...tools, transcript: {
      start: unused,
      finish: async (received, result) => {
        assert.equal(received, reference);
        assert.deepEqual(result.content, [{ type: "text", text: "late output" }]);
        finished = true;
      },
      spilled: unused,
    } });
    await f.host.reload(["server:codex/def"]);
    await capture.finish(pinned!, { content: [{ type: "text", text: "late output" }] });
    assert.equal(finished, true);
  } finally { await f.host.dispose(); }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

function fixture() {
  const unused = async (): Promise<never> => { throw new Error("This fixture exercises only model context."); };
  type Objects = {
    codexProvider: WorkbenchProvider;
    openCodeProvider: WorkbenchProvider;
    claudeProvider: WorkbenchProvider;
    providers: WorkbenchProviderDispatcher;
  };
  let generation = 0;
  let failStart = false;
  let read: WorkbenchProvider["configuration"]["modelContext"]["read"] | undefined;
  let singleFile: WorkbenchProvider["singleFile"];
  let tools: WorkbenchProvider["tools"];
  let context: WorkbenchProvider["context"];
  let account: WorkbenchProvider["account"];
  const disposed: number[] = [];
  const started = deferred();
  const releaseStart = deferred();
  let holdStart = false;
  const graph = () => defineReloadableNodeGraph([
    ReloadableNode.define<object, Objects, never>()({
      access: "agent", children: [], description: "Provider fixture", lifecycle: "atomic",
      provides: ["codexProvider", "openCodeProvider"], requires: [], safeAll: true,
      scope: "server:codex/def",
      create: () => {
        const current = ++generation;
        const currentRead = read;
        return {
          registrations: {
            codexProvider: {
              account,
              context,
              singleFile,
              tools,
              threads: { reconcile: unused, readLatest: unused, messageAgent: unused, history: { materialize: unused }, admitTurn: unused, latestTurn: unused, create: unused, list: unused, read: unused, submit: unused, rename: unused, replaceSession: unused, relocate: unused, interrupt: unused, isTurnLive: unused, materialize: unused },
              configuration: { models: { read: unused }, guidance: { contains: unused }, modelContext: {
                read: currentRead ?? (async () => [{ model: String(current), defaultTokens: 1000, maximumTokens: 2000 }]),
              } },
            },
            openCodeProvider: {
              threads: { reconcile: unused, readLatest: unused, messageAgent: unused, history: { materialize: unused }, admitTurn: unused, latestTurn: unused, create: unused, list: unused, read: unused, submit: unused, rename: unused, replaceSession: unused, relocate: unused, interrupt: unused, isTurnLive: unused, materialize: unused },
              configuration: { models: { read: unused }, guidance: { contains: unused }, modelContext: {
                read: async () => [{ model: "opencode", defaultTokens: 1000, maximumTokens: 2000 }],
              } },
            },
          },
          start: async () => {
            if (failStart) throw new Error("candidate failed");
          },
          activate: async () => {
            if (holdStart) { started.resolve(); await releaseStart.promise; }
          },
          dispose: () => { disposed.push(current); },
        };
      },
    }),
    ReloadableNode.define<object, Objects, never>()({
      access: "agent", children: [], description: "Provider consumer", lifecycle: "atomic",
      provides: ["providers"], requires: [], safeAll: true,
      scope: "server:consumer",
      create: (_context, { run }) => ({
        registrations: {
          providers: new WorkbenchProviderDispatcher(run, { interruptSteerWaits: () => undefined }),
        },
        start() {}, dispose() {},
      }),
    }),
  ]);
  const host = new ReloadableNodeHost({}, { load: graph, reload: graph }, { topologyScope: "server:codex/def" });
  const providers = host.get("providers");
  return {
    host, providers, disposed, started, releaseStart,
    fail: () => { failStart = true; },
    hold: () => { holdStart = true; },
    setRead: (value: typeof read) => { read = value; },
    setSingleFile: (value: typeof singleFile) => { singleFile = value; },
    setTools: (value: typeof tools) => { tools = value; },
    setContext: (value: typeof context) => { context = value; },
    setAccount: (value: typeof account) => { account = value; },
  };
}

test("provider handles connect native account operations for every installed provider", async () => {
  for (const provider of ["codex", "claude", "opencode"] as const) {
    const connected: string[] = [];
    const codes: string[] = [];
    const signedOut: string[] = [];
    let cancelled = 0;
    const session = new ProviderSignInSession({
      provider,
      schedule: () => () => {},
      adapter: {
        read: async () => [{
          id: "account", label: "Account", primary: true, signedIn: connected.length > 0, accountLabel: null,
          methods: [{ id: "browser", label: "Browser", kind: "browser" }, { id: "key", label: "Key", kind: "key" }],
        }],
        begin: async () => ({
          url: "https://example.test", userCode: null, acceptsCode: true, expiresAt: null,
          settled: new Promise<void>(() => {}),
          submitCode: async code => { codes.push(code); },
          cancel: async () => { cancelled++; },
        }),
        connectKey: async (_integration, _method, key) => { connected.push(key); },
        signOut: async integration => { signedOut.push(integration); },
      },
    });
    const f = fixture();
    f.setAccount({ limits: { read: async () => { throw new Error("unexpected limits read"); } }, signIn: session });
    await f.host.start();
    try {
      await f.host.reload(["server:codex/def"]);
      const dispatcher = new WorkbenchProviderDispatcher(async (registration, operation) => {
        assert.equal(registration, providerRegistrations[provider]);
        return operation(f.host.get("codexProvider"));
      });
      const signIn = dispatcher.get(provider).account?.signIn;
      assert.ok(signIn);
      assert.equal((await signIn.read()).provider, provider);
      const pending = await signIn.start({ integrationId: "account", methodId: "browser" });
      assert.equal(pending.attempt?.state, "pending");
      const id = pending.attempt!.id;
      await signIn.submitCode(id, " code ");
      assert.deepEqual(codes, ["code"]);
      const waiting = signIn.wait(id);
      assert.equal((await signIn.cancel(id)).attempt?.state, "cancelled");
      assert.equal((await waiting).attempt?.state, "cancelled");
      assert.equal(cancelled, 1);
      assert.equal((await signIn.start({ integrationId: "account", methodId: "key", key: "secret" })).integrations[0]!.signedIn, true);
      assert.deepEqual(connected, ["secret"]);
      await signIn.signOut("account");
      assert.deepEqual(signedOut, ["account"]);
    } finally { await session.dispose(); await f.host.dispose(); }
  }
});

test("saved account handles resolve replacement sessions and preserve failures and unsupported errors", async () => {
  const f = fixture();
  const failure = new Error("native account unavailable");
  const session = (provider: string, fail = false) => new ProviderSignInSession({
    provider,
    adapter: {
      read: async () => { if (fail) throw failure; return []; },
      begin: async () => { throw failure; },
      connectKey: async () => { throw failure; },
      signOut: async () => { throw failure; },
    },
  });
  const original = session("original");
  const replacement = session("replacement");
  const broken = session("broken", true);
  const account = (signIn: ProviderSignInSession) => ({
    limits: { read: async () => { throw new Error("unexpected limits read"); } }, signIn,
  });
  f.setAccount(account(original));
  await f.host.start();
  try {
    await f.host.reload(["server:codex/def"]);
    const signIn = f.providers.get("codex").account?.signIn;
    assert.ok(signIn);
    assert.equal((await signIn.read()).provider, "original");
    f.setAccount(account(replacement));
    await f.host.reload(["server:codex/def"]);
    assert.equal((await signIn.read()).provider, "replacement");
    f.setAccount(account(broken));
    await f.host.reload(["server:codex/def"]);
    await assert.rejects(signIn.read(), error => error === failure);
    await assert.rejects(signIn.signOut("account"), error => error === failure);
    f.setAccount(undefined);
    await f.host.reload(["server:codex/def"]);
    await assert.rejects(signIn.read(), /sign-in/);
    await assert.rejects(signIn.start({ integrationId: "account", methodId: "browser" }), /sign-in/);
    await assert.rejects(signIn.submitCode("attempt", "code"), /sign-in/);
    await assert.rejects(signIn.wait("attempt"), /sign-in/);
    await assert.rejects(signIn.cancel("attempt"), /sign-in/);
    await assert.rejects(signIn.signOut("account"), /sign-in/);
  } finally {
    await Promise.all([original.dispose(), replacement.dispose(), broken.dispose(), f.host.dispose()]);
  }
});

test("passive context follows replacement capabilities without falling back to turn submission", async () => {
  const f = fixture();
  await f.host.start();
  try {
    const capability = f.providers.get("codex").context;
    assert.ok(capability, "handles always expose a context port");
    const input = { threadId: WorkbenchThreadIdSchema.parse("thread"), text: "event" };
    assert.equal(await capability.inject(input), "unsupported");
    let calls = 0;
    f.setContext({ inject: async received => {
      assert.deepEqual(received, input);
      calls++;
      return "admitted";
    } });
    await f.host.reload(["server:codex/def"]);
    assert.equal(await capability.inject(input), "admitted");
    f.setContext(undefined);
    await f.host.reload(["server:codex/def"]);
    assert.equal(await capability.inject(input), "unsupported");
    assert.equal(calls, 1);
  } finally { await f.host.dispose(); }
});

test("optional single-file calls reject unsupported owners and follow replacement capabilities", async () => {
  const f = fixture();
  await f.host.start();
  try {
    const capability = f.providers.get("codex").singleFile;
    assert.ok(capability, "handles always expose a single-file port");
    await assert.rejects(capability.prepare(), /does not support single-file/);
    let prepared = 0;
    f.setSingleFile({
      async prepare() { prepared++; }, async start() { return { directory: "/scratch" }; }, async input() {}, async finish() {}, async cancel() {},
    });
    await f.host.reload(["server:codex/def"]);
    await capability.prepare();
    assert.equal(prepared, 1);
    f.setSingleFile(undefined);
    await f.host.reload(["server:codex/def"]);
    await assert.rejects(capability.prepare(), /does not support single-file/);
  } finally { await f.host.dispose(); }
});

test("admitted preparation retains its provider lease and later calls use replacement capability", async () => {
  const f = fixture();
  const entered = deferred();
  const finish = deferred();
  const unused = async (): Promise<never> => { throw new Error("unexpected tool"); };
  const tools: NonNullable<WorkbenchProvider["tools"]> = {
    patchClaims: unused, describe: unused, caller: unused,
    prepareExecution: async request => {
      entered.resolve();
      await finish.promise;
      return {
        kind: "sandboxed", label: "original", expensive: false,
        request: {
          command: request.command, cwd: request.cwd, permissions: { type: "disabled" },
          windowsSandboxLevel: "disabled", workspaceRoots: [request.cwd],
        },
      };
    },
  };
  f.setTools(tools);
  await f.host.start();
  await f.host.reload(["server:codex/def"]);
  const request = {
    caller: { threadId: WorkbenchThreadIdSchema.parse("thread"), harness: "codex", cwd: "/project" },
    command: ["echo"], cwd: "/project", permissions: { mode: "restricted" as const, writableRoots: ["/project"], network: false },
  };
  try {
    const execute = f.providers.get("codex").tools?.prepareExecution;
    assert.ok(execute);
    const active = execute(request, new AbortController().signal);
    await entered.promise;
    f.setTools({ ...tools, prepareExecution: undefined });
    f.hold();
    const reload = f.host.reload(["server:codex/def"]);
    await f.started.promise;
    assert.equal(f.disposed.includes(2), false);
    f.releaseStart.resolve();
    finish.resolve();
    assert.equal((await active).label, "original");
    await reload;
    assert.equal(f.disposed.includes(2), true);
    await assert.rejects(execute(request, new AbortController().signal), /does not support admitted execution/);
  } finally {
    finish.resolve();
    f.releaseStart.resolve();
    await f.host.dispose();
  }
});

test("saved provider handles resolve replacements and survive failed candidates", async () => {
  const f = fixture();
  await f.host.start();
  try {
    const provider = f.providers.get("codex");
    assert.equal((await provider.configuration.modelContext.read())[0].model, "1");
    await f.host.reload(["server:codex/def"]);
    assert.equal((await provider.configuration.modelContext.read())[0].model, "2");
    f.fail();
    await assert.rejects(f.host.reload(["server:codex/def"]), /candidate failed/);
    assert.equal((await provider.configuration.modelContext.read())[0].model, "2");
  } finally { await f.host.dispose(); }
});

test("calls made during replacement wait for the new definition", async () => {
  const f = fixture();
  await f.host.start();
  try {
    const provider = f.providers.get("codex");
    f.hold();
    const reload = f.host.reload(["server:codex/def"]);
    await f.started.promise;
    const reading = provider.configuration.modelContext.read();
    f.releaseStart.resolve();
    await reload;
    assert.equal((await reading)[0].model, "2");
  } finally { f.releaseStart.resolve(); await f.host.dispose(); }
});

test("an operation failure remains visible and releases its graph lease", async () => {
  const f = fixture();
  f.setRead(async () => { throw new Error("catalog failed"); });
  await f.host.start();
  try {
    await f.host.reload(["server:codex/def"]);
    await assert.rejects(f.providers.get("codex").configuration.modelContext.read(), /catalog failed/);
    f.setRead(undefined);
    await f.host.reload(["server:codex/def"]);
    assert.equal((await f.providers.get("codex").configuration.modelContext.read())[0].model, "3");
  } finally { await f.host.dispose(); }
});

test("replacement does not dispose the owner of an admitted operation", async () => {
  const f = fixture();
  const entered = deferred();
  const finish = deferred();
  f.setRead(async () => {
    entered.resolve();
    await finish.promise;
    return [{ model: "admitted", defaultTokens: 1000, maximumTokens: 2000 }];
  });
  await f.host.start();
  try {
    await f.host.reload(["server:codex/def"]);
    const provider = f.providers.get("codex");
    const reading = provider.configuration.modelContext.read();
    await entered.promise;
    f.setRead(undefined);
    f.hold();
    const reload = f.host.reload(["server:codex/def"]);
    await f.started.promise;
    assert.equal(f.disposed.includes(2), false);
    f.releaseStart.resolve();
    finish.resolve();
    assert.equal((await reading)[0].model, "admitted");
    await reload;
    assert.equal(f.disposed.includes(2), true);
    assert.equal((await provider.configuration.modelContext.read())[0].model, "3");
  } finally { finish.resolve(); f.releaseStart.resolve(); await f.host.dispose(); }
});

test("a stateful operation retains its updates and cancellation owner through replacement", async () => {
  const f = fixture();
  const entered = deferred();
  const cancelled = deferred();
  const caller = new AbortController();
  const updates: string[] = [];
  let cleaned = false;
  f.setRead(async () => {
    const onAbort = () => cancelled.resolve();
    caller.signal.addEventListener("abort", onAbort, { once: true });
    try {
      updates.push("started");
      entered.resolve();
      await cancelled.promise;
      updates.push("cancelled");
      return [];
    } finally {
      caller.signal.removeEventListener("abort", onAbort);
      cleaned = true;
    }
  });
  await f.host.start();
  try {
    await f.host.reload(["server:codex/def"]);
    const reading = f.providers.get("codex").configuration.modelContext.read();
    await entered.promise;
    f.setRead(undefined);
    f.hold();
    const reload = f.host.reload(["server:codex/def"]);
    await f.started.promise;
    assert.equal(cleaned, false);
    caller.abort();
    assert.deepEqual(await reading, []);
    assert.equal(cleaned, true);
    assert.deepEqual(updates, ["started", "cancelled"]);
    f.releaseStart.resolve();
    await reload;
  } finally { caller.abort(); f.releaseStart.resolve(); await f.host.dispose(); }
});
