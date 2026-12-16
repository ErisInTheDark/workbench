/*
 * Exports:
 * - WORKBENCH_THREAD_RECOVERY_MESSAGE/WORKBENCH_UNFINISHED_TURN_MESSAGE/WORKBENCH_THREAD_RECOVERY_ID_PREFIX/WORKBENCH_THREAD_WORKING_STATUS_MESSAGE: reserved hidden continuation and status contracts.
 * - wrapWorkbenchProviderRestartNotice/isWorkbenchProviderRestartNotice: Workbench's notice to a turn its provider resumed itself.
 * - createWorkbenchThreadRecoveryId/createWorkbenchThreadRecoveryInput/createWorkbenchUnfinishedTurnInput/createWorkbenchQuestionnaireResponseInput: construct provider-safe hidden Workbench steers.
 * - WorkbenchBackgroundQuestionnaireAnswerContext: what a background questionnaire's answer carries beside the response, reaction
 *   meanings included, or that the user set it aside unanswered.
 * - WorkbenchQuestionnaireSetAsideSchema/WorkbenchQuestionnaireSetAside: how the user set a background questionnaire aside (dismissed or todo).
 * - WorkbenchSteerAnswer/readWorkbenchSteerAnswers: background answers a steer carries (legacy reaction asks read as one), for display.
 * - isWorkbenchQuietAnswerText/isWorkbenchQuietAnswerInput: answers of only reaction picks, or set aside, which queue like agent messages
 *   and never end waits.
 * - stripWorkbenchQuestionnaireResponseInput: remove valid wrapped questionnaire answers, including one opening a joined message, while preserving visible input.
 * - isWorkbenchThreadRecoveryInput/isWorkbenchBareResumeInput/isWorkbenchUnfinishedTurnInput/isWorkbenchQuestionnaireResponsePart/isWorkbenchQuestionnaireResponseInput/isWorkbenchHiddenSystemSteerInput/isWorkbenchThreadRecoveryUserMessage: recognize reserved hidden Workbench content.
 * - isWorkbenchThreadRecoveryEligible: derive the manual resume boundary from authoritative lifecycle and pending-input state.
 */

import type { ThreadItem, UserInput } from "./workbench-thread-items.ts";
import { getCurrentInProgressTurn } from "./thread-runtime-state.ts";
import type { ThreadPayload, WorkbenchUserInputQuestion, WorkbenchUserInputResponse } from "../../types.ts";
import { defineTagWrapper } from "./tag-wrapper.ts";
import { z } from "workbench-shared/schema";
import { WorkbenchUserInputResponseSchema } from "./thread-state.ts";
import { WorkbenchReactions } from "./thread-reactions.ts";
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
3. marking the task blocked or completed before ending.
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

const WORKBENCH_PROVIDER_RESTART_TAG_WRAPPER = defineTagWrapper("wb:provider-restart", {
  attributes: [],
});

/** Workbench's notice to a turn its provider resumed itself after a restart; providers recognise it as that resume answered. */
export function wrapWorkbenchProviderRestartNotice(text: string) {
  return WORKBENCH_PROVIDER_RESTART_TAG_WRAPPER.wrap(text, {});
}

export function isWorkbenchProviderRestartNotice(text: string) {
  return WORKBENCH_PROVIDER_RESTART_TAG_WRAPPER.read(text) !== null;
}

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
 * A background questionnaire's answer arrives without the call that asked it, so it names the questionnaire, its questions, which of
 * them are reaction questions and the command recalling where it was asked.
 */
export interface WorkbenchBackgroundQuestionnaireAnswerContext {
  questionnaire: number;
  questions: readonly Pick<WorkbenchUserInputQuestion, "id" | "question" | "reaction">[];
  /** Null when the thread had no narrative when it was asked. */
  context: string | null;
  /** Where it was asked, for the transcript's jump back; null without narrative. */
  askedAfterItemId: string | null;
  /** The user set it aside unanswered instead. */
  setAside?: WorkbenchQuestionnaireSetAside;
}

/** How the user set a background questionnaire aside unanswered: thrown away, or kept as a thread todo. */
export const WorkbenchQuestionnaireSetAsideSchema = z.enum(["dismissed", "todo"]);
export type WorkbenchQuestionnaireSetAside = z.infer<typeof WorkbenchQuestionnaireSetAsideSchema>;

/** Each picked reaction carries what it asks of the agent, so the steer reads on its own. */
export function createWorkbenchQuestionnaireResponseInput(
  response: WorkbenchUserInputResponse, background?: WorkbenchBackgroundQuestionnaireAnswerContext,
): UserInput[] {
  const reactions = Object.fromEntries((background?.questions ?? []).filter(question => question.reaction).map(question => [
    question.id,
    WorkbenchReactions.read(response.answers[question.id]?.answers ?? []).picked
      .map(id => ({ reaction: WorkbenchReactions.get(id).label, meaning: WorkbenchReactions.get(id).guidance })),
  ]));
  const body = background
    ? {
      questionnaire: background.questionnaire,
      questions: Object.fromEntries(background.questions.map(question => [question.id, question.question])),
      ...response,
      ...Object.keys(reactions).length ? { reactions } : {},
      ...background.context ? { context: background.context } : {},
      ...background.askedAfterItemId ? { askedAfterItemId: background.askedAfterItemId } : {},
      ...background.setAside ? { setAside: background.setAside } : {},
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
  reactions: z.record(z.string(), z.unknown()).optional(),
  askedAfterItemId: z.string().optional(),
  setAside: WorkbenchQuestionnaireSetAsideSchema.optional(),
});

