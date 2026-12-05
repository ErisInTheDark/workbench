/*
 * Exports:
 * - WORKBENCH_THREAD_RECOVERY_MESSAGE/WORKBENCH_UNFINISHED_TURN_MESSAGE/WORKBENCH_THREAD_RECOVERY_ID_PREFIX/WORKBENCH_THREAD_WORKING_STATUS_MESSAGE: reserved hidden continuation and status contracts.
 * - createWorkbenchThreadRecoveryId/createWorkbenchThreadRecoveryInput/createWorkbenchUnfinishedTurnInput/createWorkbenchQuestionnaireResponseInput: construct provider-safe hidden Workbench steers.
 * - WorkbenchBackgroundQuestionnaireAnswerContext: what a background questionnaire's answer carries beside the response.
 * - WorkbenchReactionAnswerContext/createWorkbenchReactionResponseInput: a reaction ask's answer as the steer the agent reads.
 * - WorkbenchSteerAnswer/readWorkbenchSteerAnswers: background answers and reactions a steer carries, for display.
 * - isWorkbenchReactionResponseText/isWorkbenchReactionResponseInput: reaction steers, which follow the thread like agent messages and never end waits.
 * - stripWorkbenchQuestionnaireResponseInput: remove valid wrapped questionnaire answers and reactions, including one opening a joined message, while preserving visible input.
 * - isWorkbenchThreadRecoveryInput/isWorkbenchBareResumeInput/isWorkbenchUnfinishedTurnInput/isWorkbenchQuestionnaireResponsePart/isWorkbenchQuestionnaireResponseInput/isWorkbenchHiddenSystemSteerInput/isWorkbenchThreadRecoveryUserMessage: recognize reserved hidden Workbench content.
 * - isWorkbenchThreadRecoveryEligible: derive the manual resume boundary from authoritative lifecycle and pending-input state.
 */

import type { ThreadItem, UserInput } from "./workbench-thread-items.ts";
import { getCurrentInProgressTurn } from "./thread-runtime-state.ts";
import type { ThreadPayload, WorkbenchUserInputResponse } from "../../types.ts";
import { defineTagWrapper } from "./tag-wrapper.ts";
import { z } from "workbench-shared/schema";
import { WorkbenchUserInputResponseSchema } from "./thread-state.ts";
import { WorkbenchReactions, type WorkbenchReactionId } from "./thread-reactions.ts";
import { stripWorkbenchActivatedSkillsInput } from "./thread-activated-skills.ts";
import type { WorkbenchThreadLifecycle } from "./thread-state.ts";
import { isWorkbenchCompactionContinueInput, isWorkbenchCompactionRequestInput } from "./thread-compaction-handoff.ts";

const WORKBENCH_RESUME_TAG_WRAPPER = defineTagWrapper("wb:resume", {
  attributes: [],
});
export const WORKBENCH_THREAD_RECOVERY_MESSAGE = "<wb:resume />";
export const WORKBENCH_THREAD_WORKING_STATUS_MESSAGE = '<wb:thread-status value="working" />';
export const WORKBENCH_UNFINISHED_TURN_MESSAGE = WORKBENCH_RESUME_TAG_WRAPPER.wrap(
  `You inappropriately ended the turn without finishing the task. The correct next action could be: 
1. continuing your work or
2. sending a questionnaire or
3. marking the task blocked or completed before ending, after waiting on or cancelling any background questionnaire still open.
Determine the correct action. Do not commentate on this resumption. Do not repeat this mistake.`,
  {},
);
export const WORKBENCH_THREAD_RECOVERY_ID_PREFIX = "workbench:thread-recovery:";
const WORKBENCH_QUESTIONNAIRE_RESPONSE_TAG_WRAPPER = defineTagWrapper("wb:questionnaire-response", {
  attributes: [],
});
const WORKBENCH_REACTION_RESPONSE_TAG_WRAPPER = defineTagWrapper("wb:reaction-response", {
  attributes: [],
});

