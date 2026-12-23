/*
 * Exports:
 * - default ThreadWorkbenchCommandItem: route typed wb MCP operations through dedicated Workbench renderers.
 */
"use client";

import { useMemo, type ReactNode } from "react";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { readGitArcMcpResult } from "workbench-shared/workbench/git/git-arc-mcp-result";
import { parseGitArcEditText } from "workbench-shared/workbench/git/git-arc-edit-contracts";
import { parseGitArcRestackText } from "workbench-shared/workbench/git/git-arc-restack";
import { parseGitArcHistoryText } from "workbench-shared/workbench/git/git-arc-history";
import reportClientSchemaError from "workbench-shared/workbench/report-client-schema-error";
import { readThreadRecallResult } from "workbench-shared/workbench/thread/thread-recall-result";
import type { WorkbenchSubagentSummary } from "workbench-shared/types";
import type { RelatedThread } from "../../../workbench/thread/ThreadStore";
import { parseGitArcReceipt } from "workbench-shared/workbench/git/git-arc-receipts";
import { useProject } from "../use-projects";
import type { WorkbenchThreadRecallOutputRecord } from "../../../workbench/thread/thread-recall-output";
import {
  parseGitCheckpointCompareOutput,
  parseGitCheckpointDiffArtifactId,
  parseGitCheckpointDiffOutput,
  parseGitCheckpointProposalId,
  parseWorkbenchFeedbackId,
  getThreadMcpToolCallOutcome,
  getThreadSubagentWaitMcpOutcome,
  type WorkbenchCommandRoute,
} from "../../../workbench/thread/thread-command-matchers";
import { resolveWorkbenchSubagentCommandTargets, type WorkbenchSubagentResolutionScope } from "../../../workbench/thread/thread-subagents";
import ThreadGitArcProposalItem from "./ThreadGitArcProposalItem";
import ThreadCheckpointCompareItem from "./ThreadCheckpointCompareItem";
import ThreadCheckpointDiffItem from "./ThreadCheckpointDiffItem";
import ThreadContextCommandItem from "./ThreadContextCommandItem";
import ThreadFeedbackCommandItem from "./ThreadFeedbackCommandItem";
import { ThreadTaskSliceRecord } from "./ThreadTaskSlice";
import {
  createThreadGitArcCompareSummaryRows,
  createThreadGitArcDiffSummaryRows,
} from "./ThreadGitArcCollapsedSummary";
import ThreadGitArcItem from "./ThreadGitArcItem";
import ThreadGitArcWaitItem from "./ThreadGitArcWaitItem";
import { ThreadMcpDownloadCard, ThreadMcpEditSubscriptionCard } from "./ThreadPermissionRequest";
import { useTranscriptPermissionAgents } from "./ThreadRequester";
import { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import ThreadAgentMessageBody from "./ThreadAgentMessageBody";
import ThreadAgentMessageItem, { ThreadAgentMessageBubble, ThreadAgentMessageTarget } from "./ThreadAgentMessageItem";
import MarkdownRender from "../../ui/MarkdownRender";
import ThreadStatusCommandItem from "./ThreadStatusCommandItem";
import ThreadSubagentCreateItem from "./ThreadSubagentCreateItem";
import ThreadSubagentPromoteItem from "./ThreadSubagentPromoteItem";
import ThreadSubagentTargetActionItem from "./ThreadSubagentTargetActionItem";
import ThreadSubagentWaitItem from "./ThreadSubagentWaitItem";
import ThreadTitleCommandItem from "./ThreadTitleCommandItem";
import ThreadTodoCommandItem from "./ThreadTodoCommandItem";
import ThreadVisCommandItem from "./ThreadVisCommandItem";
import ThreadWebCommandItem from "./ThreadWebCommandItem";
import ThreadHtmlCommandItem from "./ThreadHtmlCommandItem";
import { formatToolCallOutput } from "./format-thread-tool-call";
import { useThreadItemLiveDuration } from "./use-thread-live-duration";

type McpToolCallItem = Extract<ThreadItem, { type: "mcpToolCall" }>;
type SpecializedRoute = Extract<WorkbenchCommandRoute, { kind: "specialized" }>;

function getMcpOutput(item: McpToolCallItem) {
  return item.error?.message
    || formatToolCallOutput({
      content: item.result?.content,
      fallback: item.result?.structuredContent ?? item.result?._meta,
    })
    || "";
}

export default function ThreadWorkbenchCommandItem({
  activeStartedAtMs,
  item,
  relatedThreadsById,
  renderRecallRecord,
  renderSubagentActivity,
  route,
  subagentScope,
  threadId,
  unwrapSubagentCreate = false,
}: {
  activeStartedAtMs?: number | null;
  item: McpToolCallItem;
  relatedThreadsById: Record<string, RelatedThread | undefined>;
  renderRecallRecord: (record: WorkbenchThreadRecallOutputRecord, index: number) => ReactNode;
  renderSubagentActivity?: (target: { subagent: WorkbenchSubagentSummary | null | undefined; thread: RelatedThread | undefined }) => ReactNode;
  route: SpecializedRoute;
  subagentScope: WorkbenchSubagentResolutionScope;
  threadId: string;
  unwrapSubagentCreate?: boolean;
}) {
  const project = useProject.contextual();
  const permissionAgents = useTranscriptPermissionAgents();
  const projectId = project?.id ?? null;
  // Thread content resolves against its working directory; recall and checkpoint diffs need one to read.
  const threadCwdPath = project?.cwd;
  const outcome = getThreadMcpToolCallOutcome(item);
  const output = getMcpOutput(item);
  const operation = route.operation;
  const delegatesLiveDuration = operation.kind === "threadRecall"
    || operation.kind === "subagent" && operation.operation.action === "wait";
  const visibleDurationMs = useThreadItemLiveDuration(
    item.durationMs,
    delegatesLiveDuration ? null : activeStartedAtMs,
  );
  const typed = useMemo(() => {
    const result = operation.kind === "gitArc" || operation.kind === "gitArcWait"
      || operation.kind === "subagent" && operation.operation.action === "wait"
      ? readGitArcMcpResult(item.result?.structuredContent ?? null)
      : null;
    if (result?.error) reportClientSchemaError("Rejected Workbench MCP result", result.error);
    return result;
  }, [item.result?.structuredContent, operation]);
  const structured = typed?.kind === "valid" ? typed.result : null;
  const hasStructuredResult = item.result?.structuredContent !== null && item.result?.structuredContent !== undefined;
  const interruptedBySteer = structured?.kind === "interruptedBySteer";
  const gitArcOutcome = structured?.kind === "failure" || interruptedBySteer || typed?.kind === "invalid" ? "failed" : outcome;

  if (operation.kind === "feedback" && (outcome === "completed" || outcome === "inProgress")) {
    return (
      <ThreadFeedbackCommandItem
        durationMs={visibleDurationMs ?? null}
        feedbackId={parseWorkbenchFeedbackId(output)}
        operation={operation.operation}
        outcome={outcome}
        projectId={projectId}
        threadId={threadId}
      />
    );
  }
  if (operation.kind === "taskSlice" && projectId) {
    return <ThreadTaskSliceRecord fallbackTitle={operation.title} output={output} outcome={outcome} projectId={projectId} threadId={threadId} />;
  }
  if (operation.kind === "vis") {
    return (
      <ThreadVisCommandItem
        durationMs={visibleDurationMs ?? null}
        operation={operation.operation}
        outcome={outcome === "inProgress" ? "inProgress" : outcome === "completed" ? "completed" : "failed"}
        output={output}
        threadId={threadId}
      />
    );
  }
  if (operation.kind === "web") {
    return (
      <ThreadWebCommandItem
        durationMs={visibleDurationMs ?? null}
        operation={operation.operation}
        output={output}
        state={outcome}
        structured={item.result?.structuredContent ?? null}
      />
    );
  }
  if (operation.kind === "html") {
    return (
      <ThreadHtmlCommandItem
        durationMs={visibleDurationMs ?? null}
        operation={operation.operation}
        output={output}
        state={outcome}
        structured={item.result?.structuredContent ?? null}
      />
    );
  }
  if (operation.kind === "mcpDownload") {
    return <div className="py-2">
      <ThreadMcpDownloadCard server={operation.server} url={operation.url} name={operation.name} output={output}
        outcome={outcome === "inProgress" ? "inProgress" : outcome === "completed" ? "completed" : "failed"} />
    </div>;
  }
  if (operation.kind === "mcpEditSubscription" && (outcome === "inProgress" || outcome === "completed")) {
    const subject = WorkbenchPermissionSubject.read(item.result?.structuredContent);
    return <div className="py-2">
      <ThreadMcpEditSubscriptionCard agents={permissionAgents ?? { threadId, subagents: subagentScope.subagents }} changed={operation.changed}
        deliveryDetails={operation.deliveryDetails} outcome={outcome} subscription={subject?.kind === "mcpSubscription" ? subject : null} />
    </div>;
  }
  if (operation.kind === "threadTitle") {
    return <ThreadTitleCommandItem failureText={output} naming={operation.naming} outcome={outcome} title={operation.title} />;
  }
  if (operation.kind === "threadStatus") {
    return <ThreadStatusCommandItem failureText={output} outcome={outcome} status={operation.status} />;
  }
  if (operation.kind === "threadRecall" && threadCwdPath) {
    return (
      <ThreadContextCommandItem
        activeStartedAtMs={activeStartedAtMs}
        operation={operation.operation}
        renderRecord={renderRecallRecord}
        source={{
          cwd: threadCwdPath, durationMs: item.durationMs, exitCode: null, item, outcome, output: getMcpOutput,
          result: readThreadRecallResult(item.result?.structuredContent),
        }}
      />
    );
  }
  if (operation.kind === "todo") {
    return (
      <ThreadTodoCommandItem
        durationMs={visibleDurationMs ?? null}
        operation={operation.operation}
        outcome={outcome === "inProgress" ? "inProgress" : outcome === "completed" ? "completed" : "failed"}
        output={output}
      />
    );
  }
  if (operation.kind === "gitArcWait") {
    return (
      <ThreadGitArcWaitItem
        durationMs={visibleDurationMs ?? null}
        failureReason={hasStructuredResult ? typed?.kind === "invalid" ? "The tool result could not be read." : null : outcome === "failed" ? output : null}
        interruptedBySteer={interruptedBySteer}
        outcome={gitArcOutcome}
        planRef={operation.ref}
        receipt={structured?.kind === "success" ? structured.receipt : hasStructuredResult ? null : parseGitArcReceipt(output)}
        threadId={threadId}
        typedFailure={structured?.kind === "failure" ? structured.failure : null}
      />
    );
  }
  if (operation.kind === "gitArc") {
    const intent = operation.operation;
    const receipt = structured?.kind === "success" ? structured.receipt : hasStructuredResult ? null : parseGitArcReceipt(output);
    const proposalId = receipt?.proposalId ?? (!hasStructuredResult ? parseGitCheckpointProposalId(output) : null);
    if (intent.action === "propose") {
      return (
        <ThreadGitArcProposalItem
          durationMs={visibleDurationMs ?? null}
          failureReason={hasStructuredResult ? typed?.kind === "invalid" ? "The tool result could not be read." : null : outcome === "failed" ? output : null}
          interruptedBySteer={interruptedBySteer}
          intent={intent.proposalIntent ?? null}
          outcome={gitArcOutcome}
          proposalId={proposalId}
          sourceItemId={item.id}
          typedFailure={structured?.kind === "failure" ? structured.failure : null}
        />
      );
    }
    const compareChanges = intent.action === "compare" || intent.action === "start"
      ? structured?.kind === "success"
        ? structured.changes?.map((change) => ({
          additions: change.additions, deletions: change.deletions, path: change.path,
          status: change.kind.type === "add" ? "A" as const : change.kind.type === "delete" ? "D" as const : "U" as const,
        })) ?? []
        : hasStructuredResult ? [] : parseGitCheckpointCompareOutput(output)
      : null;
    const diffOutput = structured?.kind === "success" ? structured.diff ?? "" : output;
    const diffChanges = intent.action === "diff"
      ? hasStructuredResult && structured?.kind !== "success" ? [] : parseGitCheckpointDiffOutput(diffOutput)
      : null;
    const diffArtifactId = intent.action === "diff" && !hasStructuredResult ? parseGitCheckpointDiffArtifactId(output) : null;
    const operationDetails = compareChanges?.length ? (
      <ThreadCheckpointCompareItem changes={compareChanges} />
    ) : threadCwdPath && diffChanges && (diffChanges.length || diffArtifactId) ? (
      <ThreadCheckpointDiffItem cwd={threadCwdPath} output={diffOutput} sourceItemId={item.id} threadId={threadId} />
    ) : null;
    return (
      <ThreadGitArcItem
        commandIntent={intent}
        durationMs={visibleDurationMs ?? null}
        editResult={intent.action === "edit" ? parseGitArcEditText(output) : null}
        failureReason={hasStructuredResult ? typed?.kind === "invalid" ? "The tool result could not be read." : null : outcome === "failed" ? output : null}
        interruptedBySteer={interruptedBySteer}
        operationDetails={operationDetails}
        operationSummaryRows={compareChanges?.length
          ? createThreadGitArcCompareSummaryRows(compareChanges)
          : diffChanges?.length ? createThreadGitArcDiffSummaryRows(diffChanges) : []}
        outcome={gitArcOutcome}
        receipt={receipt}
        restackResult={intent.action !== "restack" ? null
          : structured?.kind === "success" ? structured.restack : hasStructuredResult ? null : parseGitArcRestackText(output)}
        historyReport={intent.action !== "history" ? null
          : structured?.kind === "success" ? structured.history ?? null : hasStructuredResult ? null : parseGitArcHistoryText(output)}
        statusFacts={structured?.kind === "success" ? structured.status : undefined}
        statusIncomplete={Boolean(typed?.error)}
        readSource={{ item, output: read => read.type === "mcpToolCall" ? getMcpOutput(read) : "" }}
        statusOutput={intent.action === "status" ? output : undefined}
        typedFailure={structured?.kind === "failure" ? structured.failure : null}
      />
    );
  }
  if (operation.kind === "message") {
    const messageCommand = operation.operation;
    if (!messageCommand.message || outcome === "failed") return null;
    const target = messageCommand.target;
    const body = (
      <ThreadAgentMessageBody
        parts={[{ markdown: messageCommand.message, userVisibleSimpleVersion: messageCommand.userVisibleSimpleVersion }]}
      />
    );
    // Talking to the parent is talking to the user: a plain bubble, like the parent's own messages, never a step.
    if (target.kind === "parent") {
      return (
        <ThreadAgentMessageBubble
          recipient={<ThreadAgentMessageTarget fallbackName="parent" target={{ relation: "parent", threadId }} />}
          verb={outcome === "inProgress" ? "Messaging" : "Messaged"}
        >
          {body}
        </ThreadAgentMessageBubble>
      );
    }
    const resolved = !target.value
      ? null
      : resolveWorkbenchSubagentCommandTargets(subagentScope, [{
        kind: target.kind === "name" ? "name" : "id",
        value: target.value,
      }])[0] ?? null;
    return (
      <ThreadAgentMessageItem
        durationMs={visibleDurationMs ?? null}
        sending={outcome === "inProgress"}
        fallbackName={resolved?.fallbackName ?? target.value}
        identity={resolved?.identity}
        target={resolved?.threadId ? { relation: "self", threadId: resolved.threadId } : null}
        thread={resolved?.threadId ? relatedThreadsById[resolved.threadId] : undefined}
      >
        {body}
      </ThreadAgentMessageItem>
    );
  }
  if (operation.kind !== "subagent") return null;
  const subagentCommand = operation.operation;
  const targets = resolveWorkbenchSubagentCommandTargets(subagentScope, subagentCommand.targets, { live: item.status === "inProgress" });
  if (
    subagentCommand.action === "create"
    && subagentCommand.message
    && subagentCommand.name
    && subagentCommand.profileId
    && subagentCommand.title
    && outcome !== "failed"
  ) {
    const createdThreadId = outcome === "completed" ? output.trim() || null : null;
    const createdTarget = resolveWorkbenchSubagentCommandTargets(subagentScope, [{
      kind: createdThreadId ? "id" : "name",
      value: createdThreadId ?? subagentCommand.name,
    }])[0] ?? null;
    return (
      <ThreadSubagentCreateItem
        active={outcome === "inProgress"}
        fallbackName={subagentCommand.name}
        fallbackTitle={subagentCommand.title}
        identity={createdTarget?.identity}
        profileId={subagentCommand.profileId}
        subagent={createdTarget?.subagent}
        unwrapped={unwrapSubagentCreate}
      >
        <ThreadAgentMessageBody
          parts={[{
            markdown: subagentCommand.message,
            userVisibleSimpleVersion: subagentCommand.userVisibleSimpleVersion,
          }]}
        />
      </ThreadSubagentCreateItem>
    );
  }
  if (subagentCommand.action === "promote" && targets.length) {
    return (
      <ThreadSubagentPromoteItem
        durationMs={visibleDurationMs ?? null}
        entries={targets.map((target) => ({ ...target, thread: target.threadId ? relatedThreadsById[target.threadId] : undefined }))}
        outcome={outcome}
        itemId={item.id}
        output={outcome === "inProgress" ? "" : output}
      />
    );
  }
  if ((subagentCommand.action === "settle" || subagentCommand.action === "stop" || subagentCommand.action === "forward"
    || subagentCommand.action === "unforward") && targets.length && outcome !== "failed") {
    return (
      <ThreadSubagentTargetActionItem
        action={subagentCommand.action}
        active={outcome === "inProgress"}
        entries={targets.map((target) => ({ ...target, thread: target.threadId ? relatedThreadsById[target.threadId] : undefined }))}
      />
    );
  }
  if (subagentCommand.action === "wait" && targets.length) {
    // An incoming message ends the wait normally; its result text is guidance for the agent, not the user.
    const waitOutcome = getThreadSubagentWaitMcpOutcome(item);
    return (
      <ThreadSubagentWaitItem
        disclosureContent={interruptedBySteer ? undefined : outcome === "completed" && output.trim() ? (
          <MarkdownRender markdown={output.trim()} />
        ) : outcome === "failed" ? output : undefined}
        activeStartedAtMs={activeStartedAtMs}
        durationMs={activeStartedAtMs === null || activeStartedAtMs === undefined ? visibleDurationMs : 0}
        entries={targets.map((target) => {
          const thread = target.threadId ? relatedThreadsById[target.threadId] : undefined;
          return { ...target, content: renderSubagentActivity?.({ subagent: target.subagent, thread }), thread };
        })}
        outcome={waitOutcome}
      />
    );
  }
  return null;
}
