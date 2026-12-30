/* No production exports. Tests protect which turns core continues or refreshes (never an idle nudge again), telling turns their provider resumed itself, the in-lane supersession check, and failure reporting. */
import assert from "node:assert/strict";
import { formatProcessLog } from "workbench-shared/process/process-log";
import test from "node:test";
import { ProjectIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import type { WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import {
  WORKBENCH_UNFINISHED_TURN_MESSAGE, isWorkbenchThreadRecoveryInput, isWorkbenchUnfinishedTurnInput,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import WorkbenchTurnRecoveryController from "../WorkbenchTurnRecoveryController";
import WorkbenchHeldTurnEnds from "./WorkbenchHeldTurnEnds";
import WorkbenchTurnContinuationController, { type WorkbenchTurnContinuationOptions } from "./WorkbenchTurnContinuationController";

const projectId = ProjectIdSchema.parse("00000000-0000-4000-8000-000000000003");
const threadId = WorkbenchThreadIdSchema.parse("00000000-0000-4000-8000-000000000001");
const turnId = WorkbenchTurnIdSchema.parse("00000000-0000-4000-8000-000000000002");
const unfinished: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "noActiveTurn", settled: false };
const working: WorkbenchThreadLifecycle = {
  kind: "working", reason: "acceptedIntent", settled: false, agent: { agentStatus: "working", turnId },
};

const userMessage = (text: string): ThreadItem => ({
  type: "userMessage", id: "user", clientId: null, content: [{ type: "text", text, text_elements: [] }],
});
const reply: ThreadItem = {
  type: "agentMessage", id: "reply", text: "⚠ Individual quota reached.", phase: null, memoryCitation: null, delivery: null, questions: null,
};

const resumeOutcome ={ whenCompactionDue: () => "compact" as const, onHeld: async () => assert.fail("not held") };

const completion = (status: "completed" | "interrupted" | "failed" = "completed"): WorkbenchProviderObservation => ({
  turnStarted: null, displayLabel: null, lifecycle: { threadId, event: { kind: "turnCompleted", turnId, status } },
});

function fixture(options: {
  lifecycle?: () => WorkbenchThreadLifecycle;
  latest?: () => { id: string; status: string } | null;
  live?: () => boolean;
  admit?: WorkbenchTurnContinuationOptions["inbox"]["workbenchTurn"];
  tell?: WorkbenchTurnContinuationOptions["tellResumedAfterRestart"];
  items?: () => ThreadItem[];
} = {}) {
  const coordinator = new WorkbenchTurnRecoveryController(() => undefined);
  const events: string[] = [];
  const failures: string[] = [];
  const logs: string[] = [];
  const heldEnds = new WorkbenchHeldTurnEnds(entry => { logs.push(formatProcessLog(entry)); });
  const owner = new WorkbenchTurnContinuationController({
    coordinator,
    heldEnds,
    readLifecycle: async () => ({ projectId, lifecycle: options.lifecycle?.() ?? unfinished }),
    readTurnItems: async () => options.items?.() ?? [userMessage("hi")],
    // The provider reports the interrupted turn's end while interrupting it.
    interrupt: async () => {
      events.push("interrupt");
      if (!heldEnds.hold(threadId, turnId, async () => { events.push("end applied"); })) events.push("end not held");
    },
    inbox: { workbenchTurn: options.admit ?? (async (_threadId, turn) => {
      const current = await turn.isCurrent({
        latestTurn: async () => (options.latest ? options.latest() : { id: turnId, status: "completed" }) as never,
        isTurnLive: async () => options.live?.() ?? false,
      });
      if (!current) return "superseded";
      events.push(isWorkbenchUnfinishedTurnInput(turn.input as never) ? "unfinished"
        : isWorkbenchThreadRecoveryInput(turn.input as never) ? "resume" : "other");
      return "started";
    }) },
    reportFailed: async (_projectId, harness, failed) => { failures.push(`${harness}:${failed}`); },
    tellResumedAfterRestart: options.tell ?? (async () => assert.fail("nothing resumed itself")),
    log: entry => { logs.push(formatProcessLog(entry)); },
  });
  return { owner, coordinator, events, failures, logs, idle: () => coordinator.waitForIdle() };
}

test("only a completed turn that left its thread unfinished is continued, with the hidden unfinished input", async () => {
  const { owner, events, idle } = fixture();
  owner.observe("claude", completion("interrupted"), unfinished);
  owner.observe("claude", completion("failed"), unfinished);
  owner.observe("claude", completion(), working);
  owner.observe("claude", { turnStarted: null, displayLabel: null, lifecycle: null }, unfinished);
  await idle();
  assert.deepEqual(events, []);
  owner.observe("opencode", completion(), unfinished);
  await idle();
  assert.deepEqual(events, ["unfinished"]);
});

test("a nudged turn that only messaged is not nudged again; one that worked, or a turn that could not be read, decides alone", async () => {
  const nudge = userMessage(WORKBENCH_UNFINISHED_TURN_MESSAGE);
  const tool: ThreadItem = {
    type: "dynamicToolCall", id: "tool", namespace: null, tool: "read_file", arguments: {}, status: "completed",
    contentItems: null, success: true, durationMs: 1,
  };
  const continued = async (items: () => ThreadItem[]) => {
    const { owner, events, idle } = fixture({ items });
    owner.observe("claude", completion(), unfinished);
    await idle();
    return events;
  };
  assert.deepEqual(await continued(() => [nudge, reply]), [], "an idle nudge ends the chain");
  assert.deepEqual(await continued(() => [nudge, reply, tool]), ["unfinished"], "a nudged turn that worked is nudged again");
  assert.deepEqual(await continued(() => [userMessage("hi"), reply]), ["unfinished"], "a user's turn is always nudged once");
  assert.deepEqual(await continued(() => { throw new Error("transcript unavailable"); }), [], "an unreadable turn is never nudged");
});

test("a turn its provider resumed itself after a restart is told so once, and a failed tell is only logged", async () => {
  const told = Promise.withResolvers<string>();
  const { owner, logs, events } = fixture({ tell: async (harness, target) => {
    told.resolve(`${harness}:${target.threadId}:${target.turnId}`);
    throw new Error("no live turn to steer");
  } });
  const accepted = (resumed: boolean): WorkbenchProviderObservation => ({
    turnStarted: null, displayLabel: null, lifecycle: { threadId, event: { kind: "acceptedIntent", turnId } },
    ...resumed ? { resumedAfterRestart: { threadId, turnId } } : {},
  });
  owner.observe("opencode", accepted(false), working);
  owner.observe("opencode", accepted(true), working);
  assert.equal(await told.promise, `opencode:${threadId}:${turnId}`);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(logs.some(line => line.includes("no live turn to steer")));
  assert.deepEqual(events, [], "telling starts no hidden turn");
});

test("a continuation superseded by lifecycle, a newer turn or its turn reopening is skipped without reporting", async () => {
  for (const variant of [
    { lifecycle: () => working },
    { latest: () => ({ id: "newer-turn", status: "inProgress" }) },
    { latest: () => ({ id: turnId, status: "inProgress" }) },
  ]) {
    const { owner, events, failures, idle } = fixture(variant);
    owner.observe("codex", completion(), unfinished);
    await idle();
    assert.deepEqual(events, []);
    assert.deepEqual(failures, []);
  }
});

test("refresh interrupts first, then resumes the same turn in a hidden turn", async () => {
  const { owner, events, failures, idle } = fixture({ lifecycle: () => working, latest: () => ({ id: turnId, status: "interrupted" }) });
  owner.refresh("claude", { threadId, turnId });
  await idle();
  assert.deepEqual(events, ["interrupt", "resume"], "the refreshed turn's end never moves the thread");
  assert.deepEqual(failures, []);
});

test("refresh yields to a message admitted after the interruption, but reports a turn that would not stop", async () => {
  const yielded = fixture({ latest: () => ({ id: "user-turn", status: "inProgress" }), live: () => true });
  yielded.owner.refresh("opencode", { threadId, turnId });
  await yielded.idle();
  assert.deepEqual(yielded.events, ["interrupt"], "the newer turn carries the work");
  assert.deepEqual(yielded.failures, []);

  const stuck = fixture({ latest: () => ({ id: turnId, status: "inProgress" }), live: () => true });
  stuck.owner.refresh("opencode", { threadId, turnId });
  await stuck.idle();
  assert.deepEqual(stuck.failures, [`opencode:${threadId}`]);
  assert.match(stuck.logs[0], /did not stop/u);
  assert.deepEqual(stuck.events, ["interrupt", "end applied"]);
});

test("a refresh a stop overtakes applies the interrupted turn's end", async () => {
  const stopped = fixture({
    lifecycle: () => ({ kind: "stopped", reason: "userMarkedStopped", settled: false }),
    latest: () => ({ id: turnId, status: "interrupted" }),
  });
  stopped.owner.refresh("claude", { threadId, turnId });
  await stopped.idle();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(stopped.events, ["interrupt", "end applied"]);
});

test("auto resume starts only over a still-armed lifecycle with no live turn, never over a held question", async () => {
  const armed: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "limit", resumeAt: 1 };
  const interrupted: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "interrupted", settled: false, turnId };
  const question: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "pendingInput", requestKey: "key", settled: false, turnId };
  const disarmed: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "limit" };
  for (const variant of [
    { lifecycle: () => question }, { lifecycle: () => disarmed }, { lifecycle: () => working },
    { lifecycle: () => armed, latest: () => ({ id: "user-turn", status: "inProgress" }), live: () => true },
    { lifecycle: () => armed, live: () => true },
  ]) {
    const { owner, events, failures, idle } = fixture(variant);
    let started = 0;
    owner.autoResume("claude", { threadId, turnId }, { ...resumeOutcome, onStarted: async () => { started += 1; }, onFailed: () => assert.fail("not a failure") });
    await idle();
    assert.deepEqual(events, []);
    assert.equal(started, 0);
    assert.deepEqual(failures, []);
  }
  for (const lifecycle of [armed, interrupted]) {
    const { owner, events, idle } = fixture({ lifecycle: () => lifecycle });
    let started = 0;
    owner.autoResume("claude", { threadId, turnId }, { ...resumeOutcome, onStarted: async () => { started += 1; }, onFailed: () => assert.fail("not a failure") });
    await idle();
    assert.deepEqual(events, ["resume"]);
    assert.equal(started, 1);
  }
});

