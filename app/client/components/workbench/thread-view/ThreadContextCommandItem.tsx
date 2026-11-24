/*
 * Exports:
 * - default ThreadContextCommandItem: a Thread Recall command or context alias as one step line (its recall glyph, summary,
 *   exit and duration) that opens into the recalled records, hydrating a deferred output body on open.
 * - ThreadContextCommandSource: transport-neutral Thread Recall lifecycle data, its item, how to read its output, and its structured result.
 */
"use client";

import type { ReactNode } from "react";

import type { ThreadRecallResult } from "workbench-shared/workbench/thread/thread-recall-result";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import ContextualProjectProvider from "../ContextualProjectProvider";
import { useProject } from "../use-projects";
import { useTranscript } from "../use-transcript";
import {
  summarizeWorkbenchThreadRecallOutput,
  summarizeWorkbenchThreadRecallResult,
  type WorkbenchThreadRecallOutputRecord,
} from "../../../workbench/thread/thread-recall-output";
import {
  getThreadCommandOutcomeDisplay,
  getWorkbenchThreadRecallSummaryDisplay,
  type ThreadCommandExecutionOutcome,
  type WorkbenchThreadRecallOperation,
} from "../../../workbench/thread/thread-command-matchers";
import {
  BookBookmarkDashedIcon,
  BookBookmarkIcon,
  BookDashedIcon,
  BookIcon,
  BookSearchDashedIcon,
  BookSearchIcon,
} from "../workbench-icons";
import ThreadStepRow from "./ThreadStepRow";
import ThreadDeferredBodyAlert from "./ThreadDeferredBodyAlert";
import ThreadPreviewFrame from "./ThreadPreviewFrame";
import ThreadRecallOutput from "./ThreadRecallOutput";
import ThreadSummaryText from "./ThreadSummaryText";
import { ThreadCommandSummary } from "./thread-view-primitives";

type RecordRenderer = (record: WorkbenchThreadRecallOutputRecord, index: number) => ReactNode;

export interface ThreadContextCommandSource<Item extends ThreadItem> {
  cwd: string;
  durationMs: number | null;
  exitCode: number | null;
  item: Item;
  outcome: ThreadCommandExecutionOutcome;
  /** Reads an item's output; a deferred body reads empty until the step opens and hydrates it. */
  output: (item: Item) => string;
  /** The call's structured result, which ships even when its output is deferred; null falls back to parsing the output. */
  result: ThreadRecallResult | null;
}

function ThreadRecallIcon({
  empty,
  operation,
}: {
  empty: boolean;
  operation: WorkbenchThreadRecallOperation;
}) {
  const Icon = operation.action === "search"
    ? empty ? BookSearchDashedIcon : BookSearchIcon
    : operation.action === "expand"
      ? empty ? BookBookmarkDashedIcon : BookBookmarkIcon
      : empty ? BookDashedIcon : BookIcon;
  return <Icon size={16} />;
}

/** Mounts only when the step opens: mounting is what loads a deferred body. */
function ThreadContextCommandBody<Item extends ThreadItem>({
  renderRecord,
  source,
}: {
  renderRecord: RecordRenderer;
  source: ThreadContextCommandSource<Item>;
}) {
  const project = useProject.contextual();
  const body = useTranscript.item(source.item);
  const markdown = body.status === "ready" ? source.output(body.item).trim() : "";
  return (
    <ThreadPreviewFrame
      backgroundClassName="before:bg-[linear-gradient(to_right,transparent,#8882_10%,#8882_90%,transparent)]"
      contentClassName="mb-8 px-4 py-8"
      edgeBleed="wide"
      edgeOffset="none"
      mode="panel"
    >
      {markdown ? (
        <ContextualProjectProvider cwd={project?.cwd ?? source.cwd}>
          <ThreadRecallOutput markdown={markdown} renderRecord={renderRecord} />
        </ContextualProjectProvider>
      ) : body.status === "loading" ? (
        <p className="m-0 text-[0.92em] leading-[1.6] text-fg/muted">Loading recalled records…</p>
      ) : body.status === "ready" ? (
        <p className="m-0 text-[0.92em] leading-[1.6] text-fg/muted">No Thread Recall output captured.</p>
      ) : (
        <ThreadDeferredBodyAlert body={body} noun="Thread Recall output" />
      )}
    </ThreadPreviewFrame>
  );
}

export default function ThreadContextCommandItem<Item extends ThreadItem> ({
  activeStartedAtMs,
  defaultOpen = false,
  operation,
  source,
  renderRecord,
}: {
  activeStartedAtMs?: number | null;
  defaultOpen?: boolean;
  operation: WorkbenchThreadRecallOperation;
  source: ThreadContextCommandSource<Item>;
  renderRecord: RecordRenderer;
}) {
  const outputSummary = source.result
    ? summarizeWorkbenchThreadRecallResult(source.result)
    : summarizeWorkbenchThreadRecallOutput(source.output(source.item).trim());
  const summaryDisplay = getThreadCommandOutcomeDisplay(
    getWorkbenchThreadRecallSummaryDisplay(operation, outputSummary),
    source.outcome,
  );
  const emptyResult = source.outcome === "completed" && outputSummary?.recordCount === 0;
  const iconLabel = operation.action === "search"
    ? "Thread Recall search"
    : operation.action === "expand"
      ? "Thread Recall from position"
      : "Thread Recall";

  return (
    <ThreadStepRow
      defaultOpen={defaultOpen}
      icon={<ThreadRecallIcon empty={emptyResult} operation={operation} />}
      iconLabel={iconLabel}
      meta={[
        source.outcome === "failed" && source.exitCode !== null && source.exitCode !== 0
          ? <ThreadSummaryText key="exit" text={`exit ${source.exitCode}`} /> : null,
      ]}
      progress={{ durationMs: source.durationMs, startedAtMs: activeStartedAtMs, state: source.outcome }}
      renderContent={() => <ThreadContextCommandBody renderRecord={renderRecord} source={source} />}
      summary={<ThreadCommandSummary display={summaryDisplay} />}
    />
  );
}
