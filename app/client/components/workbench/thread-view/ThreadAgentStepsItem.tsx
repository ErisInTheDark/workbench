/*
 * Exports:
 * - AgentStepList: an agent's step checklist, each step marked by status; optionally marking what one update changed, or with
 *   steps as buttons.
 * - default ThreadAgentStepsItem: one update of an agent's own step checklist (Antigravity's `update_steps`) in the transcript:
 *   what it changed against the list before it, opening into the whole list; the given fallback when it cannot be read.
 */
"use client";

import { Fragment, type ReactNode } from "react";

import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import {
  readAgentSteps, reportAgentStepChanges, type AgentStep, type AgentStepStatus,
} from "workbench-shared/workbench/thread/agent-steps";
import { ArrowUpIcon, CheckIcon, CircleDotIcon, CircleIcon, ClipboardListIcon, MinusIcon, XIcon } from "../workbench-icons";
import ShimmerText from "../../ui/ShimmerText";
import ThreadStepRow from "./ThreadStepRow";

const MARKER: Record<AgentStepStatus, { icon: (size: 12 | 14) => ReactNode; label: string; verb: string }> = {
  completed: { icon: size => <CheckIcon className="text-success" size={size} />, label: "Done", verb: "Finished" },
  inProgress: { icon: size => <CircleDotIcon className="text-accent" size={size} />, label: "In progress", verb: "Started" },
  pending: { icon: size => <CircleIcon className="text-fg/muted" size={size} />, label: "Pending", verb: "Reopened" },
  skipped: { icon: size => <MinusIcon className="text-fg/muted" size={size} />, label: "Skipped", verb: "Skipped" },
  failed: { icon: size => <XIcon className="text-danger" size={size} />, label: "Failed", verb: "Failed" },
};

type AgentStepChange = AgentStepStatus | "added";

/** What one update did to the list, so the list it opens into can point those steps out: each changed step's new status, or added. */
type AgentStepChanges = { changed: ReadonlyMap<string, AgentStepChange>; dropped: readonly AgentStep[] };

/** Each change kind's tint, matching its status marker; added steps are new, so accent. */
const CHANGE_TINT: Record<AgentStepChange, string> = {
  completed: "bg-success/10", failed: "bg-danger/10", inProgress: "bg-accent/10", added: "bg-accent/10",
  skipped: "bg-fg/6", pending: "bg-fg/6",
};

const ICON_OFFSET = "mt-[calc(0.2rem*var(--transcript-scale))]";

function StepTitle({ live, step }: { live: boolean; step: AgentStep }) {
  const settled = step.status === "completed" || step.status === "skipped";
  return (
    <span className={`
      min-w-0 break-words
      ${step.status === "inProgress" ? "font-medium text-text" : step.status === "failed" ? "text-danger" : settled ? "text-fg/muted" : "text-text"}
    `}><ShimmerText shimmering={live && step.status === "inProgress"}>{step.title}</ShimmerText></span>
  );
}

/**
 * `live`: the agent is working right now, so its step in progress shimmers like other live activity.
 * `changes`: steps this update changed are tinted, and steps it dropped are listed struck through.
 * `onPick`: steps become buttons, such as jumping to where each last changed; steps it returns no action for stay plain.
 */
