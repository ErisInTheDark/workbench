/*
 * Exports:
 * - default ThreadFeedbackCommandItem: a wb feedback call as a card: "Reported", its category, title and importance on the
 *   line, opening into the stored report with the stats view's actions for it: archive, resolve and address in a new thread, or
 *   address here while Shift is held (both in the address button's right-click or hold menu); reopen once resolved or archived.
 *   Its line and address button drag the report onto threads.
 */
"use client";

import { useContext, useState, type ComponentProps } from "react";

import type { WorkbenchThreadAddressedFeedback } from "workbench-shared/workbench/thread/thread-addressed-feedback";
import { WORKBENCH_REFERENCE_DROP_TARGET_IDS } from "../../../workbench/layout/workbench-drag";
import type { WorkbenchFeedbackOperation } from "../../../workbench/thread/thread-command-matchers";
import ContextMenuCapability from "../ContextMenuCapability";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import Draggable from "../drag/Draggable";
import PrimaryButton from "../../ui/PrimaryButton";
import { tooltip } from "../../ui/tooltip-attributes";
import { WorkbenchFeedbackAddressingContext } from "../address-feedback-context";
import { FEEDBACK_TEXT_TONE_CLASS_NAME } from "../feedback-presentation";
import useStats from "../stats/use-stats";
import type { StatsFeedbackReportSnapshot } from "../stats/WorkbenchStatsStore";
import { workbenchFeedbackState } from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { setFeedbackReportsState } from "../stats/workspaces/feedback-report-mutations";
import { feedbackAuthorProjectId, feedbackOwnerProjectId, feedbackReference } from "../stats/workspaces/stats-feedback-presentation";
import {
  WorkbenchFeedbackImportance,
  WorkbenchFeedbackReportBody,
  WorkbenchFeedbackReportDisplay,
  WorkbenchFeedbackReportSkeleton,
} from "../stats/workspaces/WorkbenchStatsFeedbackReport";
import WorkbenchStatsFeedbackStateButtons from "../stats/workspaces/WorkbenchStatsFeedbackStateButtons";
import WorkbenchStatsFeedbackTag from "../stats/workspaces/WorkbenchStatsFeedbackTag";
import { useNonTextInputShiftKey } from "../use-non-text-input-shift-key";
import WorkbenchWorkspaceContext from "../WorkbenchWorkspaceContext";
import { BotIcon, MegaphoneIcon } from "../workbench-icons";
import { stepLabel, stepLabels } from "./thread-step";
import ThreadCard from "./ThreadCard";

type Ready = Extract<StatsFeedbackReportSnapshot, { status: "ready" }>;

interface ReportSource {
  feedbackId: number | null;
  threadId: string;
}

/** The stored report the call filed; one lease per report however many parts of the card read it. */
function useStoredReport({ feedbackId, threadId }: ReportSource) {
  return useStats.feedbackReport(feedbackId === null ? null : { feedbackId, threadId });
}

const LABELS = stepLabels("Reporting", "Reported", "Failed to report");

/** An open stored report drags onto sidebar threads and create-new-thread like any feedback reference. */
function feedbackDrag(reference: WorkbenchThreadAddressedFeedback): Omit<ComponentProps<typeof Draggable>, "children"> {
  return { dropTargetIds: WORKBENCH_REFERENCE_DROP_TARGET_IDS, label: reference.title, payload: { reference, type: "reference" } };
}

