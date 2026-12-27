/*
 * Exports:
 * - default ThreadDynamicToolCallItem: render generic tool calls (a native read of an image showing that file as it is now) and code-mode executions as step rows, Workbench questionnaire history (answered or set aside, its `#N` mentions previewing the answer's attachments, wearing how the message delivering the answer went, with that message's actions) and MCP and network permission decisions, naming the personal agent that answered for the user.
 */
"use client";

import { useContext, useState, type ReactNode } from "react";

import type { ThreadItem, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { isAttachmentPart } from "workbench-shared/workbench/thread/attachment-references";
import { TranscriptScopeContext } from "../use-transcript";
import { ThreadMessageAttachmentsContext } from "./ThreadAttachmentMention";
import { repairQuestionnaireQuestion } from "workbench-shared/workbench/thread/thread-questionnaire-request";
import type {
  WorkbenchUserInputOption,
  WorkbenchUserInputQuestion,
  WorkbenchUserInputRequest,
  WorkbenchUserInputResponse,
} from "workbench-shared/types";
import { useProject } from "../use-projects";
import {
  buildQuestionnaireTranscriptPairs,
  getQuestionnaireTopicLabel,
  getSingleQuestionnaireSummaryLabel,
} from "workbench-shared/workbench/thread/thread-questionnaire-transcript";
import Disclosure from "../../ui/Disclosure";
import ThreadDurationText from "./ThreadDurationText";
import ThreadMessageTimestamp from "./ThreadMessageTimestamp";
import ThreadQuestionnaireAnswerPairs, { ThreadAskedSummaryLine } from "./ThreadQuestionnaireAnswerPairs";
import ThreadStepRow from "./ThreadStepRow";
import ThreadSummaryText from "./ThreadSummaryText";
import { ThreadHydratedToolCallDetails } from "./ThreadToolCallDetails";
import { getCommandIcon } from "./thread-activity-chips";
import { CodeIcon } from "../workbench-icons";
import ThreadFileChangeItem from "./ThreadFileChangeItem";
import { getNativeToolDisplay, isNativeFileOperation, getThreadCommandOutcomeDisplay } from "../../../workbench/thread/thread-command-matchers";
import { ThreadCommandSummary } from "./thread-view-primitives";
import ThreadUserInputRequest from "./ThreadUserInputRequest";
import { ThreadPermissionDecisionCard, type ThreadPermissionRequestSubject } from "./ThreadPermissionRequest";
import { isMcpToolRequestApproved } from "workbench-shared/workbench/mcp/mcp-tool-request";
import { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import { ThreadDelegateSchema, type ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import { useTranscriptPermissionAgents } from "./ThreadRequester";
import { formatDynamicToolInvocation, formatToolCallOutput } from "./format-thread-tool-call";
import { humanizeThreadLabel } from "./thread-view-formatters";
import { useThreadItemLiveDuration } from "./use-thread-live-duration";
import { tooltip } from "../../ui/tooltip-attributes";
import { imageMimeTypeForPath } from "workbench-shared/http/image-paths";
import ThreadLocalImage from "./ThreadLocalImage";
import { WORKBENCH_QUESTIONNAIRE_TOOL_NAME } from "workbench-shared/workbench/thread/thread-questionnaire-history";
import { WorkbenchQuestionnaireSetAsideSchema, type WorkbenchQuestionnaireSetAside } from "workbench-shared/workbench/thread/thread-state";
import { isWorkbenchQuietAnswerInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import { getUserMessageDeliveryState } from "./thread-render-blocks";
import type { ThreadSteerState } from "./ThreadSteerDecoration";
import { ThreadSendNowAction, UndeliveredSteerActions } from "./transcript/ThreadItemActionControls";

type DynamicToolCallItem = Extract<ThreadItem, { type: "dynamicToolCall" }>;

const INLINE_CODE_CLASS = "rounded-[0.35rem] bg-[color-mix(in_srgb,var(--text)_7%,transparent)] px-[0.34em] py-[0.08em] font-mono text-[0.78em] leading-[1.6] text-text";
const MAX_QUESTIONNAIRE_SUMMARY_LABELS = 3;
const NO_ATTACHMENTS: readonly UserInput[] = [];

function asRecord (value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function asString (value: unknown) {
  return typeof value === "string" ? value : null;
}

function asBoolean (value: unknown) {
  return typeof value === "boolean" ? value : false;
}

function parseQuestionOptions (value: unknown): WorkbenchUserInputOption[] {
  if (!Array.isArray(value)) {
    return [];
  }

  return value.map((entry) => {
    const record = asRecord(entry);
    return {
      description: asString(record?.description) ?? "",
      label: asString(record?.label) ?? "",
    };
  });
}

/** `legacyReaction`: the whole request was a reaction ask, from before reactions became questions. */
function parseQuestion (value: unknown, index: number, legacyReaction: boolean) {
  const record = asRecord(value);
  if (!record) {
    return null;
  }

  return repairQuestionnaireQuestion(index, {
    allowOther: typeof record.allowOther === "boolean" ? record.allowOther
      : typeof record.isOther === "boolean" ? record.isOther : undefined,
    header: asString(record.header),
    id: asString(record.id),
    isSecret: asBoolean(record.isSecret),
    options: parseQuestionOptions(record.options),
    question: asString(record.question),
    reaction: legacyReaction || record.options === "reaction" || record.reaction === true,
  });
}

function parseQuestionnaireRequest (value: unknown, requestId: string) {
  const record = asRecord(value);
  if (!record) {
    return null;
  }

  const title = asString(record.title)?.trim() ?? "";
  const summary = asString(record.summary)?.trim() ?? "";
  const submitLabel = asString(record.submitLabel)?.trim() ?? "";
  const questions = Array.isArray(record.questions)
    ? record.questions.map((entry, index) => parseQuestion(entry, index, record.reaction === true))
      .filter((entry): entry is WorkbenchUserInputQuestion => entry !== null)
    : [];

  if (!title && !summary && !questions.length) {
    return null;
  }

  return {
    id: requestId,
    questions,
    submitLabel,
    summary,
    title: title || "User input request",
  } satisfies WorkbenchUserInputRequest;
}

/** What a permission request was about, when this questionnaire was one. */
function parseMcpRequestSubject (value: unknown): ThreadPermissionRequestSubject | null {
  const permission = WorkbenchPermissionSubject.read(asRecord(value)?.permission);
  if (!permission) return null;
  // An answered prompt shows what was decided; reachability only gated the live approval.
  return permission.kind === "network" ? { ...permission, reachable: true } : permission;
}

function parseQuestionnaireResponse (item: DynamicToolCallItem) {
  const rawText = item.contentItems?.filter((entry): entry is Extract<NonNullable<DynamicToolCallItem["contentItems"]>[number], { type: "inputText" }> => entry.type === "inputText")
    .map((entry) => entry.text)
    .join("\n\n")
    .trim() ?? "";
  if (!rawText) {
    return {
      rawText: "",
      response: null,
    };
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    const record = asRecord(parsed);
    const answersRecord = asRecord(record?.answers);
    if (!answersRecord) {
      return {
        rawText,
        response: null,
      };
    }

    const answers = Object.fromEntries(Object.entries(answersRecord).map(([questionId, answerValue]) => {
      const answerRecord = asRecord(answerValue);
      const answerList = Array.isArray(answerRecord?.answers)
        ? answerRecord.answers.filter((entry): entry is string => typeof entry === "string")
        : [];
      return [questionId, { answers: answerList }];
    }));

    return {
      rawText,
      response: {
        answers,
      } satisfies WorkbenchUserInputResponse,
    };
  } catch {
    return {
      rawText,
      response: null,
    };
  }
}

function renderQuestionnaireTopicList (labels: string[], hiddenCount: number) {
  const nodes: ReactNode[] = [];

  labels.forEach((label, index) => {
    if (index > 0) {
      nodes.push(index === labels.length - 1 && hiddenCount === 0 ? " and " : ", ");
    }
    nodes.push(<span key={`label:${index}`} className="font-medium text-text">{label}</span>);
  });

  if (hiddenCount > 0) {
    nodes.push(labels.length ? ", and " : "");
    nodes.push(`${hiddenCount} more`);
  }

  return nodes;
}

const SET_ASIDE_LABELS: Record<WorkbenchQuestionnaireSetAside, string> = { dismissed: "Dismissed", todo: "Made a todo" };

function renderQuestionnaireHistorySummary (request: WorkbenchUserInputRequest | null, setAside: WorkbenchQuestionnaireSetAside | null) {
  if (setAside || !request || request.questions.length <= 1) {
    return (
      <>
        <span>{setAside ? `${SET_ASIDE_LABELS[setAside]}: ` : "Asked: "}</span>
        <span className="font-medium text-text">
          {request ? getSingleQuestionnaireSummaryLabel(request) : "User input request"}
        </span>
      </>
    );
  }

  const visibleLabels = request.questions
    .map((question, index) => getQuestionnaireTopicLabel(question, index))
    .filter(Boolean)
    .slice(0, MAX_QUESTIONNAIRE_SUMMARY_LABELS);
  const hiddenCount = Math.max(0, request.questions.length - visibleLabels.length);

  if (!visibleLabels.length) {
    return (
      <>
        <span>Asked: </span>
        <span className="font-medium text-text">{request.title.trim() || "User input request"}</span>
      </>
    );
  }

  return (
    <>
      <span>Asked about </span>
      {renderQuestionnaireTopicList(visibleLabels, hiddenCount)}
    </>
  );
}

/** The personal agent a stored interaction names as having answered for the user. */
function parseDelegate (argumentsValue: unknown) {
  const parsed = ThreadDelegateSchema.safeParse(asRecord(argumentsValue)?.delegate);
  return parsed.success ? parsed.data : null;
}

/** How the user set a background questionnaire aside unanswered, when they did. */
function parseSetAside (argumentsValue: unknown) {
  const parsed = WorkbenchQuestionnaireSetAsideSchema.safeParse(asRecord(argumentsValue)?.setAside);
  return parsed.success ? parsed.data : null;
}

/**
 * Closed, the answer shows beneath the summary wearing how its delivering message went; the actions for that message sit beside
 * the last answer, or on the summary line while no answer shows.
 */
function ThreadQuestionnaireHistorySummary ({
  actions,
  answeredAt,
  askedAfterItemId,
  delegate,
  deliveryState,
  isOpen,
  request,
  response,
  setAside,
}: {
  actions: ReactNode;
  answeredAt: number | null;
  /** Where a background questionnaire was asked; the summary offers a jump back to it. */
  askedAfterItemId: string | null;
  delegate: ThreadDelegate | null;
  deliveryState: ThreadSteerState;
  isOpen: boolean;
  request: WorkbenchUserInputRequest | null;
  response: WorkbenchUserInputResponse | null;
  setAside: WorkbenchQuestionnaireSetAside | null;
}) {
  const pairs = isOpen || !request ? [] : buildQuestionnaireTranscriptPairs(request, response);
  return (
    <div className="flex min-w-0 flex-1 flex-col">
      <ThreadAskedSummaryLine askedAfterItemId={askedAfterItemId}>
        <span className="flex flex-wrap items-center gap-2">
          <span>{renderQuestionnaireHistorySummary(request, setAside)}</span>
          {pairs.length ? null : actions}
        </span>
      </ThreadAskedSummaryLine>
      <ThreadQuestionnaireAnswerPairs actions={actions} answeredAt={answeredAt} delegate={delegate} deliveryState={deliveryState} pairs={pairs} />
    </div>
  );
}

/** A background answer's steer may wait or fail after the answer was recorded; its card offers what its steer would. */
function useAnswerDelivery(requestKey: string | null) {
  // Cards also render outside a transcript, where no answer's messages are loaded.
  const answerMessages = useContext(TranscriptScopeContext)?.answerMessages;
  const message = requestKey ? answerMessages?.get(requestKey) : undefined;
  const deliveryState = message ? getUserMessageDeliveryState(message.item) : null;
  const actions = !message ? null
    : deliveryState === "unsent" ? <UndeliveredSteerActions items={[message.item]} />
    // Reaction picks alone never end waits; while the agent has not read them, they can be sent now.
    : deliveryState === "pending" && isWorkbenchQuietAnswerInput(message.item.content) ? <ThreadSendNowAction /> : null;
  return { attachments: message?.attachments ?? NO_ATTACHMENTS, deliveryState, actions };
}

function buildMetaParts (item: DynamicToolCallItem): ReactNode[] {
  return [
    item.status !== "completed" ? <ThreadSummaryText text={humanizeThreadLabel(item.status)} /> : null,
    item.durationMs !== null ? <ThreadDurationText durationMs={item.durationMs} /> : null,
    item.resultExpiredAt ? "Result expired." : null,
  ];
}

function ThreadQuestionnaireToolCallItem ({
  answeredAt,
  item,
}: {
  answeredAt: number | null;
  item: DynamicToolCallItem;
}) {
  const request = parseQuestionnaireRequest(item.arguments, `history:${item.id}`);
  const { response } = parseQuestionnaireResponse(item);
  const setAside = parseSetAside(item.arguments);
  const statusLabel = setAside ? SET_ASIDE_LABELS[setAside] : response ? "Answered" : "Unanswered";
  const [isOpen, setIsOpen] = useState(item.status !== "completed" || (!response && !setAside));
  const delegate = parseDelegate(item.arguments);
  const agents = useTranscriptPermissionAgents();
  const { attachments, deliveryState, actions } = useAnswerDelivery(asString(asRecord(item.arguments)?.requestKey));

  return (
    <ThreadMessageAttachmentsContext value={attachments.filter(isAttachmentPart)}>
    <Disclosure
      className="py-2"
      contentClassName="mt-2 space-y-3 pl-6"
      open={isOpen}
      onToggle={(event) => {
        setIsOpen(event.currentTarget.open);
      }}
      chevronClassName="mt-[0.22em]"
      summary={(
        <ThreadQuestionnaireHistorySummary
          actions={actions}
          answeredAt={response ? answeredAt : null}
          askedAfterItemId={asString(asRecord(item.arguments)?.askedAfterItemId) ?? null}
          delegate={delegate}
          deliveryState={deliveryState}
          isOpen={isOpen}
          request={request}
          response={response}
          setAside={setAside}
        />
      )}
      summaryClassName="items-start text-[0.92em] leading-[1.6] text-fg/muted"
    >
      <>
        <div className="rounded-[1.15rem] bg-fg/4 p-3">
          {request ? (
            <ThreadUserInputRequest
              agents={agents}
              mode="history"
              request={request}
              response={response}
              statusLabel={item.durationMs !== null ? `${statusLabel} | ${Math.round(item.durationMs)}ms` : statusLabel}
            />
          ) : item.status === "inProgress" ? (
            <p className="m-0 px-1 py-1 text-[0.84em] leading-[1.6] text-fg/muted">
              Waiting for a response in the composer.
            </p>
          ) : (
            <p className="m-0 px-1 py-1 text-[0.84em] leading-[1.6] text-fg/muted">
              Questionnaire details unavailable.
            </p>
          )}
        </div>
        {response ? <ThreadMessageTimestamp align="right" timestampSeconds={answeredAt === null ? null : answeredAt / 1_000} /> : null}
      </>
    </Disclosure>
    </ThreadMessageAttachmentsContext>
  );
}

function ThreadGenericDynamicToolCallItem ({ item }: { item: DynamicToolCallItem }) {
  const project = useProject.contextual();
  const display = getNativeToolDisplay(item, { knownSkills: project?.matcherContext.knownSkills });
  const outcome = item.success === false ? "failed" : item.status;
  const outcomeDisplay = display ? getThreadCommandOutcomeDisplay(display, outcome) : null;
  const Icon = getCommandIcon(outcomeDisplay?.summaryStats);
  const readImagePath = outcome === "completed" && display?.readPath && imageMimeTypeForPath(display.readPath) ? display.readPath : null;

  return (
    <ThreadStepRow
      icon={<Icon size={16} />}
      meta={buildMetaParts(item)}
      summary={outcomeDisplay ? <ThreadCommandSummary display={outcomeDisplay} line />
        : <span className="inline-flex min-w-0 max-w-full items-baseline gap-[0.45rem] overflow-hidden">
          <ThreadSummaryText text="Tool" />
          {item.namespace ? <code className={INLINE_CODE_CLASS}>{item.namespace}</code> : null}
          <code className={INLINE_CODE_CLASS}>{item.tool}</code>
        </span>}
      renderContent={() => <ThreadHydratedToolCallDetails
        invocation={formatDynamicToolInvocation({ argumentsValue: item.arguments, namespace: item.namespace, tool: item.tool })}
        item={item}
        media={readImagePath ? <ThreadLocalImage alt={`Image read from ${readImagePath}`} path={readImagePath} /> : undefined}
        output={body => body.resultExpiredAt ? null : formatToolCallOutput({ content: body.contentItems })}
      />}
    />
  );
}

/** Code-mode JavaScript reads like a shell command: the code is the step, and opening it shows the code with its output. */
function ThreadCodeModeItem ({ item }: { item: DynamicToolCallItem }) {
  const code = asString(asRecord(item.arguments)?.code)?.trim() ?? "";
  const failed = item.success === false || item.status === "failed";
  return (
    <ThreadStepRow
      icon={<CodeIcon size={16} />}
      iconClassName={failed ? "text-danger" : undefined}
      meta={buildMetaParts(item)}
      summary={<span className="min-w-0 truncate font-mono text-[0.92em] text-text" {...tooltip(code)}>{code.split(/\r?\n/u)[0] || item.tool}</span>}
      renderContent={() => <ThreadHydratedToolCallDetails
        invocation={code}
        item={item}
        output={body => body.resultExpiredAt ? null : formatToolCallOutput({ content: body.contentItems })}
      />}
    />
  );
}

/** An answered permission request, naming the threads it involves from this transcript's thread. */
function ThreadPermissionHistoryItem ({ item, subject }: { item: DynamicToolCallItem; subject: ThreadPermissionRequestSubject }) {
  const agents = useTranscriptPermissionAgents();
  const request = parseQuestionnaireRequest(item.arguments, `history:${item.id}`);
  const delegate = parseDelegate(item.arguments);
  const approved = isMcpToolRequestApproved(parseQuestionnaireResponse(item).response);
  return <div className="py-2">
    <ThreadPermissionDecisionCard agents={agents} subject={subject}
      reason={request?.questions[0]?.question ?? ""} approved={approved} delegate={delegate} />
  </div>;
}

export default function ThreadDynamicToolCallItem ({
  activeStartedAtMs,
  answeredAt = null,
  item,
}: {
  activeStartedAtMs?: number | null;
  answeredAt?: number | null;
  item: DynamicToolCallItem;
}) {
  const visibleDurationMs = useThreadItemLiveDuration(item.durationMs, activeStartedAtMs);
  const presentedItem = visibleDurationMs === item.durationMs
    ? item
    : { ...item, durationMs: visibleDurationMs ?? null };
  const mcpSubject = item.tool === WORKBENCH_QUESTIONNAIRE_TOOL_NAME ? parseMcpRequestSubject(item.arguments) : null;
  if (mcpSubject) return <ThreadPermissionHistoryItem item={item} subject={mcpSubject} />;
  if (item.tool === WORKBENCH_QUESTIONNAIRE_TOOL_NAME) {
    return <ThreadQuestionnaireToolCallItem answeredAt={answeredAt} item={presentedItem} />;
  }

  if (isNativeFileOperation(item)) return <ThreadFileChangeItem items={[presentedItem]} />;
  if (item.namespace === "opencode" && item.tool === "execute") return <ThreadCodeModeItem item={presentedItem} />;
  return <ThreadGenericDynamicToolCallItem item={presentedItem} />;
}
