/*
 * Exports:
 * - ThreadWaitingQuestionnaire: one questionnaire waiting on the user, how the agent stands to it, where it was asked, and its draft
 *   and answer intents.
 * - ThreadWaitingQuestionnaireForm: one waiting questionnaire's live form, with a kept one's todo and dismiss actions; shared by the panel and the composer.
 * - default ThreadQuestionnairePanel: the status row's questions panel: every waiting questionnaire answerable in any order
 *   through the real form, one page at a time, each with a jump to where it was asked that can pin it into the composer;
 *   hidden pages stay mounted so typing survives a switch.
 */
"use client";

import { useState, type ReactNode } from "react";
import type {
  WorkbenchQuestionnaireDraft, WorkbenchSubmitUserInputRequestOptions, WorkbenchUserInputRequest, WorkbenchUserInputResponse,
} from "workbench-shared/types";
import type { InlineMentionHighlightSources } from "../../../workbench/thread/inline-mention-highlights";
import IconButton from "../../ui/IconButton";
import PrimaryButton from "../../ui/PrimaryButton";
import { tooltip } from "../../ui/tooltip-attributes";
import { ChevronLeftIcon, ChevronRightIcon, ClipboardListIcon, XIcon } from "../workbench-icons";
import type { DraftUpdate } from "./DraftSessionController";
import ThreadQuestionnaireJumpButton from "./ThreadQuestionnaireJumpButton";
import ThreadUserInputRequest from "./ThreadUserInputRequest";

export interface ThreadWaitingQuestionnaire {
  key: string;
  request: WorkbenchUserInputRequest;
  /**
   * `background`: the agent keeps working meanwhile. `kept`: it cancelled the question, which stays for the answer the user
   * was writing; that answer is sent as a message.
   */
  state: "background" | "kept";
  /** Where the agent asked it; null when there is nothing to jump to. */
  askedAfterItemId: string | null;
  draft: WorkbenchQuestionnaireDraft | null;
  onDraftChange(update: DraftUpdate<WorkbenchQuestionnaireDraft>): Promise<WorkbenchQuestionnaireDraft> | WorkbenchQuestionnaireDraft;
  onDraftClear(): Promise<void> | void;
  onSubmit(
    response: WorkbenchUserInputResponse,
    options: Pick<WorkbenchSubmitUserInputRequestOptions, "activatedSkillPaths" | "skipAutoCompact" | "expectAutoCompact" | "supplementalInput">,
  ): Promise<void>;
  /** Throws a kept questionnaire away, with what was written in it. */
  onDismiss?(): void;
  /** Saves what was written in a kept questionnaire as a thread todo and removes the questionnaire. */
  onConvertToTodo?(): void;
}

/** One waiting questionnaire's live form; a kept one adds turning what was written into a todo, or throwing it away. */
export function ThreadWaitingQuestionnaireForm({
  contentClassName, headerActions, highlightSources, item, presentation, spellCheck, submitTarget,
}: {
  contentClassName?: string;
  headerActions?: ReactNode;
  highlightSources?: InlineMentionHighlightSources;
  item: ThreadWaitingQuestionnaire;
  presentation: "compact" | "full";
  spellCheck: boolean;
  submitTarget?: HTMLElement | null;
}) {
  return (
    <ThreadUserInputRequest
      cancelled={item.state === "kept"}
      contentClassName={contentClassName}
      draft={item.draft}
      headerActions={headerActions}
      highlightSources={highlightSources}
      mode="live"
      onDraftChange={item.onDraftChange}
      onDraftClear={item.onDraftClear}
      onSubmit={item.onSubmit}
      presentation={presentation}
      request={item.request}
      spellCheck={spellCheck}
      submitTarget={submitTarget}
      submitActions={item.onDismiss || item.onConvertToTodo ? (
        // The same round buttons, in the same order, as an approval's approve, always and deny.
        <>
          {item.onConvertToTodo ? (
            <PrimaryButton aria-label="Turn what you wrote into a todo" onClick={item.onConvertToTodo} shape="circle"
              {...tooltip("Turn what you wrote into a todo")}>
              <ClipboardListIcon size={20} />
            </PrimaryButton>
          ) : null}
          {item.onDismiss ? (
            <PrimaryButton aria-label="Dismiss question" onClick={item.onDismiss} shape="circle" {...tooltip("Dismiss question")}>
              <XIcon size={20} />
            </PrimaryButton>
          ) : null}
        </>
      ) : undefined}
    />
  );
}

export default function ThreadQuestionnairePanel({ highlightSources, items, onPin, spellCheck }: {
  highlightSources?: InlineMentionHighlightSources;
  items: readonly ThreadWaitingQuestionnaire[];
  /** Jumping to where a question was asked also pins it into the composer. */
  onPin?(key: string): void;
  spellCheck: boolean;
}) {
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const selectedIndex = Math.max(0, items.findIndex(({ key }) => key === selectedKey));
  const page = (offset: number) => setSelectedKey(items[selectedIndex + offset]?.key ?? null);
  const pager = items.length > 1 ? (
    <span className="flex shrink-0 items-center whitespace-nowrap">
      <IconButton disabled={selectedIndex === 0} display="hover-border" label="Previous question" onClick={() => page(-1)} size="small">
        <ChevronLeftIcon size={16} />
      </IconButton>
      <span className="px-0.5 text-[0.76em] font-medium tabular-nums text-fg/muted">{selectedIndex + 1} / {items.length}</span>
      <IconButton
        disabled={selectedIndex === items.length - 1} display="hover-border" label="Next question" onClick={() => page(1)} size="small"
      >
        <ChevronRightIcon size={16} />
      </IconButton>
    </span>
  ) : null;
  const headerActions = (item: ThreadWaitingQuestionnaire) => item.askedAfterItemId || pager ? (
    // Header actions sit on the title's first line without growing the header: 2rem buttons against a 1.02em x 1.35 title line.
    <span className="-my-[calc((2rem_-_1.377em)/2)] flex shrink-0 items-center gap-1">
      {item.askedAfterItemId ? (
        <ThreadQuestionnaireJumpButton itemId={item.askedAfterItemId} onJump={onPin ? () => onPin(item.key) : undefined} />
      ) : null}
      {pager}
    </span>
  ) : undefined;

  return (
    <div data-thread-questionnaires="true">
      {items.map((item, index) => (
        <div className="px-3 py-2.5" hidden={index !== selectedIndex} key={item.key}>
          <ThreadWaitingQuestionnaireForm
            headerActions={headerActions(item)}
            highlightSources={highlightSources}
            item={item}
            presentation="compact"
            spellCheck={spellCheck}
          />
        </div>
      ))}
    </div>
  );
}
