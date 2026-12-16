/*
 * Exports:
 * - default ThreadDelegatedActionRecord: what a personal agent did to this thread for the user, with the agent named under it:
 *   a status or lifecycle change as a step in the language of an agent's own status update (the thread menu's icon, the outcome
 *   in its status colour); an accepted or rescinded proposal as a Git arc card opening onto the proposal.
 */
"use client";

import { readDelegatedProposalSubject, type DelegatedAction, type ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import type { DelegatedManageOperation } from "workbench-shared/workbench/thread/thread-grants";
import { useProject } from "../use-projects";
import { useTranscript } from "../use-transcript";
import { lifecycleControl, THREAD_CONCLUDE_CONTROLS, THREAD_STATUS_CONTROLS } from "../thread-lifecycle-controls";
import { getNeedsAttentionThreadStatusTone, getWorkbenchThreadStatusClassName, type WorkbenchThreadStatusTone } from "../workbench-thread-status-colors";
import GitArcIcon from "./GitArcIcon";
import ThreadCard from "./ThreadCard";
import ThreadCheckpointCommitController from "./ThreadCheckpointCommitController";
import ThreadDelegateAttribution from "./ThreadDelegateAttribution";
import ThreadStepRow from "./ThreadStepRow";

/** What the thread became, in the words its own menu and status line use, with the menu control that does it. */
const OPERATIONS: Record<DelegatedManageOperation, { outcome: string; control: ReturnType<typeof lifecycleControl> }> = {
  done: { outcome: "Marked completed", control: lifecycleControl(THREAD_STATUS_CONTROLS, "completed") },
  "needs-attention": { outcome: "Marked needs attention", control: lifecycleControl(THREAD_STATUS_CONTROLS, "needs-attention") },
  stop: { outcome: "Stopped", control: lifecycleControl(THREAD_STATUS_CONTROLS, "stopped") },
  settle: { outcome: "Settled", control: lifecycleControl(THREAD_CONCLUDE_CONTROLS, "settle") },
  archive: { outcome: "Archived", control: lifecycleControl(THREAD_CONCLUDE_CONTROLS, "archive") },
  restore: { outcome: "Restored", control: lifecycleControl(THREAD_CONCLUDE_CONTROLS, "restore") },
};
/** The status colour a change carries where the thread's status shows; concluding carries none. */
const TONES: Partial<Record<DelegatedManageOperation, WorkbenchThreadStatusTone>> = {
  "needs-attention": getNeedsAttentionThreadStatusTone(true), done: "completed", stop: "stopped",
};

/** The agent named under a step or card, level with its words rather than its icon (a card's words sit past its inset). */
function Byline({ card = false, delegate, startedAt }: { card?: boolean; delegate: ThreadDelegate; startedAt: number | null }) {
  return (
    <div className={`-mt-0.5 ${card ? "pl-[2.125rem]" : "pl-6"}`}>
      <ThreadDelegateAttribution align="left" delegate={delegate} timestampSeconds={startedAt} />
    </div>
  );
}

function ManageRecord({ delegate, operation, startedAt }: { delegate: ThreadDelegate; operation: DelegatedManageOperation; startedAt: number | null }) {
  const { control, outcome } = OPERATIONS[operation];
  const tone = TONES[operation];
  const toneClass = tone ? getWorkbenchThreadStatusClassName(tone) : "text-fg/muted";
  return (
    <div className="flex flex-col">
      <ThreadStepRow icon={control.icon} iconClassName={toneClass}
        summary={<span className={`font-semibold ${tone ? toneClass : "text-text"}`}>{outcome}</span>} />
      <Byline delegate={delegate} startedAt={startedAt} />
    </div>
  );
}

function ProposalRecord({ action, delegate, itemId, startedAt }: {
  action: DelegatedAction & { kind: "accept" | "rescind" }; delegate: ThreadDelegate; itemId: string; startedAt: number | null;
}) {
  const project = useProject.contextual();
  const transcript = useTranscript();
  const { proposalId, committedSha } = readDelegatedProposalSubject(action.subject);
  const accepted = action.kind === "accept";
  // As a Git arc card names what it did to a proposal, opening onto the proposal itself.
  return (
    <div className="flex flex-col">
      <ThreadCard icon={<GitArcIcon action={accepted ? "propose" : "rescind"} size={16} />} label={accepted ? "Committed" : "Rescinded"}
        meta={committedSha ? [<span className="font-mono text-[0.86em] text-fg/muted" key="sha">{committedSha.slice(0, 8)}</span>] : undefined}
        subject={action.text}>
        <ThreadCheckpointCommitController cwd={project?.cwd ?? null} expanded intent={null} proposalId={proposalId}
          sourceItemId={`delegated:${itemId}`} summary={{ title: action.text, description: "", committedSha, mode: "commit", totals: null }}
          threadId={transcript.threadId} />
      </ThreadCard>
      <Byline card delegate={delegate} startedAt={startedAt} />
    </div>
  );
}

export default function ThreadDelegatedActionRecord({ action, delegate, itemId, startedAt }: {
  action: DelegatedAction;
  delegate: ThreadDelegate;
  itemId: string;
  startedAt: number | null;
}) {
  if (action.kind === "answer") return null;
  if (action.kind === "accept" || action.kind === "rescind") {
    return <ProposalRecord action={{ ...action, kind: action.kind }} delegate={delegate} itemId={itemId} startedAt={startedAt} />;
  }
  return <ManageRecord delegate={delegate} operation={action.kind} startedAt={startedAt} />;
}
