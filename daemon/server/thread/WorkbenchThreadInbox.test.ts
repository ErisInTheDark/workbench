/*
 * Exports: none. Protect the inbox buckets: the user turn's compaction choice (unconfirmed sends and answers bounce unheld while
 * compaction is due, confirmed and skipping ones are held and routed with only the skip kept, first messages route unheld), agent
 * turns' holds (stop, usage limit, hold-for choice, unattended on an attended-only provider) and compaction queueing, and workbench turns compacting only by their own choice and starting on an attended-only provider only with its user's input.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { NativeThreadIdSchema, ProjectIdSchema, WorkbenchItemIdSchema, WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchQuestionnaireRespondRequest } from "workbench-shared/workbench/daemon/workbench-daemon-requests";
import WorkbenchThreadAdmissionController from "./WorkbenchThreadAdmissionController";
import WorkbenchThreadInbox, { userCompactionFromWire, type WorkbenchThreadInboxOwners } from "./WorkbenchThreadInbox";
import type { WorkbenchAdmissionHold } from "./WorkbenchInputAdmissionController";
import type { WorkbenchThreadAdmissionTicket } from "./WorkbenchThreadAdmissionController";
import type { AutoCompactPolicy, AutoCompactRunOptions } from "../turn/WorkbenchThreadAutoCompactController";

const threadId = WorkbenchThreadIdSchema.parse("wb-thread");

function fixture() {
  const unused = async (): Promise<never> => { throw new Error("Unexpected operation."); };
  const state = {
    turnId: "wb-turn" as string | null, dueCause: "noCache" as "noCache" | null, awaitsAnswer: false,
    /** What the lane's own decision finds, apart from the arrival check. */
    laneDue: false, stopped: false, usageLimited: false, compacting: false,
    hidden: "started" as "started" | "superseded",
    harness: "codex" as "codex" | "antigravity", live: false,
  };
  const effects: string[] = [];
  const held: WorkbenchAdmissionHold[] = [];
  const routes: Array<() => Promise<void>> = [];
  const submitted: Array<{ skipAutoCompact?: boolean }> = [];
  const answered: WorkbenchQuestionnaireRespondRequest[] = [];
  /** The lane as AutoCompactController runs it: pre-admission holds, then a due thread's hold, queue head or compaction. */
  const run = async <T>(
    thread: string, _provider: unknown, admit: (ticket: WorkbenchThreadAdmissionTicket) => Promise<T>,
    policy: AutoCompactPolicy<T>, options: AutoCompactRunOptions<T> = {},
  ): Promise<T> => {
    const preempted = await options.beforeAdmission?.() ?? null;
    if (preempted !== null) return preempted;
    const ticket = Object.freeze({ threadId: thread }) as unknown as WorkbenchThreadAdmissionTicket;
    const action = !state.laneDue || policy.kind === "skip" ? "admit"
      : policy.kind === "byCause" ? policy.whenDue("noCache") : policy.kind === "hold" ? "hold" : "compact";
    if (action === "hold" && "hold" in policy) return await policy.hold();
    const queued = "queued" in policy ? policy.queued : undefined;
    if (action === "compact" && queued && !await queued.heldInstead?.()) {
      effects.push("queued");
      return queued.result;
    }
    if (action === "compact") effects.push("compact");
    return await admit(ticket);
  };
  const owners: WorkbenchThreadInboxOwners = {
    identities: { resolve: async () => ({
      projectId: ProjectIdSchema.parse("project"), projectRoot: "C:/project", threadId,
      bindings: [{ harness: state.harness, nativeLocation: "C:/project", nativeThreadId: NativeThreadIdSchema.parse("native"), pending: false, turnIndex: 0 }],
    }) },
    providers: {
      get: () => ({ threads: {
        latestTurn: async () => ({ id: "turn" }), isTurnLive: async () => state.live,
      } }) as never,
      submitWithinAdmission: unused,
      renderAgentMessage: async (_key, _thread, sent) => sent,
      messageAgentWithinAdmission: async () => { effects.push("provider"); return { kind: "started", turnId: "turn" }; },
      hiddenTurnWithinAdmission: async () => { effects.push("hidden"); return state.hidden; },
    },
    transcript: { read: async () => (state.turnId ? { turns: [{ id: state.turnId }] } : null) as never },
    admissions: {
      admit: async (hold, route) => {
        held.push(hold);
        routes.push(() => route(WorkbenchItemIdSchema.parse(`item:${hold.entryKey}`)));
        return WorkbenchItemIdSchema.parse(`item:${hold.entryKey}`);
      },
    },
    admission: new WorkbenchThreadAdmissionController(),
    questionnaireSteers: { hold: async () => false, awaitsAnswer: async () => state.awaitsAnswer },
    autoCompact: {
      run,
      submit: async (_thread, _provider, _message, _deliver, due) => {
        submitted.push(due === "skip" ? { skipAutoCompact: true } : {});
        return { kind: "queued" };
      },
      adopt: unused,
      queueBehindCompaction: async () => {
        if (state.compacting) effects.push("joined");
        return state.compacting;
      },
      bounceCause: async () => state.dueCause,
    },
    holds: {
      usageLimited: async () => state.usageLimited,
      awaitsResume: async () => state.stopped,
      holdAgentMessage: async () => { effects.push("hold"); },
      recordUsageLimitHold: unused, recordReactionHold: unused,
    },
    questionnaires: { route: async request => { answered.push(request); return { ok: true, route: "admitted" }; } },
    readSkills: async () => [],
    log: () => {},
  };
  return { inbox: new WorkbenchThreadInbox(owners), state, effects, held, routes, submitted, answered };
}

