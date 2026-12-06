/*
 * Exports:
 * - hasTypedQuestionnaireAnswer: whether a questionnaire draft holds words or attachments worth keeping, not option picks alone.
 * - KeptQuestionnaire: a cancelled background questionnaire the app keeps for what the user wrote in it.
 * - sortWaitingQuestionnaires: split a thread's background questionnaires and status-row drafts into open ones, kept ones and
 *   drafts left with nothing worth keeping.
 * - splitPinnedQuestionnaire: split waiting questionnaires into the questions panel's and the one pinned into the composer.
 * - keptQuestionnaireMessage: the message sending a kept questionnaire's answer quotes each question it answers.
 * - keptQuestionnaireTodo: the todo a kept questionnaire's answer becomes.
 */
import type { WorkbenchQuestionnaireDraft, WorkbenchUserInputRequest, WorkbenchUserInputResponse } from "workbench-shared/types";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import { WORKBENCH_THREAD_TODO_MAX_LENGTH } from "workbench-shared/workbench/thread/thread-todo";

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
 * A draft carrying its questions outlives the questionnaire it answers. While the daemon still has that questionnaire, or it is
 * the thread's pending one, or its answer is on its way, it is open; afterwards it is kept only for typed words or attachments.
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
    if (!source || asked.has(requestKey) || requestKey === pendingRequestKey || submitted.has(requestKey)) continue;
    if (!hasTypedQuestionnaireAnswer(value)) {
      stale.push(requestKey);
      continue;
    }
    kept.push({
      requestKey, draft: value, askedAfterItemId: source.askedAfterItemId,
      request: buildWorkbenchQuestionnaireRequest({ id: requestKey, questions: source.questions }),
    });
  }
  return {
    // Only the pending questionnaire moves to the composer; a wait that failed to take hold leaves its row open here.
    open: background.filter(({ requestKey }) => requestKey !== pendingRequestKey),
    kept,
    stale,
  };
}

/**
 * The reader pinned `pinnedKey` into the composer: it leaves the questions panel, so one form edits its draft. A pending
 * questionnaire owns the composer, leaving the pin in the panel; a pin whose question is gone (answered, or now the pending
 * one) is nothing.
 */
export function splitPinnedQuestionnaire<Item extends { key: string }>(
  items: readonly Item[], pinnedKey: string | null, hasPendingQuestionnaire: boolean,
): { panel: readonly Item[]; pinned: Item | null } {
  const pinned = hasPendingQuestionnaire ? null : items.find(({ key }) => key === pinnedKey) ?? null;
  return { panel: pinned ? items.filter(item => item !== pinned) : items, pinned };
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

/** `Title — context`, as todos are written. */
export function keptQuestionnaireTodo(request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse) {
  const context = answersOf(request, response).map(({ question, answer }) => `${question} ${answer}`).join("\n");
  return `${request.title.split("\n")[0]!.trim() || "Questionnaire"} — ${context || "no answer"}`.slice(0, WORKBENCH_THREAD_TODO_MAX_LENGTH);
}