function isWorkbenchResumeWrapper(value: string) {
  return WORKBENCH_RESUME_TAG_WRAPPER.read(value) !== null;
}

function hashSeed(seed: string) {
  let left = 0x811c9dc5;
  let right = 0x9e3779b9;
  for (let index = 0; index < seed.length; index += 1) {
    const code = seed.charCodeAt(index);
    left = Math.imul(left ^ code, 0x01000193) >>> 0;
    right = Math.imul(right ^ code, 0x85ebca6b) >>> 0;
  }
  return `${left.toString(36)}${right.toString(36)}`;
}

export function createWorkbenchThreadRecoveryId(seed?: string) {
  const identity = seed?.trim()
    ? hashSeed(seed)
    : typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  return `${WORKBENCH_THREAD_RECOVERY_ID_PREFIX}${identity}`;
}

export function createWorkbenchThreadRecoveryInput(): UserInput[] {
  return [{ text: WORKBENCH_THREAD_RECOVERY_MESSAGE, text_elements: [], type: "text" }];
}

export function createWorkbenchUnfinishedTurnInput(): UserInput[] {
  return [{ text: WORKBENCH_UNFINISHED_TURN_MESSAGE, text_elements: [], type: "text" }];
}

/**
 * A background questionnaire's answer arrives without the call that asked it, so it names the questionnaire, its questions and the
 * command recalling where it was asked.
 */
export interface WorkbenchBackgroundQuestionnaireAnswerContext {
  questionnaire: number;
  questions: Record<string, string>;
  /** Null when the thread had no narrative when it was asked. */
  context: string | null;
  /** Where it was asked, for the transcript's jump back; null without narrative. */
  askedAfterItemId: string | null;
}

export function createWorkbenchQuestionnaireResponseInput(
  response: WorkbenchUserInputResponse, background?: WorkbenchBackgroundQuestionnaireAnswerContext,
): UserInput[] {
  const body = background
    ? {
      questionnaire: background.questionnaire, questions: background.questions, ...response,
      ...background.context ? { context: background.context } : {},
      ...background.askedAfterItemId ? { askedAfterItemId: background.askedAfterItemId } : {},
    }
    : response;
  return [{
    text: WORKBENCH_QUESTIONNAIRE_RESPONSE_TAG_WRAPPER.wrap(JSON.stringify(body, null, 2), {}),
    text_elements: [],
    type: "text",
  }];
}

const BackgroundAnswerBodySchema = z.object({
  questionnaire: z.number(),
  questions: z.record(z.string(), z.string()),
  answers: WorkbenchUserInputResponseSchema.shape.answers,
  askedAfterItemId: z.string().optional(),
});

const ReactionAnswerBodySchema = z.object({
  reactionAsk: z.number(),
  question: z.string(),
  reactions: z.array(z.object({ reaction: z.string(), meaning: z.string() })),
  note: z.string().optional(),
  askedAfterItemId: z.string().optional(),
});

export interface WorkbenchReactionAnswerContext {
  reactionAsk: number;
  question: string;
  askedAfterItemId: string | null;
}

/** Each picked reaction carries what it asks of the agent, so the steer reads on its own. */
export function createWorkbenchReactionResponseInput(response: WorkbenchUserInputResponse, ask: WorkbenchReactionAnswerContext): UserInput[] {
  const { picked, note } = WorkbenchReactions.read(response);
  const body = {
    reactionAsk: ask.reactionAsk, question: ask.question,
    reactions: picked.map(id => ({ reaction: WorkbenchReactions.get(id).label, meaning: WorkbenchReactions.get(id).guidance })),
    ...note ? { note } : {},
    ...ask.askedAfterItemId ? { askedAfterItemId: ask.askedAfterItemId } : {},
  };
  return [{ text: WORKBENCH_REACTION_RESPONSE_TAG_WRAPPER.wrap(JSON.stringify(body, null, 2), {}), text_elements: [], type: "text" }];
}