export function AgentStepList({ changes, live = false, onPick, steps }: {
  changes?: AgentStepChanges;
  live?: boolean;
  onPick?: (step: AgentStep) => (() => void) | null;
  steps: readonly AgentStep[];
}) {
  return (
    <ul aria-label="Steps" className="m-0 flex list-none flex-col gap-1 p-0 text-[length:calc(0.86rem*var(--transcript-scale))] leading-[1.5]">
      {steps.map((step, index) => {
        const change = changes?.changed.get(step.title);
        const pick = onPick?.(step) ?? null;
        const content = <>
          <span aria-label={MARKER[step.status].label} className={`${ICON_OFFSET} flex shrink-0`} role="img">{MARKER[step.status].icon(14)}</span>
          <StepTitle live={live} step={step} />
        </>;
        return (
          <li
            className={`flex min-w-0 items-start gap-2 ${change ? `-mx-1.5 rounded-md px-1.5 ${CHANGE_TINT[change]}` : ""}`}
            key={`${index}:${step.title}`}
          >
            {pick ? (
              <button
                className={`
                  group -mx-1.5 flex min-w-0 flex-1 cursor-pointer items-start gap-2 rounded-md px-1.5 text-left
                  transition-colors duration-surface-exit ease-surface hover:bg-fg/5 hover:duration-surface motion-reduce:transition-none
                `}
                onClick={pick}
                type="button"
              >
                {content}
                <ArrowUpIcon
                  aria-hidden="true"
                  className={`
                    ${ICON_OFFSET} ml-auto shrink-0 text-fg/muted opacity-0 transition-opacity duration-surface-exit ease-surface
                    group-hover:opacity-100 group-hover:duration-surface motion-reduce:transition-none
                  `}
                  size={14}
                />
              </button>
            ) : content}
          </li>
        );
      })}
      {changes?.dropped.map(step => (
        <li className="-mx-1.5 flex min-w-0 items-start gap-2 rounded-md bg-danger/6 px-1.5 text-fg/muted" key={`dropped:${step.title}`}>
          <span aria-label="Dropped" className={`${ICON_OFFSET} flex shrink-0`} role="img"><MinusIcon className="text-fg/muted" size={14} /></span>
          <span className="min-w-0 break-words line-through">{step.title}</span>
        </li>
      ))}
    </ul>
  );
}

/** What one update changed, on one line: an icon and verb per kind of change, naming the step only when it changed just one. */
function ChangeLine({ previous, steps }: { previous: readonly AgentStep[] | undefined; steps: readonly AgentStep[] }) {
  if (!previous) {
    return <span className="flex min-w-0 items-center gap-1.5">
      <span className="shrink-0">Planned</span>
      <span className="min-w-0 truncate font-medium text-text">{`${steps.length} ${steps.length === 1 ? "step" : "steps"}`}</span>
    </span>;
  }
  const { added, moved, removed } = reportAgentStepChanges(previous, steps);
  const groups = new Map<AgentStepChange | "removed", AgentStep[]>();
  for (const step of moved) {
    const key = added.includes(step) ? "added" : step.status;
    groups.set(key, [...groups.get(key) ?? [], step]);
  }
  if (removed.length) groups.set("removed", removed);
  const single = moved.length + removed.length === 1;
  return <span className="flex min-w-0 items-center gap-2 overflow-hidden">
    {[...groups].map(([key, group], index) => (
      <Fragment key={key}>
        {index ? <span aria-hidden="true" className="shrink-0">·</span> : null}
        <span className="inline-flex min-w-0 items-center gap-1">
          {key === "added" || key === "removed" ? null : <span aria-hidden="true" className="flex shrink-0">{MARKER[key].icon(12)}</span>}
          <span className="shrink-0">{key === "added" ? "Added" : key === "removed" ? "Dropped" : MARKER[key].verb}</span>
          <span className="truncate font-medium text-text">
            {single ? group[0]!.title : `${group.length} ${group.length === 1 ? "step" : "steps"}`}
          </span>
        </span>
      </Fragment>
    ))}
  </span>;
}

export default function ThreadAgentStepsItem({ fallback, item }: { fallback: ReactNode; item: ThreadItem }) {
  const args = readAgentSteps(item);
  if (!args) return <>{fallback}</>;
  const { previous, steps } = args;
  const reported = reportAgentStepChanges(previous, steps);
  // An update that only started a step says nothing the live status doesn't, so it leaves no line.
  if (!reported.any) return null;
  const changes = previous ? {
    changed: new Map(reported.moved.map(step => [step.title, reported.added.includes(step) ? "added" as const : step.status])),
    dropped: reported.removed,
  } : undefined;
  return (
    <ThreadStepRow icon={<ClipboardListIcon size={16} />} summary={<ChangeLine previous={previous} steps={steps} />}>
      <AgentStepList changes={changes} steps={steps} />
    </ThreadStepRow>
  );
}
