/*
 * Exports:
 * - default WorkbenchThreadEntryBadge: show ordered questionnaire, draft, draft file, held agent message, required-todo, feedback, proposal, live-claim, and saved-stash indicators; each eases in and out, and its monospace count ticks when it changes.
 * - heldAgentMessageLabel: name a thread's count of agent messages waiting for the user.
 */
"use client";

import { useRef, type ComponentType } from "react";
import {
  presenceHiddenClassName, presenceMotionClassName, presenceShownClassName,
} from "../../tailwind/enter-motion-classes";
import TickText from "../ui/TickText";
import {
  ArchiveIcon, ClipboardListIcon, ComposerDraftIcon, GitArcProposalIcon, MegaphoneIcon, MessageCircleMoreIcon,
  MessageCircleQuestionMarkIcon, PaperclipIcon, PennantIcon, type IconProps,
} from "./workbench-icons";
import { FEEDBACK_TEXT_TONE_CLASS_NAME } from "./feedback-presentation";
import { getWorkbenchThreadStatusClassName } from "./workbench-thread-status-colors";

export function heldAgentMessageLabel(count: number) {
  return `${count} waiting agent ${count === 1 ? "message" : "messages"}`;
}

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

/**
 * One indicator, kept mounted so it can ease out. While it leaves it keeps showing its last count rather than zero.
 * `count` null shows the icon alone.
 */
function Indicator({ className = "", count, Icon, label, role }: {
  className?: string;
  count: number | null;
  Icon: ComponentType<IconProps>;
  label: (count: number) => string;
  role: string;
}) {
  const shown = count === null || count > 0;
  const last = useRef(count ?? 0);
  if (count) last.current = count;
  return (
    <span
      aria-label={shown ? label(last.current) : undefined}
      className={`
        items-center gap-0.5 ${presenceMotionClassName} ${className}
        ${shown ? `inline-flex ${presenceShownClassName}` : presenceHiddenClassName}
      `}
      data-role={shown ? role : undefined}
      data-shown={shown}
    >
      <Icon size={16} />
      {count === null ? null : <TickText className="font-mono" text={String(last.current)} />}
    </span>
  );
}

export default function WorkbenchThreadEntryBadge({
  claimedCount,
  draftFileCount = 0,
  feedbackCount = 0,
  hasComposerDraft,
  heldAgentMessageCount = 0,
  proposalCount = 0,
  questionnaireCount = 0,
  stashedCount,
  requiredTodoCount = 0,
}: {
  /** Active claims, including any rolled up from subagents. */
  claimedCount: number;
  /** Non-image files waiting in the thread's unsent draft; images keep their own title glyph. */
  draftFileCount?: number;
  /** Addressed feedback shown only when the parent row's lifecycle makes cleanup relevant. */
  feedbackCount?: number;
  hasComposerDraft: boolean;
  /** Agent messages waiting for the user's next turn instead of compacting the thread. */
  heldAgentMessageCount?: number;
  /** Lifecycle proposals, including proposals grouped into sealed stack layers. */
  proposalCount?: number;
  /** Questionnaires waiting on the user: background ones plus any the agent blocks on. */
  questionnaireCount?: number;
  stashedCount: number;
  /** Required follow-up todos the thread still holds; optional ones stay in the thread's own panel. */
  requiredTodoCount?: number;
}) {
  return (
    // Hidden while nothing shows, so it adds no gap; its display lingers while the last indicator eases out.
    <span className="hidden items-center gap-1.5 has-[>[data-shown=true]]:inline-flex [transition:display_var(--transition-duration-surface)_allow-discrete]">
      <Indicator className={getWorkbenchThreadStatusClassName("asking")} count={questionnaireCount} Icon={MessageCircleQuestionMarkIcon}
        label={count => plural(count, "questionnaire", "questionnaires")} role="thread-questionnaires" />
      <Indicator count={hasComposerDraft ? null : 0} Icon={ComposerDraftIcon} label={() => "Unsent draft"} role="thread-composer-draft" />
      <Indicator count={draftFileCount} Icon={PaperclipIcon} label={count => plural(count, "attached file", "attached files")} role="thread-draft-files" />
      <Indicator count={heldAgentMessageCount} Icon={MessageCircleMoreIcon} label={heldAgentMessageLabel} role="thread-held-agent-messages" />
      <Indicator count={requiredTodoCount} Icon={ClipboardListIcon} label={count => `${plural(count, "required todo", "required todos")}`} role="thread-todos" />
      <Indicator className={FEEDBACK_TEXT_TONE_CLASS_NAME} count={feedbackCount} Icon={MegaphoneIcon}
        label={count => plural(count, "addressed feedback report", "addressed feedback reports")} role="thread-feedback" />
      <Indicator count={proposalCount} Icon={GitArcProposalIcon} label={count => plural(count, "proposal", "proposals")} role="thread-git-proposal" />
      <Indicator count={claimedCount} Icon={PennantIcon} label={count => plural(count, "claimed file", "claimed files")} role="thread-file-claim" />
      <Indicator count={stashedCount} Icon={ArchiveIcon} label={count => plural(count, "stashed file", "stashed files")} role="thread-file-stash" />
    </span>
  );
}
