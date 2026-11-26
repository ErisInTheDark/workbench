/*
 * Exports:
 * - default ThreadSubagentCoordination: what was said in subagent coordination (create briefs, messages either way) as an
 *   activity card's steps: one step box per run, sent on the left and replies on the right.
 * - ThreadCoordinationStatusLine: a message, create, reply or wait as the one line an activity card's status slot holds.
 * Keep runtime exports component-only for React Refresh.
 */
"use client";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchThreadItemTimelineEntry } from "workbench-shared/workbench/thread/thread-item-timeline";
import { readWorkbenchAgentMessageItem } from "workbench-shared/workbench/thread/thread-agent-message";
import { getWorkbenchMcpCommandRoute } from "../../../../workbench/thread/thread-command-matchers";
import { resolveWorkbenchSubagentCommandTargets } from "../../../../workbench/thread/thread-subagents";
import { useTranscript, type TranscriptScope } from "../../use-transcript";
import { BotCreateIcon, BotIcon, GitArcWaitIcon } from "../../workbench-icons";
import { ThreadAgentMessageBubble, ThreadAgentMessageTarget } from "../ThreadAgentMessageItem";
import ThreadAgentMessageBody from "../ThreadAgentMessageBody";
import ThreadAgentNameList from "../ThreadAgentNameList";
import ThreadAgentReference from "../ThreadAgentReference";
import ThreadStepRow from "../ThreadStepRow";
import ThreadWorkbenchCommandItem from "../ThreadWorkbenchCommandItem";
import { ThreadRowChromeContext } from "../thread-row-chrome";
import { stepLabel, stepLabels } from "../thread-step";
import {
  groupThreadSubagentCoordinationMessages,
  readThreadSubagentCoordinationCreate,
  readThreadSubagentCoordinationOutgoingMessage,
  readThreadSubagentCoordinationWait,
  type ThreadSubagentCoordinationMessageRun,
  type ThreadSubagentCoordinationTarget,
} from "../thread-subagent-coordination";
import { ThreadIncomingAgentMessageRuns } from "./ThreadAgentMessageItems";
import ThreadCommandExecutionDetails from "./ThreadCommandExecutionDetails";
import { getActiveItemStartedAtMs } from "./transcript-blocks";

type Timeline = readonly WorkbenchThreadItemTimelineEntry[] | undefined;

function resolveTarget(target: ThreadSubagentCoordinationTarget, transcript: TranscriptScope) {
  if (target.kind === "parent" || !target.value) return null;
  return resolveWorkbenchSubagentCommandTargets(transcript, [{ kind: target.kind, value: target.value }])[0] ?? null;
}

function ThreadCoordinationOutgoing({ items, target }: { items: readonly ThreadItem[]; target: ThreadSubagentCoordinationTarget }) {
  const transcript = useTranscript();
  const resolved = resolveTarget(target, transcript);
  const recipient = (
    <ThreadAgentMessageTarget
      fallbackName={target.kind === "parent" ? "parent" : resolved?.fallbackName ?? target.value}
      identity={resolved?.identity}
      target={target.kind === "parent"
        ? { relation: "parent", threadId: transcript.threadId }
        : resolved?.threadId ? { relation: "self", threadId: resolved.threadId } : null}
      thread={resolved?.threadId ? transcript.relatedThreadsById[resolved.threadId] : undefined}
    />
  );
  return (
    <ThreadAgentMessageBubble recipient={recipient}>
      {items.map((item) => {
        const outgoing = readThreadSubagentCoordinationOutgoingMessage(item);
        return outgoing ? (
          <ThreadAgentMessageBody
            cwd={item.type === "commandExecution" ? item.cwd : undefined}
            key={item.id}
            parts={[{ markdown: outgoing.message, userVisibleSimpleVersion: outgoing.userVisibleSimpleVersion }]}
          />
        ) : null;
      })}
    </ThreadAgentMessageBubble>
  );
}

function ThreadCoordinationCreate({ activeStartedAtMs, item }: {
  activeStartedAtMs: number | null;
  item: Extract<ThreadItem, { type: "commandExecution" | "mcpToolCall" }>;
}) {
  const transcript = useTranscript();
  if (item.type === "commandExecution") {
    return <ThreadCommandExecutionDetails activeStartedAtMs={activeStartedAtMs} item={item} unwrapSubagentCreate />;
  }
  const route = getWorkbenchMcpCommandRoute({ argumentsValue: item.arguments, server: item.server, tool: item.tool });
  if (route?.kind !== "specialized") return null;
  return (
    <ThreadWorkbenchCommandItem
      activeStartedAtMs={activeStartedAtMs}
      item={item}
      relatedThreadsById={transcript.relatedThreadsById}
      renderRecallRecord={() => null}
      route={route}
      subagentScope={transcript}
      threadId={transcript.threadId}
      unwrapSubagentCreate
    />
  );
}

