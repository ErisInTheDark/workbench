/*
 * Exports:
 * - THREAD_ROW_INDICATORS: every row indicator in display order: id, icon, tone, name and accessible count label (shared thread-status words).
 * - ThreadRowIndicatorId: one indicator's id: a thread detail other than the activity time.
 * - default WorkbenchThreadEntryBadge: show ordered questionnaire, draft, draft file, held agent message, required-todo, feedback, proposal, live-claim, and saved-stash indicators, leaving out hidden ones; each eases in and out, and its monospace count ticks when it changes.
 */
"use client";

import { useRef, type ComponentType } from "react";
import {
  presenceHiddenClassName, presenceMotionClassName, presenceShownClassName,
} from "../../tailwind/enter-motion-classes";
import type { ThreadDetailId } from "workbench-shared/workbench/settings/thread-details";
import { threadRowCountLabel } from "workbench-shared/workbench/thread/thread-status";
import TickText from "../ui/TickText";
import {
  ArchiveIcon, ClipboardListIcon, ComposerDraftIcon, GitArcProposalIcon, MegaphoneIcon, MessageCircleMoreIcon,
  MessageCircleQuestionMarkIcon, PaperclipIcon, PennantIcon, type IconProps,
} from "./workbench-icons";
import { FEEDBACK_TEXT_TONE_CLASS_NAME } from "./feedback-presentation";
import { getWorkbenchThreadStatusClassName } from "./workbench-thread-status-colors";

const counted = (id: Exclude<ThreadDetailId, "time">) => (count: number) => threadRowCountLabel(id, count);

export const THREAD_ROW_INDICATORS = [
  {
    id: "questionnaires", name: "Questionnaires", Icon: MessageCircleQuestionMarkIcon, className: getWorkbenchThreadStatusClassName("asking"),
    label: counted("questionnaires"), role: "thread-questionnaires",
  },
  { id: "draft", name: "Unsent draft", Icon: ComposerDraftIcon, className: "", label: () => "Unsent draft", role: "thread-composer-draft" },
  { id: "draftFiles", name: "Attached files", Icon: PaperclipIcon, className: "", label: counted("draftFiles"), role: "thread-draft-files" },
  {
    id: "heldAgentMessages", name: "Agent messages", Icon: MessageCircleMoreIcon, className: "", label: counted("heldAgentMessages"),
    role: "thread-held-agent-messages",
  },
  { id: "todos", name: "Required todos", Icon: ClipboardListIcon, className: "", label: counted("todos"), role: "thread-todos" },
  {
    id: "feedback", name: "Feedback", Icon: MegaphoneIcon, className: FEEDBACK_TEXT_TONE_CLASS_NAME, label: counted("feedback"),
    role: "thread-feedback",
  },
  { id: "proposals", name: "Proposals", Icon: GitArcProposalIcon, className: "", label: counted("proposals"), role: "thread-git-proposal" },
  { id: "claims", name: "Claimed files", Icon: PennantIcon, className: "", label: counted("claims"), role: "thread-file-claim" },
  { id: "stash", name: "Stashed files", Icon: ArchiveIcon, className: "", label: counted("stash"), role: "thread-file-stash" },
] as const satisfies readonly {
  id: Exclude<ThreadDetailId, "time">; name: string; Icon: ComponentType<IconProps>; className: string; label: (count: number) => string; role: string;
}[];

export type ThreadRowIndicatorId = typeof THREAD_ROW_INDICATORS[number]["id"];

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
      {count === null ? null : <TickText className="font-numeric"text={String(last.current)} />}
    </span>
  );
}

export default function WorkbenchThreadEntryBadge({
  claimedCount,
  draftFileCount = 0,
  feedbackCount = 0,
  hasComposerDraft,
  heldAgentMessageCount = 0,
  hidden,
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
  /** Details the user chose not to see; hidden indicators ease out like empty ones. */
  hidden?: ReadonlySet<ThreadDetailId>;
  /** Lifecycle proposals, including proposals grouped into sealed stack layers. */
  proposalCount?: number;
  /** Background questionnaires waiting on the user; a blocking one shows in the row's status instead. */
  questionnaireCount?: number;
  stashedCount: number;
  /** Required follow-up todos the thread still holds; optional ones stay in the thread's own panel. */
  requiredTodoCount?: number;
}) {
  const counts: Record<ThreadRowIndicatorId, number | null> = {
    questionnaires: questionnaireCount,
    draft: hasComposerDraft ? null : 0,
    draftFiles: draftFileCount,
    heldAgentMessages: heldAgentMessageCount,
    todos: requiredTodoCount,
    feedback: feedbackCount,
    proposals: proposalCount,
    claims: claimedCount,
    stash: stashedCount,
  };
  return (
    // Hidden while nothing shows, so it adds no gap; its display lingers while the last indicator eases out.
    <span className="hidden items-center gap-1.5 has-[>[data-shown=true]]:inline-flex [transition:display_var(--transition-duration-surface)_allow-discrete]">
      {THREAD_ROW_INDICATORS.map(({ className, Icon, id, label, role }) => (
        <Indicator className={className} count={hidden?.has(id) ? 0 : counts[id]} Icon={Icon} key={id} label={label} role={role} />
      ))}
    </span>
  );
}