test("auto resume still starts after its due compaction left a newer ended turn that never moved the lifecycle", async () => {
  const interrupted: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "interrupted", settled: false, turnId };
  const { owner, events, idle } = fixture({ lifecycle: () => interrupted, latest: () => ({ id: "compaction-turn", status: "interrupted" }) });
  let started = 0;
  owner.autoResume("claude", { threadId, turnId }, { ...resumeOutcome, onStarted: async () => { started += 1; }, onFailed: () => assert.fail("not a failure") });
  await idle();
  assert.deepEqual(events, ["resume"]);
  assert.equal(started, 1);
});

test("auto resume sends undelivered steers instead of the bare resume, and a failure keeps the thread armed", async () => {
  const armed: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "limit", resumeAt: 1 };
  const steered = fixture({ lifecycle: () => armed });
  steered.owner.autoResume("claude", { threadId, turnId }, {
    ...resumeOutcome, input: [{ type: "text", text: "actually do this", text_elements: [] }],
    onStarted: async () => undefined, onFailed: () => assert.fail("not a failure"),
  });
  await steered.idle();
  assert.deepEqual(steered.events, ["other"]);

  const failing = fixture({ lifecycle: () => armed, admit: async () => { throw new Error("compaction failed"); } });
  let failed = 0;
  failing.owner.autoResume("claude", { threadId, turnId }, { ...resumeOutcome, onStarted: async () => assert.fail("never started"), onFailed: () => { failed += 1; } });
  await failing.idle();
  assert.equal(failed, 1);
  assert.deepEqual(failing.failures, [], "the lifecycle stays armed instead of reporting recovery failure");
});

