/*
 * Exports:
 * - default ThreadTaskSlice: a task the thread's agent sliced up to the user after the provider stopped its response. The stop
 *   report is its collapsible header, with Done and Drop while pending; the body names the task and the files it holds, then a
 *   flush composer (editable brief, the project's saved slice profile ribbon, send) or, until the user stops it, the one locked
 *   subagent running it. Resolved, it collapses to a record of how it ended.
 * - ThreadTaskSliceRecord: the `task slice` call in the transcript: a step line while pending, the resolved slice's record after.
 */
"use client";

import { useState } from "react";

import type { ThreadPayload, WorkbenchHarness, WorkbenchListModelsOptions, WorkbenchModelOption } from "workbench-shared/types";
import { ProjectIdSchema, ThreadReferenceSchema, type ProjectId } from "workbench-shared/workbench/identity";
import type { getThreadMcpToolCallOutcome } from "../../../workbench/thread/thread-command-matchers";
import { useThread } from "../use-thread";
import { stepLabel, stepLabels } from "./thread-step";
import ThreadStepRow from "./ThreadStepRow";
import { isWorkbenchTaskSlicePending, type WorkbenchTaskSlice } from "workbench-shared/workbench/thread/thread-task-slice";
import { shimmerTextClassName } from "../../../tailwind/shimmer-text-classes";
import Disclosure from "../../ui/Disclosure";
import FlushTextArea from "../../ui/FlushTextArea";
import MarkdownRender from "../../ui/MarkdownRender";
import PrimaryButton from "../../ui/PrimaryButton";
import Tabs from "../../ui/Tabs";
import Tooltip from "../../ui/Tooltip";
import ProjectFilePath from "../ProjectFilePath";
import {
  CheckIcon, LoaderIcon, PennantIcon, PennantOffIcon, SendHorizontalIcon, ShieldAlertIcon, SquareIcon, XIcon,
} from "../workbench-icons";
import { SubagentTabLink, type SubagentTab } from "./ThreadAgentTabs";
import useThreadComposerSettings from "./use-thread-composer-settings";

const DROP_HOLD_MS = 700;
const PAD = "px-4";
const NO_DIRECT_EDITS = { model: () => {}, reasoningEffort: () => {}, serviceTier: () => {}, agent: () => {} };

function outcomeLabel(slice: WorkbenchTaskSlice, runName: string | null) {
  switch (slice.state) {
    case "pending": return null;
    case "completed": return `Completed by ${runName ?? "a subagent"}`;
    case "doneByUser": return "Done by you";
    case "dropped": return "Dropped";
  }
}

function StopHeader({ agentName, onDone, onDrop, outcome, slice }: {
  agentName: string;
  onDone: () => void;
  onDrop: () => void;
  outcome: string | null;
  slice: WorkbenchTaskSlice;
}) {
  const stop = slice.stop;
  const provider = stop?.provider ?? "The provider";
  const reason = stop?.explanation ?? (stop?.category ? null : `${provider} gave no reason.`);
  return (
    <div className="flex min-w-0 items-center gap-3 text-[0.86em] leading-[1.6]">
      <div className="min-w-0 flex-1">
        <p className="m-0 flex flex-wrap items-center gap-x-2">
          <span className="font-semibold text-text">{provider} stopped {agentName}&apos;s response.</span>
          {stop?.category ? (
            <span className="rounded-full bg-amber-500/15 px-2 py-px text-[0.92em] text-amber-800 dark:text-amber-200">{stop.category}</span>
          ) : null}
        </p>
        {reason ? <p className="m-0 text-fg/muted">{reason}</p> : null}
      </div>
      {outcome ? <span className="shrink-0 text-fg/muted">{outcome}</span> : (
        <span className="flex shrink-0 items-center gap-1.5">
          <PrimaryButton onClick={onDone} shape="compact"><CheckIcon className="mr-1.5" size={14} />Done</PrimaryButton>
          <PrimaryButton holdToConfirmMs={DROP_HOLD_MS} onClick={onDrop} shape="compact" tone="danger"><XIcon className="mr-1.5" size={14} />Drop</PrimaryButton>
        </span>
      )}
    </div>
  );
}

function Claims({ claims, held }: { claims: readonly string[]; held: boolean }) {
  if (!claims.length) return null;
  const Icon = held ? PennantIcon : PennantOffIcon;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-1">
      <Tooltip content={held ? "Held by this slice; the agent cannot touch them until it resolves" : "Returned to the agent"} placement="top">
        <span aria-label={held ? "Held files" : "Returned files"} className="inline-flex size-5 shrink-0 items-center justify-center text-fg/muted" role="img" tabIndex={0}>
          <Icon size={16} />
        </span>
      </Tooltip>
      {claims.map(path => <ProjectFilePath className="max-w-full shrink" key={path} path={path} targetType="file" />)}
    </div>
  );
}

