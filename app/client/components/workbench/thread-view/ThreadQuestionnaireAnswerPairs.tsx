/*
 * Exports:
 * - default ThreadQuestionnaireAnswerPairs: each question's prompt above its answer bubble (markdown, or content the caller draws); an undelivered answer wears the steer
 *   delivery decoration, with its actions beside the last bubble.
 * - ThreadAskedSummaryLine: an answered questionnaire's summary line, with a jump back to where a background one was asked.
 */
"use client";

import type { ReactNode } from "react";

import MarkdownRender from "../../ui/MarkdownRender";
import ThreadBubbleCopyButton from "./ThreadBubbleCopyButton";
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

export default function ThreadQuestionnaireAnswerPairs ({
  actions,
  answeredAt,
  deliveryState = null,
  pairs,
}: {
  actions?: ReactNode;
  answeredAt: number | null;
  deliveryState?: ThreadSteerState;
  /** `answer` replaces the rendered markdown inside the bubble; copying still takes the markdown. */
  pairs: Array<{ answerMarkdown: string; promptText: string; answer?: ReactNode }>;
}) {
  if (!pairs.length) {
    return null;
  }

  return (
    <div className="mt-2 flex w-full flex-col gap-2">
      {pairs.map((pair, index) => (
        <div key={`pair:${index}`} className="flex w-full flex-col gap-1.5">
          {pair.promptText ? (
            <div className="max-w-[34rem] whitespace-pre-wrap break-words text-[0.86em] leading-[1.55] text-text">
              {pair.promptText}
            </div>
          ) : null}
          <div className="group/thread-bubble relative ml-auto w-fit max-w-[min(42rem,86%)]">
            <ThreadSteerDecoration className="text-left leading-[1.55] text-text" state={deliveryState}>
              {pair.answer ?? (
                <MarkdownRender
                  className="text-[0.98em] leading-[1.55] [&_h3]:mb-[0.2em] [&_h3]:text-[1.15em] [&_p]:leading-[1.55]"
                  markdown={pair.answerMarkdown}
                />
              )}
            </ThreadSteerDecoration>
            <ThreadBubbleCopyButton actions={index === pairs.length - 1 ? actions : undefined} markdown={pair.answerMarkdown} side="right" />
          </div>
          <ThreadMessageTimestamp align="right" timestampSeconds={answeredAt === null ? null : answeredAt / 1_000} />
        </div>
      ))}
    </div>
  );
}