/** An answer a steer carries that the transcript shows as the answered questionnaire or reaction ask. */
export type WorkbenchSteerAnswer =
  | {
    kind: "background"; questionnaire: number; questions: Record<string, string>; response: WorkbenchUserInputResponse;
    askedAfterItemId: string | null;
  }
  | { kind: "reaction"; reactionAsk: number; question: string; picked: WorkbenchReactionId[]; note: string; askedAfterItemId: string | null };

function parseBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

/** Blocking questionnaire answers read as none: their history card shows them. */
function readSteerAnswer(text: string): WorkbenchSteerAnswer | null {
  const reaction = WORKBENCH_REACTION_RESPONSE_TAG_WRAPPER.read(text);
  if (reaction) {
    const parsed = ReactionAnswerBodySchema.safeParse(parseBody(reaction.body));
    if (!parsed.success) return null;
    return {
      kind: "reaction", reactionAsk: parsed.data.reactionAsk, question: parsed.data.question,
      picked: parsed.data.reactions.flatMap(({ reaction: label }) => WorkbenchReactions.fromLabel(label) ?? []),
      note: parsed.data.note ?? "", askedAfterItemId: parsed.data.askedAfterItemId ?? null,
    };
  }
  const answer = WORKBENCH_QUESTIONNAIRE_RESPONSE_TAG_WRAPPER.read(text);
  const parsed = answer ? BackgroundAnswerBodySchema.safeParse(parseBody(answer.body)) : null;
  if (!parsed?.success) return null;
  return {
    kind: "background", questionnaire: parsed.data.questionnaire, questions: parsed.data.questions,
    response: { answers: parsed.data.answers }, askedAfterItemId: parsed.data.askedAfterItemId ?? null,
  };
}

/** The background and reaction answers opening the input's text parts, in order. */
export function readWorkbenchSteerAnswers(input: readonly UserInput[]): WorkbenchSteerAnswer[] {
  return input.flatMap(part => {
    const split = part.type === "text" ? splitWorkbenchQuestionnaireResponse(part.text) : null;
    const answer = split && part.type === "text" ? readSteerAnswer(part.text.slice(0, split.answerEnd)) : null;
    return answer ? [answer] : [];
  });
}

/** True when the text opens with a reaction answer: steering with it never ends the agent's waits. */
export function isWorkbenchReactionResponseText(text: string) {
  const split = splitWorkbenchQuestionnaireResponse(text);
  return split !== null && readSteerAnswer(text.slice(0, split.answerEnd))?.kind === "reaction";
}

export function isWorkbenchReactionResponseInput(input: readonly UserInput[]) {
  return input.some(part => part.type === "text" && isWorkbenchReactionResponseText(part.text));
}

function isWorkbenchQuestionnaireResponseText(text: string) {
  const reaction = WORKBENCH_REACTION_RESPONSE_TAG_WRAPPER.read(text);
  if (reaction) return ReactionAnswerBodySchema.safeParse(parseBody(reaction.body)).success;
  const parsed = WORKBENCH_QUESTIONNAIRE_RESPONSE_TAG_WRAPPER.read(text);
  if (!parsed) return false;
  const response = parseBody(parsed.body) as { answers?: unknown } | null;
  return Boolean(response) && typeof response === "object" && response?.answers !== null && typeof response?.answers === "object";
}

