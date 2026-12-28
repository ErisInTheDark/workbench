/*
 * Exports:
 * - ThreadWaitingQuestionnaires: the shown thread's waiting questionnaires, the composer page the reader chose, the page the composer
 *   shows, the transcript item that page was asked after, and answered background questionnaires still on their way to the agent.
 * - useThreadWaitingQuestionnairesOwner: bind them once for a thread view; a choice lasts until another view's thread.
 * - useThreadWaitingQuestionnaires: read them below that view; none outside one.
 * - default ThreadWaitingQuestionnairesContext: carry them from the view to its composer and transcript.
 */
"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";

import useComposer from "../use-composer";
import { useThread } from "../use-thread";
import { useTranscript } from "../use-transcript";
import type { ThreadWaitingQuestionnaire } from "./ThreadQuestionnairePanel";
import { PENDING_QUESTIONNAIRE_PAGE, latestAgentMessageItemId } from "./waiting-questionnaires";

export interface ThreadWaitingQuestionnaires {
  /** Background questionnaires and kept drafts, in page order after the pending one. */
  items: readonly ThreadWaitingQuestionnaire[];
  /** The page the reader last picked; the composer falls back when it is gone. */
  chosenPage: string | null;
  choosePage(page: string): void;
  /** The composer reports the page it shows, or null while it shows the message. */
  showPage(page: string | null): void;
  /** Where the shown page was asked, which the transcript marks; null when nothing is shown or known. */
  leadItemId: string | null;
  /** Answered background questionnaires by id, whose answer the held steer carrying it shows until delivery. */
  deliveringAnswers: ReadonlyMap<number, WorkbenchBackgroundQuestionnaire>;
}

const NO_DELIVERING_ANSWERS: ReadonlyMap<number, WorkbenchBackgroundQuestionnaire> = new Map();
const none: ThreadWaitingQuestionnaires = {
  items: [], chosenPage: null, choosePage: () => {}, showPage: () => {}, leadItemId: null, deliveringAnswers: NO_DELIVERING_ANSWERS,
};
const ThreadWaitingQuestionnairesContext = createContext<ThreadWaitingQuestionnaires>(none);

/** `thread` is the view's `useThread` for `threadId`. */
export function useThreadWaitingQuestionnairesOwner(threadId: string, thread: ReturnType<typeof useThread>): ThreadWaitingQuestionnaires {
  const items = useComposer.waitingQuestionnaires(threadId, thread);
  const pending = useThread.questionnaire(thread.store).pending;
  const { turns } = useTranscript.turns(thread.store);
  const [chosen, setChosen] = useState<{ threadId: string; page: string } | null>(null);
  const [shown, setShown] = useState<{ threadId: string; page: string } | null>(null);
  const chosenPage = chosen?.threadId === threadId ? chosen.page : null;
  const shownPage = shown?.threadId === threadId ? shown.page : null;
  const choosePage = useCallback((page: string) => setChosen({ threadId, page }), [threadId]);
  const showPage = useCallback((page: string | null) => setShown(page === null ? null : { threadId, page }), [threadId]);
  // A waited background questionnaire was asked further up; any other pending one was asked after the agent's latest words.
  const pendingLead = !pending ? null
    : thread.head?.backgroundQuestionnaires?.find(({ requestKey }) => requestKey === pending.requestKey)?.askedAfterItemId
      ?? latestAgentMessageItemId(turns);
  const leadItemId = shownPage === PENDING_QUESTIONNAIRE_PAGE ? pendingLead
    : items.find(({ key }) => key === shownPage)?.askedAfterItemId ?? null;
  const delivering = thread.head?.deliveringAnswers;
  const deliveringAnswers = useMemo(
    () => delivering?.length ? new Map(delivering.map(questionnaire => [questionnaire.id, questionnaire])) : NO_DELIVERING_ANSWERS,
    [delivering],
  );
  return useMemo(() => ({ items, chosenPage, choosePage, showPage, leadItemId, deliveringAnswers }),
    [choosePage, chosenPage, deliveringAnswers, items, leadItemId, showPage]);
}

export function useThreadWaitingQuestionnaires() {
  return useContext(ThreadWaitingQuestionnairesContext);
}

export default ThreadWaitingQuestionnairesContext;
