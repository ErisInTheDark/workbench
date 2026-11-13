"use client";

/*
 * Exports:
 * - default WorkbenchStatsFeedbackStateButtons: the state actions for open feedback (archive, resolve, then any extra actions) or closed
 *   feedback (reopen), shared by the stats view's selection bar and a thread's feedback card.
 */
import type { ReactNode } from "react";
import type { WorkbenchFeedbackState } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import PrimaryButton from "../../../ui/PrimaryButton";
import { ArchiveIcon, CheckIcon, Undo2Icon } from "../../workbench-icons";

export default function WorkbenchStatsFeedbackStateButtons({ children, disabled, onSet, state }: {
  /** Further actions open feedback offers, after resolving. */
  children?: ReactNode;
  disabled: boolean;
  onSet: (state: WorkbenchFeedbackState) => void;
  state: WorkbenchFeedbackState;
}) {
  if (state !== "open") {
    return (
      <PrimaryButton shape="compact" disabled={disabled} onClick={() => onSet("open")}>
        <Undo2Icon className="mr-1.5" size={14} />Reopen
      </PrimaryButton>
    );
  }
  return (
    <>
      <PrimaryButton shape="compact" disabled={disabled} onClick={() => onSet("archived")}>
        <ArchiveIcon className="mr-1.5" size={14} />Archive
      </PrimaryButton>
      <PrimaryButton shape="compact" disabled={disabled} onClick={() => onSet("resolved")}>
        <CheckIcon className="mr-1.5" size={14} />Resolve
      </PrimaryButton>
      {children}
    </>
  );
}