/** Reaction asks before they became questions; transcripts keep them. */
const LegacyReactionAnswerBodySchema = z.object({
  reactionAsk: z.number(),
  question: z.string(),
  reactions: z.array(z.object({ reaction: z.string(), meaning: z.string() })),
  note: z.string().optional(),
  askedAfterItemId: z.string().optional(),
});

/** A background answer a steer carries, which the transcript shows as the answered questionnaire. */
export interface WorkbenchSteerAnswer {
  questionnaire: number;
  questions: Record<string, string>;
  reactionQuestionIds: string[];
  response: WorkbenchUserInputResponse;
  askedAfterItemId: string | null;
  /** Only reaction picks, or set aside: it neither woke the agent nor ended its waits. */
  quiet: boolean;
  /** Set aside unanswered; null when answered. */
  setAside: WorkbenchQuestionnaireSetAside | null;
}

function parseBody(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

const LEGACY_REACTION_QUESTION_ID = "reaction";

/** Blocking questionnaire answers read as none: their history card shows them. */
function readSteerAnswer(text: string): WorkbenchSteerAnswer | null {
  const legacy = WORKBENCH_REACTION_RESPONSE_TAG_WRAPPER.read(text);
  if (legacy) {
    const parsed = LegacyReactionAnswerBodySchema.safeParse(parseBody(legacy.body));
    if (!parsed.success) return null;
    const picked = parsed.data.reactions.flatMap(({ reaction: label }) => WorkbenchReactions.fromLabel(label) ?? []);
    return {
      questionnaire: parsed.data.reactionAsk, questions: { [LEGACY_REACTION_QUESTION_ID]: parsed.data.question },
      reactionQuestionIds: [LEGACY_REACTION_QUESTION_ID],
      response: { answers: { [LEGACY_REACTION_QUESTION_ID]: { answers: [...picked, ...parsed.data.note ? [parsed.data.note] : []] } } },
      askedAfterItemId: parsed.data.askedAfterItemId ?? null, quiet: true, setAside: null,
    };
  }
  const answer = WORKBENCH_QUESTIONNAIRE_RESPONSE_TAG_WRAPPER.read(text);
  const parsed = answer ? BackgroundAnswerBodySchema.safeParse(parseBody(answer.body)) : null;
  if (!parsed?.success) return null;
  const reactionQuestionIds = Object.keys(parsed.data.reactions ?? {});
  const response = { answers: parsed.data.answers };
  return {
    questionnaire: parsed.data.questionnaire, questions: parsed.data.questions, reactionQuestionIds, response,
    askedAfterItemId: parsed.data.askedAfterItemId ?? null,
    quiet: Boolean(parsed.data.setAside) || WorkbenchReactions.isQuiet(reactionQuestionIds, response),
    setAside: parsed.data.setAside ?? null,
  };
}

/** The background answers opening the input's text parts, in order. */
export function readWorkbenchSteerAnswers(input: readonly UserInput[]): WorkbenchSteerAnswer[] {
  return input.flatMap(part => {
    const split = part.type === "text" ? splitWorkbenchQuestionnaireResponse(part.text) : null;
    const answer = split && part.type === "text" ? readSteerAnswer(part.text.slice(0, split.answerEnd)) : null;
    return answer ? [answer] : [];
  });
}

/** True when the text opens with a quiet answer: steering with it never ends the agent's waits. */
export function isWorkbenchQuietAnswerText(text: string) {
  const split = splitWorkbenchQuestionnaireResponse(text);
  return split !== null && readSteerAnswer(text.slice(0, split.answerEnd))?.quiet === true;
}

/** Only quiet answers: any typed word beside them makes the steer an ordinary one. */
export function isWorkbenchQuietAnswerInput(input: readonly UserInput[]) {
  const visible = stripWorkbenchActivatedSkillsInput(input);
  const answers = readWorkbenchSteerAnswers(visible);
  return answers.length > 0 && answers.every(answer => answer.quiet) && stripWorkbenchQuestionnaireResponseInput(visible).length === 0;
}

function isWorkbenchQuestionnaireResponseText(text: string) {
  const reaction = WORKBENCH_REACTION_RESPONSE_TAG_WRAPPER.read(text);
  if (reaction) return LegacyReactionAnswerBodySchema.safeParse(parseBody(reaction.body)).success;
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

/** A reaction-only answer queued for the next input lets the user resume whatever state the thread finished in. */
export function isWorkbenchThreadRecoveryEligible(
  thread: Pick<ThreadPayload, "turns">,
  lifecycle: WorkbenchThreadLifecycle | null,
  input: { hasPendingUserInput: boolean; hasQueuedAnswer?: boolean; controlsMode?: "comment" | "thread" },
) {
  return (input.controlsMode ?? "thread") === "thread"
    && !input.hasPendingUserInput
    && getCurrentInProgressTurn(thread) === null
    && Boolean(
      (lifecycle?.kind === "needsAttention"
        && (lifecycle.reason === "noActiveTurn" || lifecycle.reason === "interrupted" || lifecycle.reason === "providerFailed"))
      || lifecycle?.kind === "stopped"
      || (input.hasQueuedAnswer && lifecycle !== null && lifecycle.kind !== "working"),
    );
}
