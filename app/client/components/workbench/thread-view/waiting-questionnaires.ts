/*
 * Exports:
 * - hasTypedQuestionnaireAnswer: whether a questionnaire draft holds words or attachments worth keeping, not option picks alone.
 * - KeptQuestionnaire: a cancelled background questionnaire the app keeps for what the user wrote in it.
 * - sortWaitingQuestionnaires: split a thread's background questionnaires and all its questionnaire drafts into open ones, kept
 *   ones and drafts left with nothing worth keeping.
 * - PENDING_QUESTIONNAIRE_PAGE/composerQuestionnairePages: the composer's questionnaire pages in order and the one it shows.
 * - latestAgentMessageItemId: the agent's newest words, where a questionnaire it waits on was asked.
 * - hasQueuedQuietAnswer: whether a reaction-picks-only answer waits for the thread's next input.
 * - keptQuestionnaireMessage: the message sending a kept questionnaire's answer quotes each question it answers.
 * - questionnaireTodo: the todo a waiting questionnaire becomes, with what was written in it.
 */
import type { WorkbenchQuestionnaireDraft, WorkbenchUserInputRequest, WorkbenchUserInputResponse } from "workbench-shared/types";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import { WorkbenchReactions } from "workbench-shared/workbench/thread/thread-reactions";
import { WORKBENCH_THREAD_TODO_MAX_LENGTH } from "workbench-shared/workbench/thread/thread-todo";
import { isWorkbenchQuietAnswerInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import { isWorkbenchPendingSteerUserMessage } from "workbench-shared/workbench/thread/thread-steer-history";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";

type DraftValues = Pick<WorkbenchQuestionnaireDraft, "attachments" | "customValues">;

export function hasTypedQuestionnaireAnswer(draft: DraftValues) {
  return draft.attachments.length > 0 || Object.values(draft.customValues).some(value => value.trim());
}

export interface KeptQuestionnaire {
  requestKey: string;
  request: WorkbenchUserInputRequest;
  askedAfterItemId: string | null;
  draft: WorkbenchQuestionnaireDraft;
}

/**
 * While the daemon still has a draft's questionnaire, or it is the thread's pending one, or its answer is on its way, the draft is
 * left alone. Afterwards a draft carrying its questions is kept only for typed words or attachments; a blocking questionnaire's
 * draft carries none, so it can never show again and is stale.
 */
export function sortWaitingQuestionnaires({ background, drafts, pendingRequestKey, submitted }: {
  background: readonly WorkbenchBackgroundQuestionnaire[];
  drafts: readonly { requestKey: string; value: WorkbenchQuestionnaireDraft }[];
  pendingRequestKey: string | null;
  /** Answered from the panel; their drafts clear once the answer is on its way. */
  submitted: ReadonlySet<string>;
}) {
  const asked = new Set(background.map(({ requestKey }) => requestKey));
  const kept: KeptQuestionnaire[] = [];
  const stale: string[] = [];
  for (const { requestKey, value } of drafts) {
    const source = value.source;
    if (asked.has(requestKey) || requestKey === pendingRequestKey || submitted.has(requestKey)) continue;
    if (!source || !hasTypedQuestionnaireAnswer(value)) {
      stale.push(requestKey);
      continue;
    }
    // A kept draft stores only its questions' options, and a reaction question's are exactly the reaction set.
    const questions = source.questions.map(question => ({ ...question, reaction: WorkbenchReactions.areOptions(question.options) }));
    kept.push({
      requestKey, draft: value, askedAfterItemId: source.askedAfterItemId,
      request: buildWorkbenchQuestionnaireRequest({ id: requestKey, questions, waiting: false }),
    });
  }
  return {
    // Only the pending questionnaire moves to the composer; a wait that failed to take hold leaves its row open here.
    open: background.filter(({ requestKey }) => requestKey !== pendingRequestKey),
    kept,
    stale,
  };
}

/** The composer page of the questionnaire or approval the agent waits on; background and kept pages go by request key. */
export const PENDING_QUESTIONNAIRE_PAGE = "pending";

/**
 * The composer's pages, the one the agent waits on first, and the page it shows: the reader's choice while it lasts, else the first.
 * A question the agent starts waiting on is chosen for the reader where it appears.
 */
export function composerQuestionnairePages(input: { hasPending: boolean; itemKeys: readonly string[]; chosenPage: string | null }) {
  const pages = [...input.hasPending ? [PENDING_QUESTIONNAIRE_PAGE] : [], ...input.itemKeys];
  const shown = pages.find(page => page === input.chosenPage) ?? pages[0] ?? null;
  return { pages, shown, index: shown === null ? -1 : pages.indexOf(shown) };
}

/** The agent's newest words, which a questionnaire it waits on was asked after; null before it said any. */
export function latestAgentMessageItemId(turns: readonly { items: readonly { type: string; id: string }[] }[]) {
  for (const turn of [...turns].reverse()) {
    const item = turn.items.findLast(({ type }) => type === "agentMessage");
    if (item) return item.id;
  }
  return null;
}

/** A reaction-picks-only answer waits, undelivered, for the thread's next input. */
export function hasQueuedQuietAnswer(turns: readonly { items: readonly ThreadItem[] }[]) {
  return turns.some(turn => turn.items.some(item => item.type === "userMessage"
    && isWorkbenchPendingSteerUserMessage(item) && isWorkbenchQuietAnswerInput(item.content)));
}

function answersOf(request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse) {
  return request.questions.flatMap(question => {
    const answers = response.answers[question.id]?.answers.filter(answer => answer.trim()) ?? [];
    return answers.length ? [{ question: question.question, answer: answers.join(", ") }] : [];
  });
}

export function keptQuestionnaireMessage(request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse) {
  const quote = (text: string) => text.split("\n").map(line => `> ${line}`.trimEnd()).join("\n");
  return answersOf(request, response).map(({ question, answer }) => `${quote(question)}\n\n${answer}`).join("\n\n");
}

/** `Title — context`, as todos are written: every question, followed by whatever answer was written to it. */
export function questionnaireTodo(request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse) {
  const answered = new Map(answersOf(request, response).map(({ question, answer }) => [question, answer]));
  const context = request.questions.map(({ question }) => [question, answered.get(question)].filter(Boolean).join(" ")).join("\n");
  return `${request.title.split("\n")[0]!.trim() || "Questionnaire"} — ${context}`.slice(0, WORKBENCH_THREAD_TODO_MAX_LENGTH);
}
