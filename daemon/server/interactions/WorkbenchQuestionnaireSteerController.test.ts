/*
 * No production exports. Tests protect virtual steers: held only for a questionnaire whose turn is not live, delivered in send order with the answer, retired only after acceptance, never stranded by a racing answer.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import type { WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import { WorkbenchItemIdSchema } from "workbench-shared/workbench/identity";
import WorkbenchQuestionnaireSteerController, { joinUserInputs } from "./WorkbenchQuestionnaireSteerController";

const text = (value: string, elements: Array<{ start: number; end: number }> = []): WorkbenchUserInput => ({
  type: "text", text: value, text_elements: elements.map(byteRange => ({ byteRange, placeholder: null })),
});

function setup(options: {
  questionnaire?: boolean;
  live?: boolean;
  latestTurn?: () => Promise<{ id: string; live: boolean } | null>;
} = {}) {
  const state = { questionnaire: options.questionnaire ?? true, live: options.live ?? false };
  const steers: WorkbenchSteerHistoryEntry[] = [];
  const publicItemIds: Array<string | undefined> = [];
  let now = 100;
  const controller = new WorkbenchQuestionnaireSteerController({
    hasPendingQuestionnaire: async () => state.questionnaire,
    latestTurn: options.latestTurn ?? (async () => ({ id: state.live ? "live" : "turn", live: state.live })),
    readSteers: async () => steers.map(entry => ({ ...entry })),
    record: async observations => {
      for (const observation of observations) {
        if (observation.kind !== "steer") continue;
        if (observation.entry.status === "pending") publicItemIds.push(observation.publicItemId);
        const index = steers.findIndex(entry => entry.entryKey === observation.entry.entryKey);
        const next = { ...observation.entry, itemId: `item:${observation.entry.entryKey}` } as WorkbenchSteerHistoryEntry;
        if (index === -1) steers.push(next);
        else steers[index] = next;
      }
      return undefined as never;
    },
    now: () => now++,
    log: () => {},
  });
  const message = (id: string, value: string) => ({ clientMessageId: id, intent: "continue" as const, input: [text(value)] });
  return { controller, steers, state, message, publicItemIds };
}

test("empty virtual-steer cleanup and delivery do not require readable provider history", async () => {
  const f = setup({ questionnaire: false, latestTurn: async () => assert.fail("a new provider session has no turn yet") });
  await f.controller.release("thread");
  const delivered = await f.controller.deliverWith("thread", async steers => steers);
  assert.deepEqual(delivered, []);
  assert.deepEqual(f.steers, []);
});

test("messages become virtual steers only while a held questionnaire's turn is not live", async () => {
  const held = setup();
  assert.equal(await held.controller.hold("thread",held.message("a", "first")), true);
  assert.deepEqual(held.steers.map(({ status, clientUserMessageId }) => [status, clientUserMessageId]), [["pending", "a"]]);

  const live = setup({ live: true });
  assert.equal(await live.controller.hold("thread",live.message("a", "first")), false);
  const noQuestion = setup({ questionnaire: false });
  assert.equal(await noQuestion.controller.hold("thread",noQuestion.message("a", "first")), false);
  assert.deepEqual([...live.steers, ...noQuestion.steers], []);
});

test("a questionnaire awaits its answer only while its turn is not live, and asking never queues behind an answer in flight", async () => {
  const held = setup();
  assert.equal(await held.controller.awaitsAnswer("thread"), true);
  assert.equal(await setup({ live: true }).controller.awaitsAnswer("thread"), false);
  assert.equal(await setup({ questionnaire: false }).controller.awaitsAnswer("thread"), false);

  const admitted = Promise.withResolvers<void>();
  const answer = held.controller.deliverWith("thread", async () => { await admitted.promise; });
  assert.equal(await held.controller.awaitsAnswer("thread"), true, "the answer's admission waits on the lane this asker holds");
  admitted.resolve();
  await answer;
});

test("the answer's continuation carries virtual steers in send order and retires them once accepted", async () => {
  const { controller, steers, message } = setup();
  await controller.hold("thread",message("a", "first"));
  await controller.hold("thread",message("b", "second"));
  let delivered: WorkbenchUserInput[][] = [];
  await controller.deliverWith("thread", async input => { delivered = input; });
  assert.deepEqual(delivered, [[text("first")], [text("second")]]);
  assert.deepEqual(steers.map(({ status }) => status), ["dismissed", "dismissed"]);
});

test("a failed continuation leaves virtual steers pending", async () => {
  const { controller, steers, message } = setup();
  await controller.hold("thread",message("a", "first"));
  await assert.rejects(controller.deliverWith("thread", async () => { throw new Error("submit failed"); }));
  assert.deepEqual(steers.map(({ status }) => status), ["pending"]);
});

test("a message racing the answer is either delivered with it or sent to the live continuation, never stranded", async () => {
  const { controller, steers, state, message } = setup();
  const admitted = Promise.withResolvers<void>();
  let delivered: WorkbenchUserInput[][] = [];
  const answer = controller.deliverWith("thread", async input => {
    delivered = input;
    await admitted.promise;
    state.live = true;
  });
  const racing = controller.hold("thread",message("late", "late"));
  admitted.resolve();
  await answer;
  assert.equal(await racing, false, "the continuation's live turn takes it as an ordinary steer");
  assert.deepEqual(delivered, []);
  assert.deepEqual(steers, []);
});

test("once no questionnaire waits, virtual steers end undelivered while live-turn and compaction steers are left alone", async () => {
  const { controller, steers, state, message } = setup();
  await controller.hold("thread", message("a", "virtual"));
  state.questionnaire = false;
  state.live = true;
  const pending = (entryKey: string, turnId: string): WorkbenchSteerHistoryEntry => ({
    entryKey, turnId, itemId: `item:${entryKey}`, threadId: "thread", input: [{ type: "text", text: entryKey, text_elements: [] }], status: "pending",
    attemptedAt: 1, resolvedAt: null, requestId: null, canonicalItemId: null, error: null,
  });
  steers.push(pending("live-steer", "live"), pending("compaction:queued", "turn"));
  await controller.release("thread");
  assert.deepEqual(steers.map(({ entryKey, status }) => `${entryKey}:${status}`),
    ["questionnaire:a:interrupted", "live-steer:pending", "compaction:queued:pending"]);
});

test("admitted answers and messages not yet routed never ride an answer's continuation as virtual steers", async () => {
  const { controller, steers } = setup();
  const pending = (entryKey: string): WorkbenchSteerHistoryEntry => ({
    entryKey, turnId: "turn", itemId: `item:${entryKey}`, threadId: "thread", input: [text(entryKey)], status: "pending",
    attemptedAt: 1, resolvedAt: null, requestId: null, canonicalItemId: null, error: null,
  });
  steers.push(pending("admission:m"), pending("answer:request:1"));
  let delivered: WorkbenchUserInput[][] = [];
  await controller.deliverWith("thread", async input => { delivered = input; });
  assert.deepEqual(delivered, []);
  assert.deepEqual(steers.map(({ status }) => status), ["pending", "pending"]);
});

test("once no questionnaire waits, its admitted answer is dismissed with the virtual steers", async () => {
  const { controller, steers, state } = setup();
  steers.push({
    entryKey: "answer:request:1", turnId: "turn", itemId: "item:answer", threadId: "thread", input: [text("{}")], status: "failed",
    attemptedAt: 1, resolvedAt: 2, requestId: null, canonicalItemId: null, error: "provider unavailable",
  });
  state.questionnaire = false;
  await controller.release("thread");
  assert.deepEqual(steers.map(({ entryKey, status }) => `${entryKey}:${status}`), ["answer:request:1:dismissed"]);
});

test("a virtual steer adopts the admission hold its message already shows as", async () => {
  const { controller, message, publicItemIds } = setup();
  await controller.hold("thread", { ...message("a", "first"), heldItemId: WorkbenchItemIdSchema.parse("admission-item") });
  assert.deepEqual(publicItemIds, ["admission-item"]);
});

test("release keeps virtual steers while their questionnaire still waits", async () => {
  const { controller, steers, message } = setup();
  await controller.hold("thread", message("a", "virtual"));
  await controller.release("thread");
  assert.deepEqual(steers.map(({ status }) => status), ["pending"]);
});

test("joined messages read as one blank-line separated text that keeps its element ranges", () => {
  const image = { type: "image" as const, url: "data:image/png;base64,aGVsbG8=" };
  const joined = joinUserInputs([[text("hé")], [text("@x", [{ start: 0, end: 2 }]), image], [text("after")]]);
  assert.deepEqual(joined, [text("hé\n\n@x", [{ start: 5, end: 7 }]), image, text("after")]);
});
