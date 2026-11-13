"use client";

/*
 * Exports:
 * - default WorkbenchStatsFeedbackSelectionBar: sticky summary of selected feedback with archive, resolve and address for open reports, or
 *   reopen for resolved and archived ones.
 */
import type { WorkbenchFeedbackCategory, WorkbenchFeedbackState } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import PrimaryButton from "../../../ui/PrimaryButton";
import WorkbenchStatsFeedbackStateButtons from "./WorkbenchStatsFeedbackStateButtons";
import WorkbenchStatsFeedbackTag from "./WorkbenchStatsFeedbackTag";
import WorkbenchStickyCard from "../../WorkbenchStickyCard";
import Tooltip from "../../../ui/Tooltip";
import { BotIcon } from "../../workbench-icons";

export default function WorkbenchStatsFeedbackSelectionBar({ addressBlocked, busy, error, onAddress, onSetState, selection, status }: {
  /** Why the selection cannot be addressed, or null when it can. */
  addressBlocked: string | null;
  busy: boolean;
  error: string;
  onAddress: () => void;
  onSetState: (state: WorkbenchFeedbackState) => void;
  /** Null when nothing is selected; the card then closes while still showing the last selection. */
  selection: { counts: readonly { category: WorkbenchFeedbackCategory; count: number }[]; total: number } | null;
  /** The listed reports' state, which the selection shares. */
  status: WorkbenchFeedbackState;
}) {
  const address = (
    <span className="inline-flex">
      <PrimaryButton shape="compact" disabled={busy || addressBlocked !== null} onClick={onAddress}>
        <BotIcon className="mr-1.5" size={14} />Address
      </PrimaryButton>
    </span>
  );
  return (
    <WorkbenchStickyCard className="sticky bottom-3 z-20 [--hue-chroma:60%]" label="Selected feedback" open={selection !== null}>
      <div className="flex min-w-0 flex-wrap items-center gap-2 pl-1.5">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="mr-1 text-[0.82rem] font-semibold text-text">{selection?.total} selected</span>
          {selection?.counts.map(({ category, count }) => <WorkbenchStatsFeedbackTag category={category} count={count} key={category} />)}
        </div>
        <WorkbenchStatsFeedbackStateButtons disabled={busy} onSet={onSetState} state={status}>
          {addressBlocked ? <Tooltip content={addressBlocked} placement="top">{address}</Tooltip> : address}
        </WorkbenchStatsFeedbackStateButtons>
      </div>
      {error ? <p className="m-0 mt-1.5 pl-1.5 text-[0.74rem] text-danger">{error}</p> : null}
    </WorkbenchStickyCard>
  );
}
