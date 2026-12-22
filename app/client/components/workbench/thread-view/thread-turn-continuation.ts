/*
 * Exports:
 * - continuesPreviousTurn: whether a turn's opening segment carries on the turn drawn above it, so no turn divider separates them.
 */
import { isWorkbenchQuestionnaireResponseInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import {
  isWorkbenchCompactionContinueInput, isWorkbenchCompactionRequestInput,
} from "workbench-shared/workbench/thread/thread-compaction-handoff";
import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import { foldsCompactionWork } from "./thread-render-blocks";

interface TurnSegment {
  items: readonly WorkbenchProjectedTranscriptItem[];
}

/**
 * Answers, compaction work and the turn continuing after a compaction all carry on the turn before them. A Workbench
 * compaction ends its turn only for the fresh session, which may open on messages queued meanwhile instead of a resume.
 */
export function continuesPreviousTurn(opening: TurnSegment, previous: TurnSegment | null) {
  if (previous?.items.some((item) => item.type === "contextCompaction" && foldsCompactionWork(item))) return true;
  return opening.items.some((item) => item.type === "userMessage" && (
    isWorkbenchQuestionnaireResponseInput(item.content)
    || isWorkbenchCompactionRequestInput(item.content)
    || isWorkbenchCompactionContinueInput(item.content)
  ));
}
