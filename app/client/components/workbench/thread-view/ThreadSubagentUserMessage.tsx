/*
 * Exports:
 * - ThreadMessageStep/useThreadMessageStep: the step box a message takes inside an activity card, sent and received, or
 *   null as a transcript row.
 * - ThreadMessageStepHeader: a message step's header line, at step-row size.
 * - default ThreadSubagentUserMessage: render a subagent-bound user prompt in the shared left-aligned message bubble; as a
 *   step inside an activity card it takes the card's step geometry instead of a transcript bubble's.
 */
"use client";

import { useContext, type ComponentType, type ReactNode } from "react";

import type { IconProps } from "../workbench-icons";
import { ThreadRowChromeContext } from "./thread-row-chrome";

/**
 * A message among a card's steps is a step box hugging its words, like a transcript bubble at step scale: sent ones on
 * the left, replies on the right, both up to the same width.
 */
const STEP_BOX = "w-fit max-w-[85%] space-y-1 rounded-lg bg-fg/4 px-3 py-1.5 text-left text-[0.92em]";

export interface ThreadMessageStep { incomingClassName: string; outgoingClassName: string }

export function useThreadMessageStep(): ThreadMessageStep | null {
  return useContext(ThreadRowChromeContext) === "step"
    ? { incomingClassName: `${STEP_BOX} ml-auto`, outgoingClassName: STEP_BOX }
    : null;
}

/** "Messaged Mira", "Mira sent a message": a step row's line, since the box is a step. */
export function ThreadMessageStepHeader({ Icon, incoming, name, verb }: {
  Icon: ComponentType<IconProps>;
  incoming: boolean;
  name: ReactNode;
  verb: string;
}) {
  return (
    <p className="m-0 flex flex-wrap items-center gap-x-2 leading-[1.6] text-fg/muted">
      <Icon className="shrink-0" size={16} />
      {incoming ? <>{name}<span>{verb}</span></> : <><span>{verb}</span>{name}</>}
    </p>
  );
}

export default function ThreadSubagentUserMessage ({ children }: { children: ReactNode }) {
  const step = useThreadMessageStep();
  if (step) return <div className={step.outgoingClassName}>{children}</div>;
  return (
    <section className="flex flex-col items-start py-3">
      <div className="w-full max-w-[42rem] rounded-[1.15rem] bg-fg/6 px-4 py-3 text-left">
        {children}
      </div>
    </section>
  );
}