test("auto resume tells admission it carries its user's input only when it sends held steers", async () => {
  const armed: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "providerFailed", settled: false, turnId, error: "limit", resumeAt: 1 };
  const flags: Array<boolean | undefined> = [];
  const run = fixture({ lifecycle: () => armed, admit: async (_threadId, _turn, { userInput }) => { flags.push(userInput); return "started"; } });
  const outcome = { ...resumeOutcome, onStarted: async () => undefined, onFailed: () => assert.fail("not a failure") };
  run.owner.autoResume("antigravity", { threadId, turnId }, { ...outcome, input: [{ type: "text", text: "carry on", text_elements: [] }] });
  await run.idle();
  run.owner.autoResume("antigravity", { threadId, turnId }, outcome);
  await run.idle();
  assert.deepEqual(flags, [true, undefined]);
});

test("auto resume hands its compaction choice to admission and reports a hold as neither started nor failed", async () => {
  const armed: WorkbenchThreadLifecycle = { kind: "needsAttention", reason: "interrupted", settled: false, turnId };
  const whenCompactionDue = () => "hold" as const;
  let passed: unknown;
  const holding = fixture({ lifecycle: () => armed, admit: async (_threadId, _turn, { whenDue }) => { passed = whenDue; return "held"; } });
  let heldCalls = 0;
  holding.owner.autoResume("claude", { threadId, turnId }, {
    whenCompactionDue, onStarted: async () => assert.fail("never started"), onHeld: async () => { heldCalls += 1; }, onFailed: () => assert.fail("not a failure"),
  });
  await holding.idle();
  assert.equal(passed, whenCompactionDue);
  assert.equal(heldCalls, 1);
  assert.deepEqual(holding.failures, []);
});