const message = { clientMessageId: "m", intent: "continue" as const, input: [{ type: "text" as const, text: "hi", text_elements: [] }] };
const answer: WorkbenchQuestionnaireRespondRequest = {
  projectId: "project", threadId, requestKey: "workbench-mcp:ask", response: { answers: {} }, expectAutoCompact: false,
};

test("the wire's flags name the choice, and stating nothing is unconfirmed", () => {
  assert.equal(userCompactionFromWire({}), "unconfirmed");
  assert.equal(userCompactionFromWire({ expectAutoCompact: false }), "unconfirmed");
  assert.equal(userCompactionFromWire({ expectAutoCompact: true }), "confirmed");
  assert.equal(userCompactionFromWire({ skipAutoCompact: true, expectAutoCompact: true }), "skip");
});

test("an unconfirmed send or answer bounces unheld while compaction is due; a message a questionnaire keeps as a virtual steer does not", async () => {
  const f = fixture();
  assert.deepEqual(await f.inbox.userTurn(threadId, message, { compaction: "unconfirmed" }), { kind: "autoCompactDue" });
  assert.deepEqual(await f.inbox.userTurn(threadId, message, {
    compaction: "unconfirmed", answering: { request: answer, holdInput: [] },
  }), { kind: "autoCompactDue" }, "a background or durable answer bounces exactly like a composer send");
  assert.deepEqual(f.held, []);
  f.state.awaitsAnswer = true;
  assert.deepEqual(await f.inbox.userTurn(threadId, message, { compaction: "unconfirmed" }), { kind: "queued" });
  f.state.awaitsAnswer = false;
  f.state.dueCause = null;
  assert.deepEqual(await f.inbox.userTurn(threadId, message, { compaction: "unconfirmed" }), { kind: "queued" });
  assert.equal(f.held.length, 2);
});

test("confirmed and skipping turns are held while due, routing with only the skip kept", async () => {
  const f = fixture();
  assert.deepEqual(await f.inbox.userTurn(threadId, message, { compaction: "confirmed" }), { kind: "queued" });
  assert.deepEqual(await f.inbox.userTurn(threadId, message, { compaction: "skip" }), { kind: "queued" });
  await f.inbox.userTurn(threadId, message, { compaction: "skip", answering: { request: answer, holdInput: [] } });
  for (const route of f.routes) await route();
  assert.deepEqual(f.submitted, [{}, { skipAutoCompact: true }]);
  assert.deepEqual(f.answered.map(({ skipAutoCompact, expectAutoCompact }) => [skipAutoCompact, expectAutoCompact]), [[true, undefined]]);
  assert.deepEqual(f.held.map(hold => hold.entryKey.split(":")[0]), ["admission", "admission", "answer"]);
});

const agentMessage = { cwd: "C:/repo", message: { senderThreadId: "sender", senderName: "clover", message: "hello" } };
type HoldFor = "user" | "questionnaire" | null;

test("agent turns: `user` holds for a due compaction or awaited questionnaire, `questionnaire` compacts first and holds only for the questionnaire", async () => {
  const send = async ({ awaiting = false, due = false, holdFor = null }: { awaiting?: boolean; due?: boolean; holdFor?: HoldFor }) => {
    const f = fixture();
    Object.assign(f.state, { awaitsAnswer: awaiting, laneDue: due });
    const result = await f.inbox.agentTurn(threadId, agentMessage, { holdFor });
    return { kind: result.kind, effects: f.effects };
  };
  assert.deepEqual(await send({ awaiting: true, holdFor: "user" }), { kind: "held", effects: ["hold"] });
  assert.deepEqual(await send({ holdFor: "user" }), { kind: "started", effects: ["provider"] });
  assert.deepEqual(await send({ due: true, holdFor: "user" }), { kind: "held", effects: ["hold"] });
  assert.deepEqual(await send({ due: true, holdFor: "questionnaire" }), { kind: "queued", effects: ["queued"] },
    "an MCP event heads a due thread's compaction queue, reaching it with the fresh session");
  assert.deepEqual(await send({ due: true }), { kind: "queued", effects: ["queued"] },
    "a sibling's message opens the fresh session together with everything queued behind it");
  assert.deepEqual(await send({ due: true, awaiting: true, holdFor: "questionnaire" }), { kind: "held", effects: ["compact", "hold"] },
    "a questionnaire awaiting its answer holds the message instead of queueing a turn over it");
  assert.deepEqual(await send({ awaiting: true, holdFor: "questionnaire" }), { kind: "held", effects: ["hold"] });
  assert.deepEqual(await send({ awaiting: true }), { kind: "started", effects: ["provider"] },
    "a subagent's question ends only when its parent's message settles it");
});