/** The stats view's actions for one report, in its order. */
function ReportActions({ modelName, report }: { modelName: string | null; report: Ready }) {
  const workspace = useContext(WorkbenchWorkspaceContext);
  const addressing = useContext(WorkbenchFeedbackAddressingContext);
  const { projectName } = useStats();
  const shiftHeld = useNonTextInputShiftKey();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const { daemonId, item } = report;
  const stored = [{ daemonId, id: item.id }];
  const act = async (action: () => Promise<void> | void, fallback: string) => {
    setBusy(true);
    setError("");
    try {
      await action();
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : fallback);
    } finally {
      setBusy(false);
    }
  };
  const reference = () => feedbackReference(item, { daemonId, modelName, projectName: projectName(feedbackAuthorProjectId(item), daemonId) });
  const newThreadProjectId = feedbackOwnerProjectId(item, report.workbenchProjectId);
  const inNewThread = !shiftHeld || !addressing.here;
  const addressBlocked = inNewThread
    ? !addressing.inNewThread ? "Open Workbench to address feedback in a new thread." : !newThreadProjectId ? "Workbench's project is not open here." : null
    : null;
  const addressInNewThread = () => void act(() => addressing.inNewThread?.(newThreadProjectId!, [reference()]),
    "Unable to address the feedback.");
  const addressHere = () => void act(() => addressing.here?.(reference()), "Unable to address the feedback.");
  // Shift picks "here" on a keyboard; the button's menu offers both, which is touch's only way to the other.
  const addressMenu: WorkbenchContextMenuDefinition | null = !busy && addressing.here && addressing.inNewThread && newThreadProjectId ? {
    id: `feedback-address:${item.id}`,
    label: "Address feedback",
    items: [
      { id: "new-thread", icon: <BotIcon size={16} />, label: "Address in new thread", onSelect: addressInNewThread },
      { id: "here", icon: <BotIcon size={16} />, label: "Address here", onSelect: addressHere },
    ],
  } : null;
  const address = (
    <span className="inline-flex" {...tooltip(addressBlocked)}>
      <ContextMenuCapability menu={addressMenu}>
        <Draggable {...feedbackDrag(reference())} disabled={workbenchFeedbackState(item) !== "open"}>
          {(drag) => (
            <PrimaryButton
              {...drag}
              disabled={busy || addressBlocked !== null}
              onClick={inNewThread ? addressInNewThread : addressHere}
              shape="compact"
            >
              <BotIcon className="mr-1.5" size={14} />{inNewThread ? "Address in new thread" : "Address here"}
            </PrimaryButton>
          )}
        </Draggable>
      </ContextMenuCapability>
    </span>
  );
  return (
    <>
      {error ? <span className="min-w-0 truncate text-danger" role="alert">{error}</span> : null}
      <WorkbenchStatsFeedbackStateButtons
        disabled={busy || !workspace}
        onSet={(state) => {
          if (workspace) void act(() => setFeedbackReportsState(workspace, stored, state), `Unable to mark the feedback ${state}.`);
        }}
        state={workbenchFeedbackState(item)}
      >
        {address}
      </WorkbenchStatsFeedbackStateButtons>
    </>
  );
}

/** Mounts only once the card opens. */
function ReportContent({ operation, outcome, projectId, source }: {
  operation: WorkbenchFeedbackOperation;
  outcome: "completed" | "inProgress";
  projectId: string | null;
  source: ReportSource;
}) {
  const report = useStoredReport(source);
  const ready = report?.status === "ready" ? report : null;
  const modelName = useStats.modelNames(ready?.item.harness ? [ready.item.harness] : []);
  if (ready) {
    const name = modelName(ready.item.harness, ready.item.model);
    return (
      <WorkbenchFeedbackReportBody
        actions={<ReportActions modelName={name} report={ready} />}
        clamp={false}
        heading={false}
        item={ready.item}
        modelName={name}
        showThread={false}
      />
    );
  }
  // A call still running has no stored report yet; one that finished without an id, or whose report is gone, shows what it filed.
  if (outcome === "inProgress" || report?.status === "loading") return <WorkbenchFeedbackReportSkeleton />;
  const note = report?.status === "deleted" ? "This report has since been deleted."
    : report?.status === "failed" ? `The stored report is unavailable: ${report.failure}` : null;
  return (
    <>
      <WorkbenchFeedbackReportDisplay
        category={operation.category}
        clamp={false}
        heading={false}
        projectId={projectId}
        report={operation.report}
        title={operation.title}
      />
      {note ? <p className="m-0 mt-1 text-[0.72rem] text-fg/muted">{note}</p> : null}
    </>
  );
}

export default function ThreadFeedbackCommandItem({
  defaultOpen = false,
  durationMs,
  feedbackId,
  operation,
  outcome,
  projectId = null,
  threadId,
}: {
  defaultOpen?: boolean;
  durationMs: number | null;
  /** The stored report's id from the call's acknowledgement; null until the call completes. */
  feedbackId: number | null;
  operation: WorkbenchFeedbackOperation;
  outcome: "completed" | "inProgress";
  projectId?: string | null;
  threadId: string;
}) {
  const source = { feedbackId, threadId };
  const report = useStoredReport(source);
  const ready = report?.status === "ready" ? report : null;
  const stored = ready?.item ?? null;
  const { projectName } = useStats();
  const modelName = useStats.modelNames(stored?.harness ? [stored.harness] : []);
  return (
    <ThreadCard
      defaultOpen={defaultOpen}
      icon={<MegaphoneIcon size={16} />}
      iconClassName={FEEDBACK_TEXT_TONE_CLASS_NAME}
      label={stepLabel(LABELS, outcome)}
      lineDrag={ready && workbenchFeedbackState(ready.item) === "open" ? feedbackDrag(feedbackReference(ready.item, {
        daemonId: ready.daemonId,
        modelName: modelName(ready.item.harness, ready.item.model),
        projectName: projectName(feedbackAuthorProjectId(ready.item), ready.daemonId),
      })) : undefined}
      meta={[stored ? <WorkbenchFeedbackImportance item={stored} key="importance" /> : null]}
      progress={{ durationMs, state: outcome }}
      subject={(
        <>
          <WorkbenchStatsFeedbackTag category={operation.category} size="compact" />
          <span className="min-w-0 truncate font-semibold text-text">{stored?.title ?? operation.title}</span>
        </>
      )}
    >
      <ReportContent operation={operation} outcome={outcome} projectId={projectId} source={source} />
    </ThreadCard>
  );
}