function renderRun(run: ThreadSubagentCoordinationMessageRun, itemTimeline: Timeline) {
  if (run.kind === "incoming") return <ThreadIncomingAgentMessageRuns itemTimeline={itemTimeline} items={run.items} key={run.items[0]!.id} />;
  if (run.kind === "create") {
    return <ThreadCoordinationCreate activeStartedAtMs={getActiveItemStartedAtMs(run.items[0], itemTimeline)} item={run.items[0]} key={run.items[0].id} />;
  }
  return <ThreadCoordinationOutgoing items={run.items} key={run.items[0]!.id} target={run.target} />;
}

const MESSAGE_LABELS = stepLabels("Messaging", "Messaged", "Failed messaging");
const CREATE_LABELS = stepLabels("Creating", "Created", "Failed creating");
const REPLY_LABELS = stepLabels("Hearing from", "Heard from", "Failed hearing from");
const WAIT_LABELS = stepLabels("Waiting for", "Waited for", "Failed waiting for");

/**
 * The card's status slot holds one line, so a message, create or reply (a box when open) and a wait (each child's work
 * when open) show as the line naming who they reached; stops and settles are already one line.
 */
export function ThreadCoordinationStatusLine({ item }: { item: ThreadItem }) {
  const transcript = useTranscript();
  const state = "status" in item && item.status === "inProgress" ? "inProgress" : "completed";
  const agent = (target: ThreadSubagentCoordinationTarget, fallbackName: string) => {
    const resolved = resolveTarget(target, transcript);
    return (
      <ThreadAgentReference
        fallbackName={resolved?.fallbackName ?? fallbackName}
        identity={resolved?.identity}
        relation={target.kind === "parent" ? "parent" : "self"}
        thread={resolved?.threadId ? transcript.relatedThreadsById[resolved.threadId] : undefined}
        threadId={target.kind === "parent" ? transcript.threadId : resolved?.threadId ?? null}
      />
    );
  };
  const wait = readThreadSubagentCoordinationWait(item);
  const outgoing = readThreadSubagentCoordinationOutgoingMessage(item);
  const create = readThreadSubagentCoordinationCreate(item);
  const incoming = readWorkbenchAgentMessageItem(item);
  const line = wait ? {
    Icon: GitArcWaitIcon, labels: WAIT_LABELS,
    subject: (
      <ThreadAgentNameList entries={resolveWorkbenchSubagentCommandTargets(transcript, wait.targets).map(target => ({
        ...target, thread: target.threadId ? transcript.relatedThreadsById[target.threadId] : undefined,
      }))} />
    ),
  } : outgoing ? {
    Icon: BotIcon, labels: MESSAGE_LABELS,
    subject: agent({ kind: outgoing.target.kind === "thread" ? "id" : outgoing.target.kind, value: outgoing.target.value },
      outgoing.target.kind === "parent" ? "parent" : outgoing.target.value ?? "thread"),
  } : create ? {
    Icon: BotCreateIcon, labels: CREATE_LABELS, subject: agent({ kind: "name", value: create.name }, create.name),
  } : incoming ? {
    Icon: BotIcon, labels: REPLY_LABELS, subject: agent({ kind: "id", value: incoming.senderThreadId }, incoming.senderName),
  } : null;
  if (!line) return null;
  return <ThreadStepRow icon={<line.Icon size={16} />} label={stepLabel(line.labels, state)} subject={line.subject} />;
}

export default function ThreadSubagentCoordination({ itemTimeline, items, status = false }: {
  itemTimeline: Timeline;
  items: readonly ThreadItem[];
  /** Draw only the newest item, as the card's status line. */
  status?: boolean;
}) {
  const transcript = useTranscript();
  const last = items.at(-1);
  if (status) return last ? <ThreadCoordinationStatusLine item={last} /> : null;
  const runs = groupThreadSubagentCoordinationMessages(
    items, target => resolveTarget(target, transcript)?.threadId ?? `${target.kind}:${target.value ?? ""}`,
  );
  return (
    <ThreadRowChromeContext.Provider value="step">
      {/* Boxes sit apart by the gap an opened card's content starts with. */}
      <div className="space-y-1.5">{runs.map(run => renderRun(run, itemTimeline))}</div>
    </ThreadRowChromeContext.Provider>
  );
}