test("a stopped thread or a usage-limit wait holds every agent turn instead of waking, queueing or compacting it", async () => {
  for (const holdFor of [null, "user", "questionnaire"] as const) {
    for (const hold of ["stopped", "usageLimited"] as const) {
      const f = fixture();
      Object.assign(f.state, { [hold]: true, laneDue: true, compacting: hold === "stopped" });
      assert.deepEqual(await f.inbox.agentTurn(threadId, agentMessage, { holdFor }), { kind: "held" }, `${hold} ${holdFor}`);
      assert.deepEqual(f.effects, ["hold"], `${hold} ${holdFor}`);
    }
  }
});

test("an agent turn joins a running compaction's queue, unless the questionnaire it holds for awaits its answer", async () => {
  const f = fixture();
  f.state.compacting = true;
  assert.deepEqual(await f.inbox.agentTurn(threadId, agentMessage, { holdFor: null }), { kind: "queued" });
  f.state.awaitsAnswer = true;
  assert.deepEqual(await f.inbox.agentTurn(threadId, agentMessage, { holdFor: "user" }), { kind: "held" });
  assert.deepEqual(f.effects, ["joined", "hold"]);
});

test("an unattended agent turn on an attended-only provider steers a live turn, and otherwise waits for the user", async () => {
  const send = async ({ due = false, ...state }: { live?: boolean; due?: boolean; compacting?: boolean; harness?: "codex" | "antigravity" }) => {
    const f = fixture();
    Object.assign(f.state, { harness: "antigravity", laneDue: due, ...state });
    const result = await f.inbox.agentTurn(threadId, agentMessage, { holdFor: "questionnaire", unattended: true });
    return { kind: result.kind, effects: f.effects };
  };
  assert.deepEqual(await send({ live: true }), { kind: "started", effects: ["provider"] });
  assert.deepEqual(await send({}), { kind: "held", effects: ["hold"] }, "an idle thread never starts a turn by itself");
  assert.deepEqual(await send({ due: true, live: true }), { kind: "held", effects: ["hold"] }, "a due thread is not compacted for it");
  assert.deepEqual(await send({ compacting: true }), { kind: "held", effects: ["hold"] }, "never queued to start after a compaction");
  assert.deepEqual(await send({ harness: "codex" }), { kind: "started", effects: ["provider"] });
});

test("a workbench turn compacts only by its own choice, and reports supersession", async () => {
  const f = fixture();
  f.state.laneDue = true;
  assert.equal(await f.inbox.workbenchTurn(threadId, { clientMessageId: "c", input: [], isCurrent: async () => true }, {}), "started");
  assert.equal(await f.inbox.workbenchTurn(threadId, { clientMessageId: "c", input: [], isCurrent: async () => true }, {
    whenDue: () => "hold",
  }), "held");
  assert.equal(await f.inbox.workbenchTurn(threadId, { clientMessageId: "c", input: [], isCurrent: async () => true }, {
    whenDue: () => "compact",
  }), "started");
  f.state.hidden = "superseded";
  f.state.laneDue = false;
  assert.equal(await f.inbox.workbenchTurn(threadId, { clientMessageId: "c", input: [], isCurrent: async () => true }, {}), "superseded");
  assert.deepEqual(f.effects, ["hidden", "compact", "hidden", "hidden"]);
});

test("a workbench turn starts on an attended-only provider only carrying its user's input", async () => {
  const f = fixture();
  const turn = { clientMessageId: "c", input: [], isCurrent: async () => true };
  f.state.harness = "antigravity";
  assert.equal(await f.inbox.workbenchTurn(threadId, turn, {}), "held");
  assert.deepEqual(f.effects, []);
  assert.equal(await f.inbox.workbenchTurn(threadId, turn, { userInput: true }), "started");
  f.state.harness = "codex";
  assert.equal(await f.inbox.workbenchTurn(threadId, turn, {}), "started");
  assert.deepEqual(f.effects, ["hidden", "hidden"]);
});

test("a thread's first message routes before answering, with nothing to hold or bounce", async () => {
  const f = fixture();
  f.state.turnId = null;
  assert.deepEqual(await f.inbox.userTurn(threadId, message, { compaction: "unconfirmed" }), { kind: "queued" });
  assert.deepEqual([f.held, f.submitted], [[], [{}]]);
});
