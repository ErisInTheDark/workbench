/*
 * Exports:
 * - default ThreadActivityCoordinationRows: an activity card's "Coordinated with" row under its chips, naming every agent
 *   the run coordinated with, each followed by its lifecycle in the card (created, ended, or created then ended).
 */
"use client";

import type { ComponentType } from "react";

import { resolveWorkbenchSubagentCommandTargets } from "../../../workbench/thread/thread-subagents";
import { ArrowRightIcon, BotCreateIcon, BotIcon, BotSettleIcon, BotStopIcon, type IconProps } from "../workbench-icons";
import { useTranscript } from "../use-transcript";
import ThreadAgentReference from "./ThreadAgentReference";
import { ThreadInlineList } from "./ThreadAgentNameList";
import { ThreadStepEntryAnimation } from "./ThreadRevealText";
import type { ActivitySegment } from "./thread-render-blocks";
import { getActivitySegmentItems } from "./thread-activity-runs";
import {
  getCoordinationHistories, getCoordinationLifecyclePath, type CoordinationHistory, type CoordinationMarker,
} from "./thread-activity-coordination";

const MARKER_ICONS: Record<CoordinationMarker, ComponentType<IconProps>> = {
  created: BotCreateIcon, settled: BotSettleIcon, stopped: BotStopIcon, then: ArrowRightIcon,
};

function AgentName({ history }: { history: CoordinationHistory }) {
  const transcript = useTranscript();
  const { target } = history;
  if (target.kind === "parent" || !target.value) {
    return <ThreadAgentReference fallbackName="parent" relation="parent" threadId={transcript.threadId} />;
  }
  const resolved = resolveWorkbenchSubagentCommandTargets(transcript, [{ kind: target.kind, value: target.value }])[0];
  return (
    <ThreadAgentReference
      fallbackName={resolved?.fallbackName ?? target.value}
      identity={resolved?.identity}
      thread={resolved?.threadId ? transcript.relatedThreadsById[resolved.threadId] : undefined}
      threadId={resolved?.threadId ?? null}
    />
  );
}

/**
 * `currentItemId` is the step the card's status shows: the row names only what came before it, so it never announces the
 * call still running or just shown. `animateEntries`: the row enters like a new step, and a joining name ticks in.
 */
export default function ThreadActivityCoordinationRows({ animateEntries, currentItemId, segments }: {
  animateEntries: boolean;
  currentItemId: string | null;
  segments: readonly ActivitySegment[];
}) {
  const transcript = useTranscript();
  const items = segments.flatMap(segment => segment.kind === "coordination" || segment.kind === "coordinationSteps" ? getActivitySegmentItems(segment) : [])
    .filter(item => item.id !== currentItemId);
  const histories = getCoordinationHistories(items, transcript);
  if (!histories.length) return null;
  const tick = animateEntries ? "inline-block animate-tick motion-reduce:animate-none" : "";
  const names = histories.map(history => {
    const path = getCoordinationLifecyclePath(history.verbs);
    return {
      key: history.key,
      label: (
        <span className={`inline-flex items-center gap-1 align-bottom ${tick}`}>
          <AgentName history={history} />
          {path.length ? (
            <span className="inline-flex items-center gap-0.5 text-fg/muted">
              {path.map((marker, index) => {
                const Icon = MARKER_ICONS[marker];
                return <Icon className="shrink-0" key={index} size={14} />;
              })}
            </span>
          ) : null}
        </span>
      ),
    };
  });
  return (
    // Padding, not margin: as the card's last child a margin would escape its tint.
    <div className="-mt-1 pb-2 text-[0.86em] leading-[1.6] text-fg/muted">
      <ThreadStepEntryAnimation className="flex min-w-0 items-center gap-1.5 whitespace-nowrap" play={animateEntries}>
        <BotIcon className="shrink-0" size={14} />
        <span className="shrink-0">Coordinated with</span>
        <span className="min-w-0 truncate text-text"><ThreadInlineList items={names} /></span>
      </ThreadStepEntryAnimation>
    </div>
  );
}
