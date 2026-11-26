/*
 * Exports:
 * - default ThreadAgentMessageItem: render a cross-thread message as a disclosure naming the target thread button (in progress with a
 *   live duration while it delivers, then how long it took), with a left-aligned user-style bubble.
 * - ThreadAgentMessageTarget: render a sent message's destination as ThreadAgentReference draws it.
 * - ThreadAgentMessageBubble: render only the sent-message bubble, optionally with destination attribution (with its bot
 *   glyph among an activity card's steps).
 * - ThreadAgentMessageClaimAction: render a compact expandable release/adopt paragraph in a sent-message bubble.
 */
"use client";

import { useState, type ReactNode } from "react";

import type { RelatedThread } from "../../../workbench/thread/ThreadStore";
import type { ThreadAgentIdentitySubject } from "../../../workbench/thread/thread-subagents";
import { toWorkspaceDisplayPath } from "../../../workbench/markdown/markdown-links";
import { useProject } from "../use-projects";
import { isProjectDirectoryPath } from "../../../workbench/project/project-file-path";

import ProjectFilePath from "../ProjectFilePath";
import WorkbenchThreadButton from "../WorkbenchThreadButton";
import { BotCreateIcon, BotIcon, EllipsisIcon, SquareArrowRightEnterIcon, SquareArrowRightExitIcon } from "../workbench-icons";
import ThreadAgentReference from "./ThreadAgentReference";
import ThreadStepRow from "./ThreadStepRow";
import ThreadSubagentUserMessage, { ThreadMessageStepHeader, useThreadMessageStep } from "./ThreadSubagentUserMessage";
import { stepLabel, stepLabels } from "./thread-step";
import { tooltip } from "../../ui/tooltip-attributes";

const MESSAGE_LABELS = stepLabels("Messaging", "Messaged", "Failed to message");

interface ThreadAgentMessageTargetProps {
  fallbackName?: string | null;
  identity?: ThreadAgentIdentitySubject | null;
  /** The messaged thread, or `parent` of the messaging subagent; shown as a thread button once loaded. */
  target?: { relation: "self" | "parent"; threadId: string } | null;
  thread?: RelatedThread | null;
}

export function ThreadAgentMessageTarget({ fallbackName, identity, target, thread }: ThreadAgentMessageTargetProps) {
  return (
    <ThreadAgentReference
      fallbackName={fallbackName ?? null}
      identity={identity}
      relation={target?.relation}
      thread={thread}
      threadId={target?.threadId ?? null}
    />
  );
}

export function ThreadAgentMessageBubble({
  children,
  recipient,
  verb = "Messaged",
}: {
  children: ReactNode;
  recipient?: ReactNode;
  /** What the message did to its recipient, such as creating it. */
  verb?: string;
}) {
  const step = useThreadMessageStep();
  if (step) {
    // Among a card's steps the header reads like a step: its bot glyph, in the step header style.
    return (
      <ThreadSubagentUserMessage>
        {recipient ? <ThreadMessageStepHeader Icon={verb.startsWith("Creat") ? BotCreateIcon : BotIcon} incoming={false} name={recipient} verb={verb} /> : null}
        {children}
      </ThreadSubagentUserMessage>
    );
  }
  return (
    <ThreadSubagentUserMessage>
      {recipient ? (
        <div className="space-y-1.5">
          <p className="m-0 flex flex-wrap items-center gap-x-1.5 text-[0.78em] font-medium leading-[1.5] text-fg/muted">
            <span>{verb}</span>
            {recipient}
          </p>
          {children}
        </div>
      ) : children}
    </ThreadSubagentUserMessage>
  );
}

export function ThreadAgentMessageClaimAction({
  action,
  paths,
}: {
  action: "adopt" | "release";
  paths: readonly string[];
}) {
  const project = useProject.contextual();
  const [showAll, setShowAll] = useState(false);
  const visiblePaths = showAll ? paths : paths.slice(0, 3);
  const actionLabel = action === "adopt" ? "Adopted claims from subagent" : "Released claims to subagent";
  const filesLabel = action === "adopt" ? "adopted files" : "released files";
  return (
    <p
      aria-label={actionLabel}
      className="m-0 flex flex-wrap items-center gap-1.5 text-[0.78em] leading-[1.5] text-fg/muted"
    >
      <span className="inline-flex shrink-0" aria-hidden="true">
        {action === "adopt"
          ? <SquareArrowRightExitIcon className="-scale-x-100" size={16} />
          : <SquareArrowRightEnterIcon size={16} />}
      </span>
      {visiblePaths.map((filePath) => {
        const displayPath = project?.displayPath(filePath) ?? toWorkspaceDisplayPath(filePath, {}) ?? filePath;
        return (
          <ProjectFilePath
            className="min-w-0 max-w-full"
            key={filePath}
            path={displayPath}
            targetType={isProjectDirectoryPath(displayPath, project?.filePaths ?? []) ? "directory" : "file"}
          />
        );
      })}
      {paths.length > 3 ? (
        <button
          type="button"
          aria-expanded={showAll}
          aria-label={showAll ? `Show fewer ${filesLabel}` : `Show all ${filesLabel}`}
          className="inline-flex size-6 items-center justify-center rounded-full text-fg/muted transition-colors hover:bg-fg/7 hover:text-text focus-visible:bg-fg/7 focus-visible:text-text focus-visible:outline-none motion-reduce:transition-none"
          onClick={() => setShowAll((current) => !current)}
          {...tooltip(showAll ? `Show fewer ${filesLabel}` : `Show all ${filesLabel}`)}
        >
          <EllipsisIcon size={16} />
        </button>
      ) : null}
    </p>
  );
}

export default function ThreadAgentMessageItem ({
  children,
  durationMs = null,
  sending = false,
  ...targetProps
}: ThreadAgentMessageTargetProps & {
  children: ReactNode;
  /** How long delivery has taken, live while it is still sending. */
  durationMs?: number | null;
  sending?: boolean;
}) {
  const state = sending ? "inProgress" : "completed";
  return (
    <ThreadStepRow
      icon={<BotIcon size={16} />}
      label={stepLabel(MESSAGE_LABELS, state)}
      progress={{ durationMs, state }}
      subject={<ThreadAgentMessageTarget {...targetProps} />}
    >
      <ThreadAgentMessageBubble>{children}</ThreadAgentMessageBubble>
    </ThreadStepRow>
  );
}
