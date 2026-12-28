/*
 * Exports:
 * - default ThreadContextCompactionItem: render compaction activity, outcome, and elapsed duration in one label, with its
 *   finishing time on hover; a Workbench
 *   compaction's label opens onto the agent's work producing the handoff and the handoff its fresh session received, one disclosure
 *   per section with the narrative rendered as Thread Recall shows it and included tool results collapsed. A cold-cache compaction's
 *   label reads as recovery and opens onto the automatic handoff it received, then the recovery work. A provider-switching
 *   compaction shows the profile change beneath its label. A provider's own in-place compaction names that provider and opens onto
 *   its summary turn.
 */
"use client";

import type { ReactNode } from "react";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import {
  isRecoveredCompactionHandoff, splitCompactionHandoff, type CompactionHandoffPart, type CompactionHandoffSection,
} from "workbench-shared/workbench/thread/thread-compaction-handoff";

import Disclosure from "../../ui/Disclosure";
import { tooltip } from "../../ui/tooltip-attributes";
import { formatLongTimestamp } from "./thread-view-formatters";
import { formatHarnessLabel } from "./harness-label";
import ThreadProfileChange from "./ThreadProfileChange";
import ThreadRecallOutput from "./ThreadRecallOutput";
import ThreadRecallItem from "./transcript/ThreadRecallItem";
import ShimmerText from "../../ui/ShimmerText";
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
  const failed = !isActive && item.status === "failed";
  const switching = item.providerSwitch ?? null;
  const inPlace = item.inPlace ?? null;
  const label = recovered
    ? isActive ? "Recovering context" : failed ? "Context recovery failed" : "Context recovered"
    : isActive ? "Compacting context" : failed ? "Context compaction failed"
    : inPlace ? `Context compacted by ${formatHarnessLabel(inPlace.harness)}` : "Context compacted";
  const textClassName = `m-0 text-[0.92em] leading-[1.6] ${isActive ? "font-medium" : ""}`;
  const rule = <div className="h-[1px] grow bg-fg/muted opacity-10" />;
  const lineClassName = `
    flex items-center gap-2 text-[0.9em]
    ${isActive ? "" : "italic text-fg/muted"}
  `;
  const timed = `${duration ? ` ${duration}` : ""}`;
  const when = completedAt === null ? null : formatLongTimestamp(completedAt);
  const plainLine = (
    <div className={lineClassName} {...tooltip(when, { placement: "top" })}>
      {rule}
      <p className={textClassName}><ShimmerText shimmering={isActive}>{label}{timed}</ShimmerText></p>
      {rule}
    </div>
  );
  const line = switching ? (
    <div className="flex flex-col gap-0.5">
      {plainLine}
      <div className="flex justify-center text-[0.84em] text-fg/muted">
        <ThreadProfileChange from={switching.from} to={switching.to} />
      </div>
    </div>
  ) : plainLine;
  if (!work && !item.handoff) return <section className="py-2">{line}</section>;
  const workSection = work ? (
    <Disclosure defaultOpen={isActive} stateId={`compaction-work:${item.id}`} summary={<span className={SECTION_SUMMARY_CLASS}>{recovered ? "Recovery work" : inPlace ? "Summary" : "Generated handoff"}</span>}>
      <div className="flex flex-col gap-1 py-1 pl-6">{work}</div>
    </Disclosure>
  ) : null;
  const handoffSection = item.handoff ? (
    <Disclosure stateId={`compaction-handoff:${item.id}`} summary={<span className={SECTION_SUMMARY_CLASS}>Received handoff</span>}>
      <ThreadCompactionHandoff compactionId={item.id} text={item.handoff.text} />
    </Disclosure>
  ) : null;
  return (
    <section className="py-2">
      <Disclosure contentClassName="flex flex-col gap-1 pt-2" hideChevron stateId={`compaction:${item.id}`} summary={line}>
        {recovered ? <>{handoffSection}{workSection}</> : <>{workSection}{handoffSection}</>}
      </Disclosure>
    </section>
  );
}

const SECTION_LABELS: Record<CompactionHandoffSection, string> = {
  narrative: "Narrative",
  results: "Tool results",
  notes: "Notes",
  state: "Thread state",
};

/** Narrative records and prose read as Thread Recall shows them; anything else stays Markdown. */
function renderRecallText(text: string) {
  return <ThreadRecallOutput markdown={text} renderRecord={record => <ThreadRecallItem record={record} />} />;
}

function ThreadCompactionHandoffPart ({ compactionId, part }: { compactionId: string; part: CompactionHandoffPart }) {
  if (part.kind === "text") return renderRecallText(part.text);
  return (
    <Disclosure stateId={`compaction-result:${compactionId}:${part.itemId}`} summary={<span className="font-mono text-[0.9em]">Tool result {part.itemId}</span>}>
      <pre className="m-0 max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-fg/4 p-2 font-mono text-[0.85em]">{part.text}</pre>
    </Disclosure>
  );
}

function ThreadCompactionHandoff ({ compactionId, text }: { compactionId: string; text: string }) {
  return (
    <div className="flex flex-col gap-1 py-1 pl-6 text-[0.92em]">
      {splitCompactionHandoff(text).map((block, index) => block.kind === "section" ? (
        <Disclosure key={index} stateId={`compaction-section:${compactionId}:${block.name}`} summary={<span className={SECTION_SUMMARY_CLASS}>{SECTION_LABELS[block.name]}</span>}>
          <div className="flex flex-col gap-1 py-1 pl-6">
            {block.parts.map((part, partIndex) => <ThreadCompactionHandoffPart key={partIndex} compactionId={compactionId} part={part} />)}
          </div>
        </Disclosure>
      ) : (
        <ThreadCompactionHandoffPart key={index} compactionId={compactionId} part={block} />
      ))}
    </div>
  );
}
