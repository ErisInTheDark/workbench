/*
 * Exports:
 * - default ThreadContextCompactionItem: render compaction activity, outcome, and elapsed duration in one label; a Workbench
 *   compaction's label opens onto the agent's work producing the handoff and the handoff its fresh session received, with
 *   included tool results collapsed. A cold-cache compaction's label reads as recovery and opens straight onto the recovery work.
 */
"use client";

import type { ReactNode } from "react";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { isRecoveredCompactionHandoff, splitCompactionHandoff } from "workbench-shared/workbench/thread/thread-compaction-handoff";

import Disclosure from "../../ui/Disclosure";
import MarkdownRender from "../../ui/MarkdownRender";
import { shimmerTextClassName } from "../../../tailwind/shimmer-text-classes";
import { formatDuration } from "workbench-shared/workbench/format-duration";
import { useThreadLiveDuration } from "./use-thread-live-duration";

type ContextCompactionItem = Extract<ThreadItem, { type: "contextCompaction" }>;

const SECTION_SUMMARY_CLASS = "text-[0.92em] font-medium leading-[1.6]";

export default function ThreadContextCompactionItem ({
  isActive,
  item,
  startedAt = null,
  completedAt = null,
  work = null,
}: {
  isActive: boolean;
  item: ContextCompactionItem;
  startedAt?: number | null;
  completedAt?: number | null;
  /** The agent's work producing the handoff; null for compactions that ran without it. */
  work?: ReactNode;
}) {
  const durationMs = startedAt === null ? null
    : completedAt !== null ? Math.max(0, completedAt - startedAt)
    : isActive ? 0 : null;
  const visibleDurationMs = useThreadLiveDuration(durationMs, isActive ? startedAt : null);
  const duration = formatDuration(visibleDurationMs ?? null);
  const recovered = item.handoff !== undefined && isRecoveredCompactionHandoff(item.handoff.text);
  const label = recovered
    ? isActive ? "Recovering context" : item.status === "failed" ? "Context recovery failed" : "Context recovered"
    : isActive ? "Compacting context" : item.status === "failed" ? "Context compaction failed" : "Context compacted";
  const line = (
    <div
      className={`
        flex items-center gap-2 text-[0.9em]
        ${isActive ? "" : "italic text-fg/muted"}
      `}
      title={item.id}
    >
      <div className="h-[1px] grow bg-fg/muted opacity-10" />
      <p className={isActive ? `${shimmerTextClassName} m-0 text-[0.92em] font-medium leading-[1.6]` : "m-0 text-[0.92em] leading-[1.6]"}>
        {label}
        {duration ? ` ${duration}` : ""}
      </p>
      <div className="h-[1px] grow bg-fg/muted opacity-10" />
    </div>
  );
  if (!work && (!item.handoff || recovered)) return <section className="py-2">{line}</section>;
  if (recovered) {
    return (
      <section className="py-2">
        <Disclosure contentClassName="flex flex-col gap-1 pt-2" hideChevron stateId={`compaction:${item.id}`} summary={line}>
          <div className="flex flex-col gap-1 py-1 pl-6">{work}</div>
        </Disclosure>
      </section>
    );
  }
  return (
    <section className="py-2">
      <Disclosure contentClassName="flex flex-col gap-1 pt-2" hideChevron stateId={`compaction:${item.id}`} summary={line}>
        {work ? (
          <Disclosure defaultOpen={isActive} stateId={`compaction-work:${item.id}`} summary={<span className={SECTION_SUMMARY_CLASS}>Generated handoff</span>}>
            <div className="flex flex-col gap-1 py-1 pl-6">{work}</div>
          </Disclosure>
        ) : null}
        {item.handoff ? (
          <Disclosure stateId={`compaction-handoff:${item.id}`} summary={<span className={SECTION_SUMMARY_CLASS}>Received handoff</span>}>
            <ThreadCompactionHandoff compactionId={item.id} text={item.handoff.text} />
          </Disclosure>
        ) : null}
      </Disclosure>
    </section>
  );
}

function ThreadCompactionHandoff ({ compactionId, text }: { compactionId: string; text: string }) {
  return (
    <div className="flex flex-col gap-1 py-1 pl-6 text-[0.92em]">
      {splitCompactionHandoff(text).map((part, index) => part.kind === "text" ? (
        <MarkdownRender key={index} markdown={part.text} />
      ) : (
        <Disclosure key={index} stateId={`compaction-result:${compactionId}:${part.itemId}`} summary={<span className="font-mono text-[0.9em]">Tool result {part.itemId}</span>}>
          <pre className="m-0 max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-fg/4 p-2 font-mono text-[0.85em]">{part.text}</pre>
        </Disclosure>
      ))}
    </div>
  );
}