function Composer({ brief, fallbackHarness, onListModels, onStart, parentThreadId, projectId, subscribeModelUpdates }: {
  brief: string;
  fallbackHarness: WorkbenchHarness;
  onListModels: (harness: ThreadPayload["harness"], options?: WorkbenchListModelsOptions) => Promise<WorkbenchModelOption[]>;
  onStart: (profileId: string, brief: string) => Promise<void>;
  parentThreadId: string;
  projectId: ProjectId;
  subscribeModelUpdates?: (listener: (harness: ThreadPayload["harness"]) => void) => () => void;
}) {
  const [draft, setDraft] = useState(brief);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState("");
  const settings = useThreadComposerSettings({
    enabled: true, onListModels, projectId, subscribeModelUpdates,
    slot: { kind: "task-slice", projectId },
    // Every edit saves to the project's slice slot, so the next card starts on it.
    onSlotSettingsChange: () => {},
    // The model catalogue lives with the parent thread's daemon.
    source: { id: parentThreadId, harness: fallbackHarness, model: null, agentPath: null, reasoningEffort: null, serviceTier: null, direct: NO_DIRECT_EDITS },
  });
  const profile = settings.selectedProfile;
  const start = async () => {
    if (!profile || starting) return;
    setStarting(true);
    setError("");
    try {
      await onStart(profile.id, draft);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Starting the subagent failed.");
    } finally {
      setStarting(false);
    }
  };
  return (
    <div className={`bg-fg/4 ${PAD} py-3`}>
      <FlushTextArea
        ariaLabel="Slice brief"
        className="bg-transparent text-[0.9em] leading-relaxed text-text"
        multiline
        onChange={setDraft}
        value={draft}
      />
      <div className="mt-2 flex min-w-0 items-center justify-end gap-2">
        {settings.ribbon}
        <Tooltip content={profile ? `Start a locked subagent on ${profile.name}` : "Pick a saved profile to start a subagent"} placement="top">
          <span className="inline-flex">
            <PrimaryButton
              aria-label={profile ? `Start on ${profile.name}` : "Pick a profile to start"}
              disabled={!profile || !draft.trim() || starting}
              onClick={() => { void start(); }}
              pendingHalo={starting}
              shape="circle"
            >
              <SendHorizontalIcon size={20} />
            </PrimaryButton>
          </span>
        </Tooltip>
      </div>
      {error ? <p className="m-0 mt-2 text-[0.8em] text-danger" role="alert">{error}</p> : null}
      {settings.editor}
    </div>
  );
}

function Running({ fallbackHarness, getRunHref, onOpen, onStop, projectId, tab }: {
  fallbackHarness: WorkbenchHarness;
  getRunHref: (threadId: string) => string | undefined;
  onOpen: () => void;
  onStop: () => void;
  projectId: string;
  tab: SubagentTab;
}) {
  const activity = tab.subagent?.activity;
  const verb = activity?.kind === "reported" ? activity.runningCalls?.at(-1)?.label ?? null : null;
  return (
    <div className={`flex min-w-0 items-center gap-3 bg-fg/4 ${PAD} py-3`}>
      <div className="flex min-w-0 flex-1 items-center gap-3">
        <Tabs className="flex min-w-0 items-center" label="Slice subagent">
          <SubagentTabLink
            fallbackHarness={fallbackHarness}
            href={getRunHref(tab.id)}
            onSelect={onOpen}
            onTogglePin={() => {}}
            onToggleSettlement={() => {}}
            projectId={projectId}
            selected={false}
            tab={tab}
          />
        </Tabs>
        <span aria-live="polite" className="flex min-w-0 items-center gap-2 text-[0.92em] font-medium text-fg/muted">
          <LoaderIcon className="shrink-0" />
          <span className={`truncate ${shimmerTextClassName}`} key={verb ?? "working"}>{verb ?? "Working"}</span>
        </span>
      </div>
      <PrimaryButton aria-label={`Stop ${tab.subagent?.name ?? "subagent"}`} onClick={onStop} shape="circle">
        <SquareIcon size={16} />
      </PrimaryButton>
    </div>
  );
}

const SLICE_ID_PATTERN = /Task slice ([0-9a-f-]{36})/iu;
const NO_MODELS = async () => [];
const NOTHING = async () => {};

/**
 * The `task slice` call in the transcript: while the slice is pending (pinned under the transcript) or unknown, one step line;
 * once resolved, its closed record.
 */
