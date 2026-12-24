/*
 * Exports:
 * - default ThreadQuestionnaireAnswerPairs: each question's prompt above its markdown answer bubble, a reaction question's picks as
 *   chips above its note's; an undelivered answer wears the steer delivery decoration, with its actions beside the last bubble, and a
 *   personal agent's answer names it under the last bubble. Its `#N` mentions preview the answer's attachments.
 * - ThreadAskedSummaryLine: an answered questionnaire's summary line, with a jump back to where a background one was asked.
 */
"use client";

import type { ReactNode } from "react";
import type { QuestionnaireTranscriptPair } from "workbench-shared/workbench/thread/thread-questionnaire-transcript";
import type { ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { isAttachmentPart } from "workbench-shared/workbench/thread/attachment-references";
import { ThreadMessageAttachmentsContext } from "./ThreadAttachmentMention";
import ThreadDelegateAttribution from "./ThreadDelegateAttribution";
import MarkdownRender from "../../ui/MarkdownRender";
import ThreadBubbleCopyButton from "./ThreadBubbleCopyButton";
import { ThreadReactionChips } from "./ThreadReactionPicker";
import ThreadMessageTimestamp from "./ThreadMessageTimestamp";
import ThreadQuestionnaireJumpButton from "./ThreadQuestionnaireJumpButton";
import ThreadSteerDecoration, { type ThreadSteerState } from "./ThreadSteerDecoration";

/** An answered questionnaire's "Asked: ..." line, with a jump back to where a background one was asked. */
export function ThreadAskedSummaryLine({ askedAfterItemId, children, insideDisclosure = false }: {
  askedAfterItemId: string | null;
  children: ReactNode;
  /** In a disclosure's summary the jump must not also toggle it. */
  insideDisclosure?: boolean;
}) {
  return (
    <div className="flex min-w-0 items-start gap-2">
      <div className="min-w-0 flex-1">{children}</div>
      {askedAfterItemId ? (
        // 2rem button against the 1.6em summary line.
        <span
          className="-my-[calc((2rem_-_1.6em)/2)] shrink-0"
          onClick={insideDisclosure ? event => event.preventDefault() : undefined}
        >
          <ThreadQuestionnaireJumpButton itemId={askedAfterItemId} />
        </span>
      ) : null}
    </div>
  );
}

/**
 * Every answer bubble renders its markdown the same way, held, delivered or in history. A reaction question's picks sit above its
 * note's bubble as chips wearing the delivery state; picks alone carry the actions beside them.
 */
export default function ThreadQuestionnaireAnswerPairs ({
  actions,
  answeredAt,
  attachments,
  delegate = null,
  deliveryState = null,
  pairs,
}: {
  actions?: ReactNode;
  answeredAt: number | null;
  /** What the answer attached, in the order its `#N` mentions number them; absent keeps the surrounding message's. */
  attachments?: readonly UserInput[];
  /** The personal agent that answered for the user, named under the last answer. */
  delegate?: ThreadDelegate | null;
  deliveryState?: ThreadSteerState;
  pairs: readonly QuestionnaireTranscriptPair[];
}) {
  if (!pairs.length) {
    return null;
  }
  const answeredSeconds = answeredAt === null ? null : answeredAt / 1_000;
  const timestamp = <ThreadMessageTimestamp align="right" timestampSeconds={answeredSeconds} />;

  const answer = (
    <div className="mt-2 flex w-full flex-col gap-2">
      {pairs.map((pair, index) => {
        const isLast = index === pairs.length - 1;
        const bubbleMarkdown = pair.reaction ? pair.reaction.note : pair.answerMarkdown;
        return (
          <div key={`pair:${index}`} className="flex w-full flex-col gap-1.5">
            {pair.promptText ? (
              <div className="max-w-[34rem] whitespace-pre-wrap break-words text-[0.86em] leading-[1.55] text-text">
                {pair.promptText}
              </div>
            ) : null}
            {pair.reaction?.picked.length ? (
              <div className="flex items-center justify-end gap-2">
                {isLast && !bubbleMarkdown ? actions : null}
                <ThreadReactionChips deliveryState={deliveryState} picked={pair.reaction.picked} />
              </div>
            ) : null}
            {bubbleMarkdown ? (
              <div className="group/thread-bubble relative ml-auto w-fit max-w-[min(42rem,86%)]">
                <ThreadSteerDecoration className="text-left leading-[1.55] text-text" state={deliveryState}>
                  <MarkdownRender
                    className="text-[0.98em] leading-[1.55] [&_h3]:mb-[0.2em] [&_h3]:text-[1.15em] [&_p]:leading-[1.55]"
                    markdown={bubbleMarkdown}
                  />
                </ThreadSteerDecoration>
                <ThreadBubbleCopyButton actions={isLast ? actions : undefined} markdown={pair.answerMarkdown} side="right" />
              </div>
            ) : null}
            {isLast && delegate ? (
              <ThreadDelegateAttribution delegate={delegate} timestampSeconds={answeredSeconds} />
            ) : timestamp}
          </div>
        );
      })}
    </div>
  );
  return attachments
    ? <ThreadMessageAttachmentsContext value={attachments.filter(isAttachmentPart)}>{answer}</ThreadMessageAttachmentsContext>
    : answer;
}