test("a failed hidden admission reports recovery failure once and logs it", async () => {
  const { owner, failures, logs, idle } = fixture({ admit: async () => { throw new Error("admission rejected"); } });
  owner.observe("claude", completion(), unfinished);
  await idle();
  assert.deepEqual(failures, [`claude:${threadId}`]);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /admission rejected/u);
});

test("cancel stops a pending hidden turn at its check and waits for one the provider is already admitting", async () => {
  const pending = fixture();
  pending.owner.observe("claude", completion(), unfinished);
  await pending.owner.cancel(threadId);
  await pending.idle();
  assert.deepEqual(pending.events, []);

  const providerAdmitting = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const order: string[] = [];
  const admitting = fixture({ admit: async (_threadId, turn) => {
    assert.equal(await turn.isCurrent({
      latestTurn: async () => ({ id: turnId, status: "completed" }) as never, isTurnLive: async () => false,
    }), true);
    providerAdmitting.resolve();
    await release.promise;
    order.push("started");
    return "started";
  } });
  admitting.owner.observe("claude", completion(), unfinished);
  await providerAdmitting.promise;
  const cancelled = admitting.owner.cancel(threadId).then(() => { order.push("cancelled"); });
  release.resolve();
  await cancelled;
  assert.deepEqual(order, ["started", "cancelled"]);
  await admitting.idle();
  assert.deepEqual(admitting.failures, []);
});

test("a disposed generation schedules nothing more, and refresh rejects while draining", async () => {
  const { owner, events, idle } = fixture();
  owner.dispose();
  owner.observe("claude", completion(), unfinished);
  await idle();
  assert.deepEqual(events, []);

  const draining = fixture();
  draining.coordinator.beginRuntimeDrain();
  assert.throws(() => draining.owner.refresh("codex", { threadId, turnId }), /draining/u);
});
