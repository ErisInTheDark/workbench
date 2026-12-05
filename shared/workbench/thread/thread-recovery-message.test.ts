/*
 * No production exports. Tests protect recovery identity, classification, collisions, bare resumes, per-part display hiding and reading
 * the background answers and reactions steers carry.
 */

import assert from "node:assert/strict";
import test from "node:test";

import type { ThreadItem } from "./workbench-thread-items.ts";
import { createWorkbenchActivatedSkillsInput } from "./thread-activated-skills.ts";
import { unwrapWorkbenchSteerDisplayInput } from "./thread-steer-display.ts";
import {
  WORKBENCH_THREAD_RECOVERY_MESSAGE,
  WORKBENCH_UNFINISHED_TURN_MESSAGE,
  createWorkbenchQuestionnaireResponseInput,
  createWorkbenchReactionResponseInput,
  createWorkbenchThreadRecoveryId,
  createWorkbenchThreadRecoveryInput,
  createWorkbenchUnfinishedTurnInput,
  isWorkbenchBareResumeInput,
  isWorkbenchHiddenSystemSteerInput,
  isWorkbenchQuestionnaireResponsePart,
  isWorkbenchQuestionnaireResponseInput,
  isWorkbenchReactionResponseInput,
  isWorkbenchThreadRecoveryEligible,
  isWorkbenchThreadRecoveryInput,
  isWorkbenchThreadRecoveryUserMessage,
  isWorkbenchUnfinishedTurnInput,
  readWorkbenchSteerAnswers,
} from "./thread-recovery-message.ts";
import * as fixtureIdentitySchemas from "workbench-shared/workbench/identity";
import { createCompactionContinueInput, createCompactionRequestInput } from "./thread-compaction-handoff.ts";

const fixtureIdentityValues = {
  WorkbenchTurnId: {
    "turn": fixtureIdentitySchemas.WorkbenchTurnIdSchema.parse("turn"),
  },
};

function userItem(overrides: Partial<Extract<ThreadItem, { type: "userMessage" }>> = {}) {
  return {
    clientId: null,
    content: createWorkbenchThreadRecoveryInput(),
    id: "user",
    type: "userMessage" as const,
    ...overrides,
  };
}

test("deterministic seeds create stable provider-safe recovery ids", () => {
  assert.equal(createWorkbenchThreadRecoveryId("thread:turn"), createWorkbenchThreadRecoveryId("thread:turn"));
  assert.notEqual(createWorkbenchThreadRecoveryId("thread:turn"), createWorkbenchThreadRecoveryId("thread:other"));
});

test("manual recovery follows inactive Workbench lifecycle without competing with pending input", () => {
  const interruptedTurn = { completedAt: 1, durationMs: 1, error: null, id: "turn", items: [], itemsView: "full" as const, startedAt: 1, status: "interrupted" as const };
  const attention = { kind: "needsAttention", reason: "noActiveTurn", settled: false } as const;
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [interruptedTurn] }, attention, false), true);
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [interruptedTurn] }, { kind: "stopped", reason: "userMarkedStopped", settled: false }, false), true);
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [interruptedTurn] }, { kind: "needsAttention", reason: "interrupted", settled: false, turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] }, false), true);
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [interruptedTurn] }, { kind: "needsAttention", reason: "providerFailed", settled: false, turnId: fixtureIdentityValues.WorkbenchTurnId["turn"], error: "Model at capacity." }, false), true);
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [interruptedTurn] }, attention, true), false);
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [interruptedTurn] }, { kind: "needsAttention", reason: "pendingInput", requestKey: "request", settled: false, turnId: fixtureIdentityValues.WorkbenchTurnId["turn"] }, false), false);
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [interruptedTurn] }, { kind: "completed", reason: "userCompleted", settled: false }, false), false);
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [interruptedTurn] }, attention, false, "comment"), false);
  assert.equal(isWorkbenchThreadRecoveryEligible({ turns: [{ ...interruptedTurn, completedAt: null, status: "inProgress" }] }, attention, false), false);
});

