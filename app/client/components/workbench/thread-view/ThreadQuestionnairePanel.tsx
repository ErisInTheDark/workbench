/*
 * Exports:
 * - ThreadWaitingQuestionnaire: one questionnaire waiting on the user, how the agent stands to it, where it was asked, and its draft
 *   and answer intents.
 * - ThreadWaitingQuestionnaireForm: one waiting questionnaire's live form, with a kept one's todo and dismiss actions.
 * - ThreadQuestionnairePageLabel/ThreadQuestionnairePageMenu: the composer's questionnaire pages, listed behind a picker that
 *   dots the page the agent is stopped on and strikes through kept ones.
 * - ThreadQuestionnaireWaitingBadge: the sidebar footer's corner dot, marking the question the agent is stopped on.
 * - ThreadQuestionnaireWaitingTooltip: hover naming what waits.
 * - ThreadQuestionnaireHeaderActions: lay buttons on a questionnaire title's first line.
 */
"use client";

import type { ReactNode } from "react";
import type {
  WorkbenchQuestionnaireDraft, WorkbenchSubmitUserInputRequestOptions, WorkbenchUserInputRequest, WorkbenchUserInputResponse,
} from "workbench-shared/types";
import type { InlineMentionHighlightSources } from "../../../workbench/thread/inline-mention-highlights";
import PressDragMenu from "../../ui/PressDragMenu";
import PrimaryButton from "../../ui/PrimaryButton";
import StateTooltip from "../../ui/StateTooltip";
import WorkbenchCornerBadge from "../sidebar/WorkbenchCornerBadge";
import { tooltip } from "../../ui/tooltip-attributes";
import { ChevronDownIcon, ClipboardListIcon, XIcon } from "../workbench-icons";
import { getWorkbenchThreadStatusClassName } from "../workbench-thread-status-colors";
import type { DraftUpdate } from "./DraftSessionController";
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

/** One composer page as its navigation names it: `blocking` marks the one the agent waits on, `kept` one it cancelled. */
export interface ThreadQuestionnairePageLabel {
  page: string;
  label: string;
  blocking: boolean;
  kept: boolean;
}

/** The colour the sidebar gives a thread that needs the user now. */
const WAITING_CLASS_NAME = getWorkbenchThreadStatusClassName("needs-attention-active");

/** The toggle's corner dot on its own, in the thread attention colour, marking the question the agent is stopped on. */
function WaitingDot() {
  return <span aria-label="The agent is waiting on this" className={`size-2 shrink-0 rounded-full bg-current ${WAITING_CLASS_NAME}`} role="img" />;
}

/**
 * The pages as a list behind a "2 / 4" picker, the way the composer's agent and model pickers list their choices; the
 * blocking page carries the waiting dot, a kept one reads struck through like a cancelled questionnaire.
 */
export function ThreadQuestionnairePageMenu({ onPage, pages, shown }: {
  onPage(page: string): void;
  pages: readonly ThreadQuestionnairePageLabel[];
  shown: string | null;
}) {
  if (pages.length < 2) return null;
  const index = Math.max(0, pages.findIndex(({ page }) => page === shown));
  return (
    <PressDragMenu
      align="start"
      items={pages.map(item => ({
        id: item.page,
        checked: item.page === shown,
        content: (
          <span className="flex min-w-0 items-center gap-2">
            {item.blocking ? <WaitingDot /> : null}
            <span className={`truncate ${item.kept ? "text-fg/muted line-through" : ""}`}>{item.label}</span>
          </span>
        ),
      }))}
      label="Waiting questions"
      onSelect={onPage}
      tooltip={null}
    >
      <span className="inline-flex items-center gap-1 text-[0.82em] font-medium tabular-nums">
        {pages[index]?.blocking ? <WaitingDot /> : null}
        {index + 1} / {pages.length}
      </span>
      <ChevronDownIcon size={14} />
    </PressDragMenu>
  );
}

/** The sidebar footer's corner dot ("something here for you") on a glyph, in the thread attention colour. */
export function ThreadQuestionnaireWaitingBadge({ children, shown }: { children: ReactNode; shown: boolean }) {
  return (
    <WorkbenchCornerBadge
      badge={<span className={`size-full rounded-full bg-current ${WAITING_CLASS_NAME}`} />}
      icon={children}
      shown={shown}
    />
  );
}

/** Hover for whatever signals the waiting question, worded like the sidebar threads tab's, with every page listed. */
export function ThreadQuestionnaireWaitingTooltip({ pages }: { pages: readonly ThreadQuestionnairePageLabel[] }) {
  return (
    <StateTooltip states={[{ icon: <WaitingDot />, label: "The agent is waiting on you" }]} title="Questions">
      <ul className="m-0 flex list-none flex-col gap-0.5 p-0 text-[0.78rem] text-fg/muted">
        {pages.map(({ label, page }) => <li className="truncate" key={page}>{label}</li>)}
      </ul>
    </StateTooltip>
  );
}

/** Header actions sit on the title's first line without growing the header: 2rem buttons against a 1.02em x 1.35 title line. */
export function ThreadQuestionnaireHeaderActions({ children }: { children: ReactNode }) {
  return <span className="-my-[calc((2rem_-_1.377em)/2)] flex shrink-0 items-center gap-1">{children}</span>;
}