/** A text part opening with a valid wrapped answer or reaction: the visible text after it, and that text's UTF-8 byte offset. */
function splitWorkbenchQuestionnaireResponse(text: string) {
  const wrapper = text.startsWith(`<${WORKBENCH_REACTION_RESPONSE_TAG_WRAPPER.tagName}>`)
    ? WORKBENCH_REACTION_RESPONSE_TAG_WRAPPER : WORKBENCH_QUESTIONNAIRE_RESPONSE_TAG_WRAPPER;
  const closing = `\n</${wrapper.tagName}>`;
  const end = text.indexOf(closing);
  if (end < 0) return null;
  const answerEnd = end + closing.length;
  const after = text.slice(answerEnd);
  if (after && !/^\r?\n/u.test(after)) return null;
  if (!isWorkbenchQuestionnaireResponseText(text.slice(0, answerEnd))) return null;
  const rest = after.replace(/^\s+/u, "");
  return { answerEnd, rest, offset: new TextEncoder().encode(text.slice(0, text.length - rest.length)).length };
}

/** True when the part opens with a wrapped answer; joined messages carry visible text after it. */
export function isWorkbenchQuestionnaireResponsePart(input: UserInput) {
  return input.type === "text" && splitWorkbenchQuestionnaireResponse(input.text) !== null;
}

export function stripWorkbenchQuestionnaireResponseInput(input: readonly UserInput[]): UserInput[] {
  return input.flatMap((item) => {
    const split = item.type === "text" ? splitWorkbenchQuestionnaireResponse(item.text) : null;
    if (!split || item.type !== "text") return [item];
    if (!split.rest) return [];
    return [{
      ...item,
      text: split.rest,
      text_elements: item.text_elements
        .filter(element => element.byteRange.start >= split.offset)
        .map(element => ({ ...element, byteRange: { start: element.byteRange.start - split.offset, end: element.byteRange.end - split.offset } })),
    }];
  });
}

export function isWorkbenchThreadRecoveryInput(input: readonly UserInput[]) {
  return input.length === 1
    && input[0]?.type === "text"
    && (
      input[0].text === WORKBENCH_THREAD_RECOVERY_MESSAGE
      || isWorkbenchResumeWrapper(input[0].text)
      || isWorkbenchCompactionRequestInput(input)
      || isWorkbenchCompactionContinueInput(input)
    );
}

/** Only says "continue", so any other input sent with it says it instead. */
export function isWorkbenchBareResumeInput(input: readonly UserInput[]) {
  return input.length === 1 && input[0]?.type === "text" && input[0].text === WORKBENCH_THREAD_RECOVERY_MESSAGE;
}

export function isWorkbenchUnfinishedTurnInput(input: readonly UserInput[]) {
  return input.length === 1
    && input[0]?.type === "text"
    && isWorkbenchResumeWrapper(input[0].text);
}

/** An answer-only message: nothing stays visible once the answer and skill transport are removed. */
export function isWorkbenchQuestionnaireResponseInput(input: readonly UserInput[]) {
  const visibleInput = stripWorkbenchActivatedSkillsInput(input);
  return visibleInput.some(isWorkbenchQuestionnaireResponsePart)
    && stripWorkbenchQuestionnaireResponseInput(visibleInput).length === 0;
}

export function isWorkbenchHiddenSystemSteerInput(input: readonly UserInput[]) {
  return isWorkbenchThreadRecoveryInput(input) || isWorkbenchQuestionnaireResponseInput(input);
}

export function isWorkbenchThreadRecoveryUserMessage(item: Extract<ThreadItem, { type: "userMessage" }>) {
  return isWorkbenchThreadRecoveryInput(item.content);
}

export function isWorkbenchThreadRecoveryEligible(
  thread: Pick<ThreadPayload, "turns">,
  lifecycle: WorkbenchThreadLifecycle | null,
  hasPendingUserInput: boolean,
  controlsMode: "comment" | "thread" = "thread",
) {
  return controlsMode === "thread"
    && !hasPendingUserInput
    && getCurrentInProgressTurn(thread) === null
    && Boolean(
      (lifecycle?.kind === "needsAttention"
        && (lifecycle.reason === "noActiveTurn" || lifecycle.reason === "interrupted" || lifecycle.reason === "providerFailed"))
      || lifecycle?.kind === "stopped",
    );
}
