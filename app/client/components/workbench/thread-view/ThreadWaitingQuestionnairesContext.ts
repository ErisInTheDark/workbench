/*
 * Exports:
 * - ThreadWaitingQuestionnaires: the shown thread's waiting questionnaires: the questions panel's, the one the reader pinned into
 *   the composer, and pinning and unpinning.
 * - useThreadWaitingQuestionnairesOwner: bind them once for a thread view; a pin lasts until unpinned, answered, or another view's thread.
 * - useThreadWaitingQuestionnaires: read them below that view; none outside one.
 * - default ThreadWaitingQuestionnairesContext: carry them from the view to its status row and composer.
 */
"use client";

import { createContext, useCallback, useContext, useMemo, useState } from "react";

import useComposer from "../use-composer";
import { useThread } from "../use-thread";
import type { ThreadWaitingQuestionnaire } from "./ThreadQuestionnairePanel";
import { splitPinnedQuestionnaire } from "./waiting-questionnaires";

export interface ThreadWaitingQuestionnaires {
  panel: readonly ThreadWaitingQuestionnaire[];
  pinned: ThreadWaitingQuestionnaire | null;
  pin(key: string): void;
  unpin(): void;
}

const none: ThreadWaitingQuestionnaires = { panel: [], pinned: null, pin: () => {}, unpin: () => {} };
const ThreadWaitingQuestionnairesContext = createContext<ThreadWaitingQuestionnaires>(none);

/** `thread` is the view's `useThread` for `threadId`. */
export function useThreadWaitingQuestionnairesOwner(threadId: string, thread: ReturnType<typeof useThread>): ThreadWaitingQuestionnaires {
  const items = useComposer.waitingQuestionnaires(threadId, thread);
  const hasPending = useThread.questionnaire(thread.store).pending !== null;
  const [pin, setPin] = useState<{ threadId: string; key: string } | null>(null);
  const pinnedKey = pin?.threadId === threadId ? pin.key : null;
  const pinKey = useCallback((key: string) => setPin({ threadId, key }), [threadId]);
  const unpin = useCallback(() => setPin(null), []);
  return useMemo(() => ({ ...splitPinnedQuestionnaire(items, pinnedKey, hasPending), pin: pinKey, unpin }),
    [hasPending, items, pinKey, pinnedKey, unpin]);
}

export function useThreadWaitingQuestionnaires() {
  return useContext(ThreadWaitingQuestionnairesContext);
}

export default ThreadWaitingQuestionnairesContext;
