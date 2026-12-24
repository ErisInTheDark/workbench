/*
 * Exports:
 * - default ThreadUserMessageItem: one user message as right-aligned bubbles (references, steer state, copy, the last bubble's beside its time, undelivered-steer and
 *   reaction-picks send-now actions), led by the cards of agent messages and background answers (or set-asides) it carries, or the agent
 *   message, screenshot steer or held questionnaire answer it is; words or answers a personal agent sent for the user name that agent.
 *   Its `#N` mentions, answers' included, preview the attachments they number.
 * - ThreadUserMessageSequence: consecutive steers merged into one bubble stamped with the last one's time; answers and personal
 *   agents' messages stay apart.
 * Keep runtime exports component-only for React Refresh.
 */
"use client";

import type { ThreadItem, UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { mapThreadComponentSources } from "workbench-shared/workbench/thread/thread-component-markup";
import { isAttachmentPart, offsetAttachmentReferences } from "workbench-shared/workbench/thread/attachment-references";
import { joinUserInputs } from "workbench-shared/workbench/thread/user-input-join";
import {
  readWorkbenchAgentMessageInput, splitWorkbenchAgentMessageInput, type WorkbenchAgentMessage,
} from "workbench-shared/workbench/thread/thread-agent-message";
import { unwrapWorkbenchSteerDisplayInput } from "workbench-shared/workbench/thread/thread-steer-display";
import { readDelegatedInput, readDelegatedInputText, type ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import ThreadDelegateAttribution from "../ThreadDelegateAttribution";
import ThreadDelegatedActionRecord from "../ThreadDelegatedActionRecord";
import {
  getAgentScreenshotSteerImages,
  isAgentScreenshotSteerUserMessage,
  isHiddenAgentScreenshotContent,
} from "workbench-shared/workbench/thread/thread-steer-markers";
import { isUndeliveredInitialOptimisticInputItem } from "../../../../workbench/thread/thread-optimistic-items";
import { isUndeliveredFilePart } from "../../../../workbench/thread/composer-attachments";
import { FileIcon } from "../../workbench-icons";
import ProjectFilePath from "../../ProjectFilePath";
import { useProject } from "../../use-projects";
import { getSubagentSummary } from "../../../../workbench/thread/thread-subagents";
import MarkdownRender from "../../../ui/MarkdownRender";
import { useTranscript } from "../../use-transcript";
import { getUserMessageCopyMarkdown } from "../bubble-copy";
import ComposerReferencePills from "../ComposerReferencePills";
import ThreadAgentScreenshotItem from "../ThreadAgentScreenshotItem";
import ThreadBubbleCopyButton from "../ThreadBubbleCopyButton";
import ThreadComponent from "../ThreadComponent";
import ThreadIncomingAgentMessageItem from "../ThreadIncomingAgentMessageItem";
import ThreadMessageTimestamp from "../ThreadMessageTimestamp";
import ThreadSteerDecoration from "../ThreadSteerDecoration";
import ThreadTranscriptImage from "../ThreadTranscriptImage";
import { ThreadMessageAttachmentsContext } from "../ThreadAttachmentMention";
import { getUserMessageDeliveryState } from "../thread-render-blocks";
import { layoutUserMessageBubbles } from "../user-message-bubbles";
import type { ThreadComponentContext } from "../thread-markdown-render";
import { ThreadSendNowAction, UndeliveredSteerActions } from "./ThreadItemActionControls";
import { getWorkbenchInputState } from "workbench-shared/workbench/thread/thread-input-item";
import { readQuestionnaireAnswerHoldInput } from "workbench-shared/workbench/thread/thread-held-steer-owners";
import {
  buildQuestionnaireTranscriptPairs, getQuestionnaireTitle, getSingleQuestionnaireSummaryLabel,
} from "workbench-shared/workbench/thread/thread-questionnaire-transcript";
import {
  readWorkbenchSteerAnswers, type WorkbenchQuestionnaireSetAside, type WorkbenchSteerAnswer,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import type { WorkbenchUserInputRequest } from "workbench-shared/types";
import { saveQuestionnaireDraft } from "../../../../workbench/state/draft-persistence";
import { useWorkbenchClientController } from "../../workbench-client-context";
import { useWorkbenchClientStateController } from "../../workbench-client-state-context";
import ThreadQuestionnaireAnswerPairs, { ThreadAskedSummaryLine } from "../ThreadQuestionnaireAnswerPairs";
import { questionnaireResponseDraft } from "../questionnaire-draft-response";

type UserMessageItem = Extract<ThreadItem, { type: "userMessage" }>;

/**
 * A project file links like any project path. An upload's path is the thread's private copy, or before delivery the draft's
 * content address, so it shows by name alone.
 */
function ThreadUserFileLine({ name, path }: { name: string; path: string }) {
  const project = useProject.contextual();
  const projectPath = project && !isUndeliveredFilePart({ type: "file", name, path }) ? project.displayPath(path) : path;
  return (
    <p className="m-0 flex min-w-0 items-center gap-1.5 text-[0.92em] leading-[1.6] text-fg/muted">
      {projectPath === path
        ? <><FileIcon className="shrink-0" size={16} /><span className="min-w-0 truncate text-text">{name}</span></>
        : <ProjectFilePath className="min-w-0 max-w-full shrink" path={projectPath} />}
    </p>
  );
}

function ThreadUserInputLine ({ input, componentContext }: {
  input: UserInput;
  componentContext: ThreadComponentContext;
}) {
  switch (input.type) {
    case "text": {
      const text = input.text.trim();
      return <MarkdownRender className="[&>p]:mb-[0.45em]" componentContext={componentContext}
        componentRenderer={ThreadComponent} markdown={text || "No text captured."} />;
    }
    case "image":
      return <ThreadTranscriptImage alt="User-provided image" className="max-w-[22rem]" src={input.url} />;
    case "localImage":
      return (
        <p className="m-0 break-all font-mono text-[0.78em] leading-[1.6] text-fg/muted">
          Local image: {input.path}
        </p>
      );
    case "skill":
      return (
        <p className="m-0 text-[0.92em] leading-[1.6] text-fg/muted">
          Skill: <span className="text-text">{input.name}</span>{" "}
          <span className="break-all font-mono text-[0.78em]">({input.path})</span>
        </p>
      );
    case "mention":
      return (
        <p className="m-0 text-[0.92em] leading-[1.6] text-fg/muted">
          Mention: <span className="text-text">{input.name}</span>{" "}
          <span className="break-all font-mono text-[0.78em]">({input.path})</span>
        </p>
      );
    case "file":
      return <ThreadUserFileLine name={input.name} path={input.path} />;
    default:
      return null;
  }
}

/** An admitted questionnaire answer is held as one steer carrying its questions; nothing else is. */
function readHeldAnswer(item: UserMessageItem) {
  return getWorkbenchInputState(item)?.kind === "steer" ? readQuestionnaireAnswerHoldInput(item.content) : null;
}

/** The answer waits where the user will see it delivered; editing an undelivered one puts it back in the composer's form. */
function ThreadHeldAnswerItem ({ answer, item, startedAt }: {
  answer: NonNullable<ReturnType<typeof readHeldAnswer>>;
  item: UserMessageItem;
  startedAt: number | null;
}) {
  const transcript = useTranscript();
  const client = useWorkbenchClientController();
  const state = useWorkbenchClientStateController();
  const steerState = getUserMessageDeliveryState(item);
  const requestKey = item.clientId;
  const restoreDraft = async () => {
    const owner = client.mounted?.threadDraftIdentityFor(transcript.threadId);
    if (!owner || !requestKey) return;
    await saveQuestionnaireDraft(state, () => ({ ...owner, requestKey }),
      () => questionnaireResponseDraft(answer.request, answer.response, Date.now()));
  };
  return (
    <section className="flex flex-col py-3" data-thread-user-message-state={steerState ? `${steerState}-answer` : undefined}>
      <div className="text-[0.92em] leading-[1.6] text-fg/muted">
        <span>Answered: </span>
        <span className="font-medium text-text">{getQuestionnaireTitle(answer.request)}</span>
      </div>
      <ThreadQuestionnaireAnswerPairs
        actions={steerState === "unsent" ? <UndeliveredSteerActions beforeDismiss={restoreDraft} items={[item]} subject="answer" /> : undefined}
        answeredAt={startedAt === null ? null : startedAt * 1_000}
        attachments={answer.supplementalInput}
        deliveryState={steerState}
        pairs={buildQuestionnaireTranscriptPairs(answer.request, answer.response)}
      />
    </section>
  );
}

const SET_ASIDE_LABELS: Record<WorkbenchQuestionnaireSetAside, string> = { dismissed: "Dismissed: ", todo: "Made a todo: " };

/** A background answer a steer delivers, shown as its answered questionnaire with the steer's delivery state. */
function ThreadSteerAnswerItem ({ answer, delegate, item, startedAt, withActions }: {
  answer: WorkbenchSteerAnswer;
  /** The personal agent that answered for the user. */
  delegate: ThreadDelegate | null;
  item: UserMessageItem;
  startedAt: number | null;
  /** The message's undelivered-steer actions sit on one card only. */
  withActions: boolean;
}) {
  const steerState = getUserMessageDeliveryState(item);
  const answeredAt = startedAt === null ? null : startedAt * 1_000;
  // Reaction picks alone never end waits; while the agent has not read them, they can be sent now.
  const actions = !withActions ? undefined
    : steerState === "unsent" ? <UndeliveredSteerActions items={[item]} />
    : answer.quiet && steerState === "pending" ? <ThreadSendNowAction /> : undefined;
  const request = backgroundAnswerRequest(item.id, answer);
  // Set aside unanswered, there is nothing to pair: the summary names what the user did with it.
  return (
    <section className="flex flex-col py-3" data-thread-user-message-state={steerState ? `${steerState}-answer` : undefined}>
      <div className="flex flex-wrap items-center gap-2 text-[0.92em] leading-[1.6] text-fg/muted">
        <ThreadAskedSummaryLine askedAfterItemId={answer.askedAfterItemId}>
          <span>{answer.setAside ? SET_ASIDE_LABELS[answer.setAside] : "Asked: "}</span>
          <span className="font-medium text-text">{getSingleQuestionnaireSummaryLabel(request)}</span>
        </ThreadAskedSummaryLine>
        {answer.setAside && steerState === "unsent" ? actions : null}
      </div>
      {answer.setAside ? null : (
        <ThreadQuestionnaireAnswerPairs actions={actions} answeredAt={answeredAt} attachments={item.content} delegate={delegate}
          deliveryState={steerState} pairs={buildQuestionnaireTranscriptPairs(request, answer.response)} />
      )}
    </section>
  );
}

/** The steer names only its questions and the picked labels, so option descriptions are gone. */
function backgroundAnswerRequest(itemId: string, answer: WorkbenchSteerAnswer): WorkbenchUserInputRequest {
  const reactions = new Set(answer.reactionQuestionIds);
  return {
    id: itemId, title: `Background questionnaire ${answer.questionnaire}`, summary: "", submitLabel: "",
    questions: Object.entries(answer.questions).map(([id, question]) => ({
      id, question, header: "", allowOther: true, isSecret: false, options: [], ...reactions.has(id) ? { reaction: true as const } : {},
    })),
  };
}

export default function ThreadUserMessageItem ({
  item,
  sourceItems,
  startedAt,
}: {
  item: UserMessageItem;
  /** The stored messages a merged bubble shows; defaults to `item` itself. */
  sourceItems?: readonly UserMessageItem[];
  startedAt: number | null;
}) {
  const transcript = useTranscript();
  const heldAnswer = readHeldAnswer(item);
  if (heldAnswer) return <ThreadHeldAnswerItem answer={heldAnswer} item={item} startedAt={startedAt} />;
  const agentMessage = readWorkbenchAgentMessageInput(item.content);
  if (agentMessage) {
    const steerState = getUserMessageDeliveryState(item);
    return (
      <ThreadIncomingAgentMessageItem
        messages={[agentMessage]}
        steerState={steerState}
        steerActions={steerState === "unsent" ? <UndeliveredSteerActions items={sourceItems ?? [item]} /> : undefined}
        subagent={getSubagentSummary(transcript.subagents, agentMessage.senderThreadId)}
        timestamp={<ThreadMessageTimestamp className="mt-1" timestampSeconds={startedAt} />}
      />
    );
  }

  if (isAgentScreenshotSteerUserMessage(item)) {
    if (isHiddenAgentScreenshotContent(item.content)) return null;
    return (
      <ThreadAgentScreenshotItem
        images={getAgentScreenshotSteerImages(item).map((image) => image.url)}
        timestamp={<ThreadMessageTimestamp className="mt-1" timestampSeconds={startedAt} />}
      />
    );
  }

  const steerState = getUserMessageDeliveryState(item);
  const isPendingInitial = isUndeliveredInitialOptimisticInputItem(item);
  const steerAnswers = readWorkbenchSteerAnswers(item.content);
  // A personal agent's words read as the user's, named under them; beside answers they only restate the answer, which names the agent.
  const delegated = readDelegatedInput(item.content);
  const delegate = delegated?.delegate ?? null;
  // What the agent did to this thread draws as its own record of that change.
  if (delegated?.actions.length && !steerAnswers.length) {
    return <>{delegated.actions.map((action, index) => (
      <ThreadDelegatedActionRecord action={action} delegate={delegated.delegate} itemId={`${item.id}:${index}`} key={index} startedAt={startedAt} />
    ))}</>;
  }
  const content = !delegated ? item.content
    : steerAnswers.length ? item.content.filter(part => part.type !== "text" || !readDelegatedInputText(part.text)) : delegated.parts;
  // Held agent messages can open the message; they show as their senders' cards ahead of the user's own words.
  const { messages: carried, rest: ownInput } = splitWorkbenchAgentMessageInput(content);
  // `=====` lines split one stored message into several bubbles; the agent still receives the whole message.
  const { bubbles, references } = layoutUserMessageBubbles(unwrapWorkbenchSteerDisplayInput(ownInput));
  const combined = getUserMessageCopyMarkdown(unwrapWorkbenchSteerDisplayInput(ownInput)).replaceAll("\r\n", "\n");
  const sources = mapThreadComponentSources(combined, mergedSourceText(sourceItems ?? []));
  const answerCards = steerAnswers.map((answer, index) => (
    <ThreadSteerAnswerItem answer={answer} delegate={delegate} item={item} key={`${item.id}:answer:${index}`} startedAt={startedAt}
      withActions={!bubbles.length && index === 0} />
  ));
  const carriedCards = groupBySender(carried).map((messages, index) => (
    <ThreadIncomingAgentMessageItem
      key={`${item.id}:agent:${index}`}
      messages={messages}
      steerState={steerState}
      steerActions={steerState === "unsent" && !bubbles.length && !answerCards.length
        ? <UndeliveredSteerActions items={sourceItems ?? [item]} /> : undefined}
      subagent={getSubagentSummary(transcript.subagents, messages[0].senderThreadId)}
      timestamp={<ThreadMessageTimestamp className="mt-1" timestampSeconds={startedAt} />}
    />
  ));
  let displayOffset = 0;
  const contextFor = (content: UserInput): ThreadComponentContext => {
    if (sourceItems?.length === 1) {
      return { threadId: transcript.threadId, itemId: sourceItems[0]!.id, sourceText: sources[0]?.sourceText ?? combined };
    }
    if (!sourceItems || content.type !== "text") {
      return { threadId: transcript.threadId, itemId: item.id, sourceText: combined };
    }
    const text = content.text.trim().replaceAll("\r\n", "\n");
    const start = combined.indexOf(text, displayOffset);
    if (start >= 0) displayOffset = start + text.length;
    return {
      threadId: transcript.threadId, itemId: item.id, sourceText: text,
      sources: start < 0 ? [] : sources.filter(source => source.end > start && source.start < start + text.length)
        .map(source => ({ ...source, start: source.start - start, end: source.end - start })),
    };
  };
  if (!bubbles.length) return carriedCards.length || answerCards.length ? <>{carriedCards}{answerCards}</> : null;
  const attachments = unwrapWorkbenchSteerDisplayInput(ownInput).filter(isAttachmentPart);
  // The last bubble's copy joins the stamp's row right beneath it; its steer actions stay in its hover row.
  const stampCopyMarkdown = !delegate && startedAt !== null && Number.isFinite(startedAt) ? getUserMessageCopyMarkdown(bubbles.at(-1)!) : null;
  return (
    <>
      {carriedCards}
      {answerCards}
      <ThreadMessageAttachmentsContext value={attachments}>
        <section
          className="flex flex-col items-end gap-2 py-3"
          data-thread-user-message-state={isPendingInitial ? "pending-initial" : steerState ? `${steerState}-steer` : undefined}
        >
          {bubbles.map((bubble, bubbleIndex) => (
            <div className="group/thread-bubble relative w-fit max-w-[min(100%,42rem)]" key={`${item.id}:bubble:${bubbleIndex}`}>
              <ThreadSteerDecoration className="space-y-2 text-left" state={isPendingInitial ? "pending" : steerState}>
                {/* References lead the first bubble like its opening paragraph. */}
                {bubbleIndex === 0 ? <ComposerReferencePills references={references} /> : null}
                {bubble.map((content, index) => (
                  <ThreadUserInputLine componentContext={contextFor(content)}
                    key={`${item.id}:content:${bubbleIndex}:${index}:${content.type}`} input={content} />
                ))}
              </ThreadSteerDecoration>
              <ThreadBubbleCopyButton
                actions={steerState === "unsent" && bubbleIndex === bubbles.length - 1
                  ? <UndeliveredSteerActions items={sourceItems ?? [item]} />
                  : undefined}
                markdown={stampCopyMarkdown !== null && bubbleIndex === bubbles.length - 1 ? "" : getUserMessageCopyMarkdown(bubble)}
                side="right"
              />
            </div>
          ))}
          {delegate ? (
            <ThreadDelegateAttribution delegate={delegate} timestampSeconds={startedAt} />
          ) : (
            <ThreadMessageTimestamp
              actions={stampCopyMarkdown ? <ThreadBubbleCopyButton markdown={stampCopyMarkdown} placement="stamp" side="right" /> : undefined}
              align="right"
              className="-mt-1"
              timestampSeconds={startedAt}
            />
          )}
        </section>
      </ThreadMessageAttachmentsContext>
    </>
  );
}

/** Each sender's consecutive messages share one card, as their own steers would. */
function groupBySender(messages: readonly WorkbenchAgentMessage[]) {
  const groups: Array<[WorkbenchAgentMessage, ...WorkbenchAgentMessage[]]> = [];
  for (const message of messages) {
    const last = groups.at(-1);
    if (last?.[0].senderThreadId === message.senderThreadId) last.push(message);
    else groups.push([message]);
  }
  return groups;
}

/** Each steer keeps its attachments, and its `#N` mentions move past the steers' attachments before it. */
function mergeSteerUserMessages(items: readonly UserMessageItem[]): UserMessageItem {
  const first = items[0]!;
  const last = items.at(-1)!;
  return {
    ...last,
    content: joinUserInputs(items.map(item => unwrapWorkbenchSteerDisplayInput(item.content))),
    id: `${first.id}:through:${last.id}`,
  };
}

/** A merged steer's own words as the merged bubble shows them, so its thread components still find their source. */
function mergedSourceText(items: readonly UserMessageItem[]) {
  let attachments = 0;
  return items.map(source => {
    const before = attachments;
    attachments += source.content.filter(isAttachmentPart).length;
    const own = splitWorkbenchAgentMessageInput(readDelegatedInput(source.content)?.parts ?? source.content).rest
      .map(part => part.type === "text" ? offsetAttachmentReferences(part, before) : part);
    return { itemId: source.id, sourceText: getUserMessageCopyMarkdown(unwrapWorkbenchSteerDisplayInput(own)) };
  });
}

/** Answers, held or delivered, keep their own card; the steers between them merge as usual. */
export function ThreadUserMessageSequence ({ items, startedAt }: { items: readonly UserMessageItem[]; startedAt: number | null }) {
  // A personal agent's message keeps its own bubble so its attribution names only its words.
  const standsAlone = (item: UserMessageItem) => readHeldAnswer(item) !== null || readWorkbenchSteerAnswers(item.content).length > 0
    || readDelegatedInput(item.content) !== null;
  const runs: UserMessageItem[][] = [];
  for (const item of items) {
    const last = runs.at(-1);
    if (standsAlone(item) || !last || standsAlone(last[0]!)) runs.push([item]);
    else last.push(item);
  }
  return <>{runs.map(run => (
    <ThreadUserMessageItem item={run.length === 1 ? run[0]! : mergeSteerUserMessages(run)} key={run[0]!.id}
      sourceItems={run} startedAt={startedAt} />
  ))}</>;
}
