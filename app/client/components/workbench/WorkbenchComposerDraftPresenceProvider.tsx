/*
 * Exports:
 * - default WorkbenchComposerDraftPresenceProvider: derive sidebar composer-draft presence and attached file counts from durable client state.
 * - useWorkbenchComposerDraftPresence: report whether one project-qualified thread has unsent composer content, and how many non-image files it holds.
 */
"use client";

import { createContext, useContext, useMemo, type ReactNode } from "react";

import { attachmentLabel } from "../../workbench/thread/composer-attachments";
import { useWorkbenchClientState } from "./workbench-client-state-context";

type ComposerDraftPresence = ReadonlyMap<string, ReadonlyMap<string, number>>;

const emptyComposerDraftPresence: ComposerDraftPresence = new Map();
const WorkbenchComposerDraftPresenceContext = createContext(emptyComposerDraftPresence);
const absentDraft = { fileCount: 0, hasComposerDraft: false } as const;

export default function WorkbenchComposerDraftPresenceProvider({ children }: { children: ReactNode }) {
  // Only which threads have content and how many files counts, so typing in a draft that already has some changes nothing here.
  const drafted = useWorkbenchClientState(state => state.records.flatMap(record => record.kind === "composerDraft"
    && record.daemonRegistrationId === state.daemonRegistrationId
    && (record.value.text.trim() || record.value.attachments.length)
    ? [[record.projectId, record.threadId, record.value.attachments.filter(item => attachmentLabel(item) !== null).length] as const]
    : []));
  const presence = useMemo(() => {
    const nextPresence = new Map<string, Map<string, number>>();
    for (const [projectId, threadId, fileCount] of drafted) {
      const threads = nextPresence.get(projectId) ?? new Map<string, number>();
      threads.set(threadId, fileCount);
      nextPresence.set(projectId, threads);
    }
    return nextPresence;
  }, [drafted]);

  return (
    <WorkbenchComposerDraftPresenceContext.Provider value={presence}>
      {children}
    </WorkbenchComposerDraftPresenceContext.Provider>
  );
}

export function useWorkbenchComposerDraftPresence(projectId: string, threadId: string | null) {
  const presence = useContext(WorkbenchComposerDraftPresenceContext);
  const fileCount = threadId ? presence.get(projectId)?.get(threadId) : undefined;
  return fileCount === undefined ? absentDraft : { fileCount, hasComposerDraft: true };
}