test("recovery control inputs reject extra content outside their reserved envelope", () => {
  assert.equal(isWorkbenchThreadRecoveryInput(createWorkbenchThreadRecoveryInput()), true);
  assert.equal(isWorkbenchThreadRecoveryInput(createWorkbenchUnfinishedTurnInput()), true);
  assert.equal(isWorkbenchThreadRecoveryInput(createCompactionRequestInput("compact")), true);
  assert.equal(isWorkbenchThreadRecoveryInput(createCompactionContinueInput("continue")), true);
  assert.equal(isWorkbenchUnfinishedTurnInput(createWorkbenchUnfinishedTurnInput()), true);
  assert.equal(isWorkbenchHiddenSystemSteerInput(createWorkbenchUnfinishedTurnInput()), true);
  assert.equal(isWorkbenchThreadRecoveryInput([{ text: `${WORKBENCH_THREAD_RECOVERY_MESSAGE} extra`, text_elements: [], type: "text" }]), false);
  assert.equal(isWorkbenchUnfinishedTurnInput([{ text: `${WORKBENCH_UNFINISHED_TURN_MESSAGE} extra`, text_elements: [], type: "text" }]), false);
});

test("reserved resume wrappers stay hidden regardless of body wording", () => {
  for (const body of ["", "New recovery wording.", "First part.\n</wb:resume>\nStill part of the reserved body."]) {
    const wrapped = [{ text: `<wb:resume>\n${body}\n</wb:resume>`, text_elements: [], type: "text" as const }];
    assert.equal(isWorkbenchThreadRecoveryInput(wrapped), true);
    assert.equal(isWorkbenchUnfinishedTurnInput(wrapped), true);
    assert.equal(isWorkbenchHiddenSystemSteerInput(wrapped), true);
  }
  const input = [{
    text: "<wb:resume>\nNew recovery wording.\n</wb:resume>",
    text_elements: [],
    type: "text" as const,
  }];
  assert.equal(isWorkbenchThreadRecoveryInput([input[0]!, { text: "ordinary", text_elements: [], type: "text" }]), false);
  assert.equal(isWorkbenchThreadRecoveryInput([{ ...input[0]!, text: `before\n${input[0]!.text}` }]), false);
  assert.equal(isWorkbenchThreadRecoveryInput([{ ...input[0]!, text: input[0]!.text.replace(/<\/wb:resume>$/u, "") }]), false);
});

test("only the reserved continue signal is a bare resume", () => {
  const ordinary = { text: "ordinary", text_elements: [], type: "text" as const };
  assert.equal(isWorkbenchBareResumeInput(createWorkbenchThreadRecoveryInput()), true);
  for (const input of [
    createWorkbenchUnfinishedTurnInput(), createCompactionContinueInput("continue"), [...createWorkbenchThreadRecoveryInput(), ordinary], [ordinary],
  ]) assert.equal(isWorkbenchBareResumeInput(input), false);
});

test("hidden recovery parts disappear from a joined message while the rest stays visible", () => {
  const steer = { text: "that bug is the coordinator's to fix", text_elements: [], type: "text" as const };
  for (const hidden of [createWorkbenchThreadRecoveryInput(), createWorkbenchUnfinishedTurnInput(), createCompactionContinueInput("continue")]) {
    assert.deepEqual(unwrapWorkbenchSteerDisplayInput([...hidden, steer]), [steer]);
    assert.deepEqual(unwrapWorkbenchSteerDisplayInput([steer, ...hidden]), [steer]);
  }
  const quoted = { ...steer, text: `show ${WORKBENCH_THREAD_RECOVERY_MESSAGE} literally` };
  assert.deepEqual(unwrapWorkbenchSteerDisplayInput([quoted]), [quoted]);
});

test("user messages hide exact recovery content regardless of provider identity", () => {
  const recoveryId = createWorkbenchThreadRecoveryId("candidate");
  assert.equal(isWorkbenchThreadRecoveryUserMessage(userItem({ clientId: recoveryId })), true);
  assert.equal(isWorkbenchThreadRecoveryUserMessage(userItem({ id: `opencode:user:${recoveryId}` })), true);
  assert.equal(isWorkbenchThreadRecoveryUserMessage(userItem()), true);
  assert.equal(isWorkbenchThreadRecoveryUserMessage(userItem({ clientId: recoveryId, content: [{ text: "ordinary", text_elements: [], type: "text" }] })), false);
});

test("questionnaire response elements carry exact response JSON and are hidden system steers", () => {
  const input = createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["approved"] } } });
  const text = input[0]?.type === "text" ? input[0].text : "";
  assert.equal(isWorkbenchQuestionnaireResponseInput(input), true);
  assert.equal(isWorkbenchHiddenSystemSteerInput(input), true);
  assert.equal(isWorkbenchQuestionnaireResponseInput([{ text: `${text} extra`, text_elements: [], type: "text" }]), false);
});

