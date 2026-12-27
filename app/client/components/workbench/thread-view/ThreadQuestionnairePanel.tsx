/*
 * Exports:
 * - ThreadWaitingQuestionnaire: one questionnaire waiting on the user, how the agent stands to it, where it was asked, and its draft
 *   and answer intents.
 * - ThreadWaitingQuestionnaireForm: one waiting questionnaire's live form, with todo left of submit and dismiss right of it.
 * - ThreadQuestionnairePageLabel/ThreadQuestionnairePager: the composer's pages (message box, then questionnaires) as arrows round a
 *   picker whose list dots the page the agent is stopped on and strikes through kept ones.
 * - ThreadQuestionnaireWaitingBadge: the sidebar footer's corner dot, marking the question the agent is stopped on.
 * - ThreadQuestionnaireWaitingTooltip: hover naming what waits.
 * - ThreadQuestionnaireHeaderActions: lay buttons on a questionnaire title's first line.
 */
"use client";

import type { ReactNode } from "react";
import type {
  WorkbenchQuestionnaireDraft, WorkbenchSubmitUserInputRequestOptions, WorkbenchUserInputRequest, WorkbenchUserInputResponse,
} from "workbench-shared/types";
import type { ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import type { InlineMentionHighlightSources } from "../../../workbench/thread/inline-mention-highlights";
import IconButton from "../../ui/IconButton";
import PressDragMenu from "../../ui/PressDragMenu";
import PrimaryButton from "../../ui/PrimaryButton";
import StateTooltip from "../../ui/StateTooltip";
import WorkbenchCornerBadge from "../sidebar/WorkbenchCornerBadge";
import { tooltip } from "../../ui/tooltip-attributes";
import {
  ChevronLeftIcon, ChevronRightIcon, ClipboardListIcon, MessageSquareIcon, XIcon,
} from "../workbench-icons";
import { getWorkbenchThreadStatusClassName } from "../workbench-thread-status-colors";
import type { DraftUpdate } from "./DraftSessionController";
import ThreadUserInputRequest, { type ThreadUserInputRequestFiles } from "./ThreadUserInputRequest";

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
  onDraftChange: (update: DraftUpdate<WorkbenchQuestionnaireDraft>) => Promise<WorkbenchQuestionnaireDraft> | WorkbenchQuestionnaireDraft;
  onDraftClear: () => Promise<void> | void;
  onSubmit: (
    response: WorkbenchUserInputResponse,
    options: Pick<WorkbenchSubmitUserInputRequestOptions, "activatedSkillPaths" | "skipAutoCompact" | "expectAutoCompact" | "supplementalInput">,
  ) => Promise<void>;
  /** Throws the questionnaire away unanswered, with what was written in it. */
  onDismiss?: () => void;
  /** Keeps the questionnaire, with what was written in it, as a thread todo and removes it. */
  onConvertToTodo?: () => void;
}

/**
 * One waiting questionnaire's live form: turning it into a todo sits left of submit (it sends the answer somewhere else), and
 * dismissing it takes the composer's stop slot at the far right, which a page the agent is not stopped on leaves empty.
 */
export function ThreadWaitingQuestionnaireForm({
  autoCompactCause, contentClassName, files, headerActions, highlightSources, item, onCompactSendHoldChange, presentation, spellCheck,
  submitTarget,
}: {
  autoCompactCause: ThreadAutoCompactCause | null;
  contentClassName?: string;
  files?: ThreadUserInputRequestFiles;
  /** The page's own header buttons, such as its jump back; laid out with the form's own. */
  headerActions?: ReactNode;
  highlightSources?: InlineMentionHighlightSources;
  item: ThreadWaitingQuestionnaire;
  onCompactSendHoldChange?: (holding: boolean) => void;
  presentation: "compact" | "full";
  spellCheck: boolean;
  submitTarget?: HTMLElement | null;
}) {
  const todoLabel = item.state === "kept" ? "Turn what you wrote into a todo" : "Turn into a todo";
  const { onConvertToTodo, onDismiss } = item;
  return (
    <ThreadUserInputRequest
      autoCompactCause={autoCompactCause}
      cancelled={item.state === "kept"}
      contentClassName={contentClassName}
      draft={item.draft}
      files={files}
      headerActions={headerActions}
      highlightSources={highlightSources}
      mode="live"
      onDraftChange={item.onDraftChange}
      onCompactSendHoldChange={onCompactSendHoldChange}
      onDraftClear={item.onDraftClear}
      onSubmit={item.onSubmit}
      presentation={presentation}
      request={item.request}
      spellCheck={spellCheck}
      submitTarget={submitTarget}
      submitActions={{
        before: onConvertToTodo ? (
          <PrimaryButton aria-label={todoLabel} onClick={onConvertToTodo} shape="circle" {...tooltip(todoLabel)}>
            <ClipboardListIcon size={20} />
          </PrimaryButton>
        ) : null,
        after: onDismiss ? (
          <PrimaryButton aria-label="Dismiss question" onClick={onDismiss} shape="circle" {...tooltip("Dismiss question")}>
            <XIcon size={20} />
          </PrimaryButton>
        ) : null,
      }}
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

const MESSAGE_PAGE = "message";

/**
 * The composer's pages, the message box (page 0) and then each waiting questionnaire, as one `‹ 2 / 4 ›` control: the arrows
 * step through every page round the picker, disabling at either end, and the picker lists them like the composer's agent and
 * model pickers. The list dots the page the agent is stopped on, which the page itself marks with the composer's
 * needs-attention frame, and strikes a kept one through like a cancelled questionnaire.
 */
export function ThreadQuestionnairePager({ atMessage, onMessage, onPage, pages, shown }: {
  atMessage: boolean;
  onMessage: () => void;
  onPage: (page: string) => void;
  pages: readonly ThreadQuestionnairePageLabel[];
  shown: string | null;
}) {
  if (!pages.length) return null;
  const stops = [MESSAGE_PAGE, ...pages.map(({ page }) => page)];
  const index = atMessage ? 0 : Math.max(1, stops.indexOf(shown ?? MESSAGE_PAGE));
  const go = (stop: string) => stop === MESSAGE_PAGE ? onMessage() : onPage(stop);
  const arrow = (offset: number, label: string, icon: ReactNode) => {
    const stop = stops[index + offset];
    return (
      <IconButton disabled={!stop} display="hover-border" label={label} onClick={() => { if (stop) go(stop); }} size="small">
        {icon}
      </IconButton>
    );
  };
  return (
    <span className="flex min-w-0 items-center">
      {arrow(-1, "Previous page", <ChevronLeftIcon size={16} />)}
      <PressDragMenu
        align="start"
        items={[
          {
            id: MESSAGE_PAGE,
            checked: atMessage,
            content: <span className="flex min-w-0 items-center gap-2"><MessageSquareIcon size={14} />Message</span>,
          },
          ...pages.map(item => ({
            id: item.page,
            checked: !atMessage && item.page === shown,
            content: (
              <span className="flex min-w-0 items-center gap-2">
                {item.blocking ? <WaitingDot /> : null}
                <span className={`truncate ${item.kept ? "text-fg/muted line-through" : ""}`}>{item.label}</span>
              </span>
            ),
          })),
        ]}
        label="Composer pages"
        onSelect={go}
        tooltip={null}
      >
        <span className="text-[0.82em] font-medium tabular-nums">{index} / {pages.length}</span>
      </PressDragMenu>
      {arrow(1, "Next page", <ChevronRightIcon size={16} />)}
    </span>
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
