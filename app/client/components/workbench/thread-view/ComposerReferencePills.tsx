/*
 * Exports:
 * - default ComposerReferencePills: render composer references (todos, feedback, update issues) as toned pills whose tooltip shows the
 *   reference itself, each draggable onto other threads; with `lines`, diff lines being picked (dashed, pressed to keep)
 *   and kept line picks, which drag into text as file links.
 * - ComposerLineChips: the picked and kept diff lines a composer offers, with their actions.
 */
"use client";

import { composerReferenceKey, type ComposerReference } from "workbench-shared/workbench/thread/composer-reference";
import { WorkbenchFeedbackReportDisplay } from "../stats/workspaces/WorkbenchStatsFeedbackReport";
import WorkbenchPill from "../WorkbenchPill";
import MarkdownRender from "../../ui/MarkdownRender";
import { BugIcon, MegaphoneIcon, SquareCodeIcon } from "../workbench-icons";
import Draggable from "../drag/Draggable";
import { WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID } from "../../../workbench/layout/workbench-drag";
import { FileLineRanges } from "../../../workbench/file/file-line-ranges";
import ThreadReferenceDraggable from "./ThreadReferenceDraggable";
import ThreadTodoPill from "./ThreadTodoPill";
import { FEEDBACK_REFERENCE_TONE_CLASS_NAME } from "../feedback-presentation";

/** Hue utilities are listed whole so Tailwind can see them. */
const TONES: Record<Exclude<ComposerReference["kind"], "todo">, string> = {
  feedback: FEEDBACK_REFERENCE_TONE_CLASS_NAME,
  updateIssue: "bg-hue-55/16 text-hue-55",
};

function ReferencePill({ onRemove, reference }: { onRemove?: () => void; reference: ComposerReference }) {
  switch (reference.kind) {
    case "todo":
      return (
        <ThreadTodoPill
          id={reference.id}
          onRemove={onRemove}
          removeLabel={`Remove todo ${reference.id}`}
          required={reference.required}
          text={reference.text}
        />
      );
    case "feedback":
      return (
        <WorkbenchPill
          className={TONES.feedback}
          icon={<MegaphoneIcon size={12} />}
          onRemove={onRemove}
          removeLabel={`Remove feedback "${reference.title}"`}
          tooltip={(
            <div className="max-h-[min(24rem,60vh)] w-max max-w-[min(32rem,80vw)] overflow-auto text-[0.84rem] text-text">
              <WorkbenchFeedbackReportDisplay category={reference.category} clamp={false} report={reference.report} title={reference.title} />
            </div>
          )}
        >
          {reference.title}
        </WorkbenchPill>
      );
    case "updateIssue":
      return (
        <WorkbenchPill
          className={TONES.updateIssue}
          icon={<BugIcon size={12} />}
          onRemove={onRemove}
          removeLabel="Remove update issue"
          tooltip={(
            <div className="max-h-[min(24rem,60vh)] w-max max-w-[min(32rem,80vw)] overflow-auto text-[0.84rem] text-text">
              <MarkdownRender markdown={reference.text} />
            </div>
          )}
        >
          Update issue
        </WorkbenchPill>
      );
  }
}

export interface ComposerLineChips {
  /** Lines being picked right now, one per file, drawn dashed; pressing one keeps it so more can be picked. */
  pending: readonly FileLineRanges[];
  saved: readonly FileLineRanges[];
  onSave(lines: FileLineRanges): void;
  onClearPending(lines: FileLineRanges): void;
  onRemove(lines: FileLineRanges): void;
}

function LineChips({ lines }: { lines: ComposerLineChips }) {
  return <>
    {lines.saved.map(saved => (
      <li className="flex max-w-full" key={FileLineRanges.key(saved)}>
        <Draggable
          dropTargetIds={[WORKBENCH_COMPOSER_TEXT_DROP_TARGET_ID]}
          label={FileLineRanges.text(saved)}
          payload={{ lines: saved, type: "file-lines" }}
        >
          <WorkbenchPill
            className="cursor-grab bg-fg/8 text-text active:cursor-grabbing"
            icon={<SquareCodeIcon size={12} />}
            onRemove={() => lines.onRemove(saved)}
            removeLabel={`Remove ${FileLineRanges.label(saved)}`}
          >
            {FileLineRanges.label(saved)}
          </WorkbenchPill>
        </Draggable>
      </li>
    ))}
    {lines.pending.map(pending => (
      <li className="flex max-w-full" key={`pending:${pending.path}`}>
        <WorkbenchPill
          className="border border-dashed border-fg/30 text-text hover:bg-fg/6"
          icon={<SquareCodeIcon size={12} />}
          label={`Keep ${FileLineRanges.label(pending)} and pick more`}
          onClick={() => lines.onSave(pending)}
          onRemove={() => lines.onClearPending(pending)}
          removeLabel="Clear picked lines"
        >
          {FileLineRanges.label(pending)}
        </WorkbenchPill>
      </li>
    ))}
  </>;
}

export default function ComposerReferencePills({ className = "", lines, onRemove, references }: {
  className?: string;
  /** Lines picked in diffs, offered beside the references. */
  lines?: ComposerLineChips;
  /** Present in the composer; the transcript shows references read-only. */
  onRemove?: (reference: ComposerReference) => void;
  references: readonly ComposerReference[];
}) {
  if (!references.length && !lines?.pending.length && !lines?.saved.length) return null;
  return (
    <ul aria-label="Attached references" className={`m-0 flex list-none flex-wrap items-center gap-1 p-0 ${className}`}>
      {references.map((reference) => (
        <li className="flex max-w-full" key={composerReferenceKey(reference)}>
          <ThreadReferenceDraggable reference={reference}>
            <ReferencePill onRemove={onRemove ? () => onRemove(reference) : undefined} reference={reference} />
          </ThreadReferenceDraggable>
        </li>
      ))}
      {lines ? <LineChips lines={lines} /> : null}
    </ul>
  );
}