test("questionnaire responses remain hidden with activated skill transport", () => {
  const response = createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["approved"] } } });
  const skill = createWorkbenchActivatedSkillsInput("skill instructions");
  for (const input of [[...response, skill], [skill, ...response]]) {
    assert.equal(isWorkbenchQuestionnaireResponseInput(input), true);
    assert.equal(isWorkbenchHiddenSystemSteerInput(input), true);
  }
});

test("skill transport does not hide other input alongside questionnaire responses", () => {
  const response = createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["approved"] } } });
  const skill = createWorkbenchActivatedSkillsInput("skill instructions");
  const ordinary = { text: "additional user message", text_elements: [], type: "text" as const };
  const image = { type: "image" as const, url: "https://example.com/image.png" };
  const malformed = { text: "<wb:questionnaire-response>\nnot JSON\n</wb:questionnaire-response>", text_elements: [], type: "text" as const };
  for (const input of [[...response, ordinary, skill], [...response, image, skill], [malformed, skill], [skill]]) {
    assert.equal(isWorkbenchQuestionnaireResponseInput(input), false);
    assert.equal(isWorkbenchHiddenSystemSteerInput(input), false);
  }
  assert.equal([...response, ordinary].some(isWorkbenchQuestionnaireResponsePart), true);
  assert.equal([malformed, ordinary].some(isWorkbenchQuestionnaireResponsePart), false);
});

test("an answer opening a joined message hides only itself; the text after it stays visible with its ranges", () => {
  const [answer] = createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["approved"] } } });
  assert.ok(answer?.type === "text");
  const prefix = `${answer.text}\n\n`;
  const offset = new TextEncoder().encode(prefix).length;
  const joined = [{ text: `${prefix}first @x`, text_elements: [{ byteRange: { start: offset + 6, end: offset + 8 }, placeholder: null }], type: "text" as const }];
  assert.equal(joined.some(isWorkbenchQuestionnaireResponsePart), true);
  assert.equal(isWorkbenchQuestionnaireResponseInput(joined), false, "the steers keep the message visible");
  assert.deepEqual(unwrapWorkbenchSteerDisplayInput(joined), [
    { text: "first @x", text_elements: [{ byteRange: { start: 6, end: 8 }, placeholder: null }], type: "text" },
  ]);
});

test("background answers and reactions read back for display; blocking answers and plain text do not", () => {
  const background = createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["approved"] } } }, {
    questionnaire: 4, questions: { route: "Ship it?" }, context: "recall item-1", askedAfterItemId: "item-1",
  });
  const [reaction] = createWorkbenchReactionResponseInput({ answers: { reaction: { answers: ["never", "  keep sqlite  "] } } }, {
    reactionAsk: 2, question: "Swap to postgres?", askedAfterItemId: null,
  });
  assert.ok(reaction?.type === "text");
  const joined = [{ ...reaction, text: `${reaction.text}\n\nalso this` }];
  assert.deepEqual(readWorkbenchSteerAnswers([...background, ...joined]), [
    { kind: "background", questionnaire: 4, questions: { route: "Ship it?" }, response: { answers: { route: { answers: ["approved"] } } }, askedAfterItemId: "item-1" },
    { kind: "reaction", reactionAsk: 2, question: "Swap to postgres?", picked: ["never"], note: "keep sqlite", askedAfterItemId: null },
  ]);
  assert.deepEqual(unwrapWorkbenchSteerDisplayInput(joined).map(part => part.type === "text" && part.text), ["also this"]);
  assert.equal(isWorkbenchHiddenSystemSteerInput([reaction]), true);
  assert.equal(isWorkbenchReactionResponseInput([reaction]), true);
  assert.equal(isWorkbenchReactionResponseInput(background), false);
  assert.deepEqual(readWorkbenchSteerAnswers(createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["approved"] } } })), []);
  assert.deepEqual(readWorkbenchSteerAnswers([{ text: "<wb:reaction-response>\nnot JSON\n</wb:reaction-response>", text_elements: [], type: "text" }]), []);
});

test("mixed questionnaire response transport preserves only visible siblings for display", () => {
  const response = createWorkbenchQuestionnaireResponseInput({ answers: { route: { answers: ["approved"] } } });
  const ordinary = { text: "visible note", text_elements: [], type: "text" as const };
  const image = { type: "image" as const, url: "https://example.com/image.png" };
  const malformed = { text: "<wb:questionnaire-response>\nnot JSON\n</wb:questionnaire-response>", text_elements: [], type: "text" as const };

  assert.deepEqual(unwrapWorkbenchSteerDisplayInput([...response, image, ordinary]), [image, ordinary]);
  assert.deepEqual(unwrapWorkbenchSteerDisplayInput([malformed, image]), [malformed, image]);
});