export function ThreadTaskSliceRecord({ fallbackTitle, outcome, output, projectId, threadId }: {
  fallbackTitle: string;
  outcome: ReturnType<typeof getThreadMcpToolCallOutcome>;
  output: string;
  projectId: string;
  threadId: string;
}) {
  const sliceId = SLICE_ID_PATTERN.exec(output)?.[1] ?? null;
  const thread = useThread(projectId, { kind: "provider", threadId: ThreadReferenceSchema.parse(threadId) });
  const slice = sliceId ? thread.head?.taskSlices?.find(candidate => candidate.id === sliceId) ?? null : null;
  if (!slice || isWorkbenchTaskSlicePending(slice) || !thread.head) {
    const state = outcome === "failed" ? "failed" : outcome === "inProgress" ? "inProgress" : "completed";
    return (
      <ThreadStepRow
        icon={<ShieldAlertIcon size={16} />}
        label={stepLabel(SLICE_LABELS, state)}
        progress={{ state }}
        subject={<span className="min-w-0 truncate">{slice?.title ?? fallbackTitle}{slice ? " · waiting on you" : ""}</span>}
      >
        {outcome === "failed" ? <p className="m-0 whitespace-pre-wrap text-[0.86em] text-danger">{output}</p> : null}
      </ThreadStepRow>
    );
  }
  return (
    <ThreadTaskSlice
      agentName={thread.head.agentNickname ?? "The agent"}
      fallbackHarness={thread.head.harness}
      getRunHref={() => undefined}
      onListModels={NO_MODELS}
      onOpenRun={() => {}}
      onResolve={NOTHING}
      onStart={NOTHING}
      onStopRun={NOTHING}
      parentThreadId={threadId}
      projectId={ProjectIdSchema.parse(projectId)}
      run={null}
      runName={null}
      slice={slice}
    />
  );
}

const SLICE_LABELS = stepLabels("Slicing", "Sliced", "Failed to slice");

export default function ThreadTaskSlice({
  agentName,
  fallbackHarness,
  getRunHref,
  onListModels,
  onOpenRun,
  onResolve,
  onStart,
  onStopRun,
  parentThreadId,
  projectId,
  run,
  runName,
  slice,
  subscribeModelUpdates,
}: {
  agentName: string;
  /** The parent thread's provider, shown until a run's summary names its own. */
  fallbackHarness: WorkbenchHarness;
  getRunHref: (threadId: string) => string | undefined;
  onListModels: (harness: ThreadPayload["harness"], options?: WorkbenchListModelsOptions) => Promise<WorkbenchModelOption[]>;
  onOpenRun: (threadId: string) => void;
  onResolve: (outcome: "doneByUser" | "dropped") => Promise<void>;
  onStart: (profileId: string, brief: string) => Promise<void>;
  onStopRun: () => Promise<void>;
  parentThreadId: string;
  projectId: ProjectId;
  /** The tab of the subagent running it now. */
  run: SubagentTab | null;
  /** The completing run's name, once completed. */
  runName: string | null;
  slice: WorkbenchTaskSlice;
  subscribeModelUpdates?: (listener: (harness: ThreadPayload["harness"]) => void) => () => void;
}) {
  const pending = isWorkbenchTaskSlicePending(slice);
  const outcome = outcomeLabel(slice, runName);
  return (
    <article
      className="my-1.5 w-full overflow-hidden rounded-[1.15rem] border border-amber-500/25 bg-fg/2"
      data-thread-task-slice={slice.state}
    >
      <Disclosure
        chevronSide="end"
        defaultOpen={pending}
        leading={<ShieldAlertIcon className="text-amber-600 dark:text-amber-400" size={16} />}
        leadingClassName="self-start mt-[0.2rem]"
        stateId={`task-slice:${slice.id}`}
        summary={<StopHeader agentName={agentName} onDone={() => { void onResolve("doneByUser"); }} onDrop={() => { void onResolve("dropped"); }} outcome={outcome} slice={slice} />}
        summaryClassName={`bg-amber-500/10 ${PAD} py-2.5 [details[open]>&]:(border-b border-amber-500/20)`}
      >
        <div className={`space-y-1.5 ${PAD} py-3`}>
          <p className="m-0 text-[0.9em] text-text"><span className="text-fg/muted">Sliced for you:</span> <span className="font-semibold">{slice.title}</span></p>
          <Claims claims={slice.claims} held={pending} />
        </div>
        {!pending ? (
          <div className={`bg-fg/4 ${PAD} py-3`}><MarkdownRender className="text-[0.86em]" markdown={slice.brief} /></div>
        ) : run ? (
          <Running
            fallbackHarness={fallbackHarness}
            getRunHref={getRunHref}
            onOpen={() => onOpenRun(run.id)}
            onStop={() => { void onStopRun(); }}
            projectId={projectId}
            tab={run}
          />
        ) : (
          <Composer
            brief={slice.brief}
            fallbackHarness={fallbackHarness}
            onListModels={onListModels}
            onStart={onStart}
            parentThreadId={parentThreadId}
            projectId={projectId}
            subscribeModelUpdates={subscribeModelUpdates}
          />
        )}
      </Disclosure>
    </article>
  );
}
