/*
 * Exports:
 * - default ThreadRenderSurface: render standalone transcripts and their live verb inside the shared scroll owner,
 *   optionally with every activity run (and every step and card) open, and a header and footer laid out like a thread
 *   view's shell header and composer.
 */
"use client";

import { useMemo, useState, type CSSProperties, type ReactNode, type Ref } from "react";

import type { ThreadPayload, WorkbenchProjectRoot } from "workbench-shared/types";
import type { SkillMcpMatchers } from "workbench-shared/workbench/skills/SkillMcpMatcherRuntime";
import type { WorkbenchTranscriptProjection } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import ContextualProjectProvider from "../ContextualProjectProvider";
import ThreadTranscriptProjection from "./ThreadTranscriptProjection";
import ThreadActivityRunController from "./ThreadActivityRunController";
import ThreadExpandedContext from "./ThreadExpandedContext";
import ThreadScrollViewport, { ThreadScrollViewportEnd } from "./ThreadScrollViewport";
import { ThreadScrollViewportContext, useThreadScrollViewportContext } from "./thread-scroll-viewport-context";
import ThreadStatusRow from "./ThreadStatusRow";
import { getLiveThreadVerb } from "./thread-live-activity";
import type { ThreadRenderContext, ThreadRenderFlags } from "./thread-render-lab-options";
import { threadPayloadToProjection } from "./thread-render-lab-projection";
import { sqliteThreadTextSource, type ThreadTextPresentationSource } from "../../../workbench/thread/ThreadTextPresentationController";

function createThreadProjectRoots(cwd: string | undefined): WorkbenchProjectRoot[] {
  if (!cwd) {
    return [];
  }

  return [{
    id: "thread-cwd",
    isPrimary: true,
    name: "Thread cwd",
    relativePath: "",
    rootPath: cwd,
  }];
}

/**
 * Inside the viewport, so its run controller replaces the viewport's own with one that opens every run; `runs` leaves
 * the steps and cards inside them as they start.
 */
function ExpandedRuns({ children, steps }: { children: ReactNode; steps: boolean }) {
  const context = useThreadScrollViewportContext();
  const [activityRuns] = useState(() => new ThreadActivityRunController({ defaultOpen: true }));
  const runs = <ThreadScrollViewportContext.Provider value={{ ...context, activityRuns }}>{children}</ThreadScrollViewportContext.Provider>;
  return steps ? <ThreadExpandedContext value>{runs}</ThreadExpandedContext> : runs;
}

/** Every transcript, stored or pasted, renders through the one canonical projection renderer. */
export default function ThreadRenderSurface({
  className = "",
  emptyMessage = "No thread activity was captured yet.",
  fontSizeRem = 1,
  thread,
  sql,
  context = {},
  flags = {},
  presentationSource: suppliedPresentationSource,
  skillMcpMatchers,
  expanded = false,
  footer,
  header,
  viewport,
}: {
  /** The scroll owner's element and gestures, as a thread view hands them to the shell header's auto-hide. */
  viewport?: {
    ref?: Ref<HTMLDivElement>;
    onScrollIntent?: (direction: "up" | "down", travelPx: number) => void;
    onTouchActivityChange?: (active: boolean) => void;
  };
  className?: string;
  /** Laid out under the transcript as a thread view lays out its sticky composer. */
  footer?: ReactNode;
  /** Sticky chrome at the scroller's top, as the shell header sits over a thread view. */
  header?: ReactNode;
  /** Every activity run, step and card starts open, for previews nobody can click; `runs` opens only the activity runs. */
  expanded?: boolean | "runs";
  /** Skill matchers presenting the transcript's MCP calls. */
  skillMcpMatchers?: SkillMcpMatchers | null;
  emptyMessage?: string;
  fontSizeRem?: number;
  thread: ThreadPayload | null | undefined;
  context?: ThreadRenderContext;
  flags?: ThreadRenderFlags;
  presentationSource?: ThreadTextPresentationSource;
  sql?: {
    projection: WorkbenchTranscriptProjection | null;
    loading: boolean;
    canLoadPrevious: boolean;
    loadPrevious: () => void;
  };
}) {
  const fixtureProjection = useMemo(
    () => !sql && thread ? threadPayloadToProjection(thread, context.projectId ?? "") : null,
    [context.projectId, sql, thread],
  );
  const projection = sql?.projection ?? fixtureProjection;
  const transcriptExpired = projection?.turns.length
    && projection.turns.every(turn => turn.payloadExpiredAt != null && turn.items.length === 0);
  const threadId = projection?.thread.id ?? thread?.id ?? "empty";
  const cwd = context.projectRootPath ?? projection?.thread.projectRoot ?? thread?.cwd ?? ".";
  const workspaceRoots = context.workspaceRoots ?? createThreadProjectRoots(thread?.cwd);
  const knownSkills = context.knownSkills ?? [];
  const projectedTurn = projection?.turns.at(-1);
  const activityTurn = projectedTurn ? {
    ...projectedTurn,
    items: projectedTurn.items.filter((item): item is ThreadPayload["turns"][number]["items"][number] =>
      item.type !== "generic" && !("requestKey" in item)),
  } : null;
  // A standalone surface has no thread lifecycle to consult; its newest turn's own status stands in.
  const liveTurn = activityTurn?.status === "inProgress" ? activityTurn : null;
  const liveVerb = getLiveThreadVerb({ context: { cwd, knownSkills, skillMcpMatchers, workspaceRoots }, pendingUserInputRequest: null, turn: liveTurn });
  const presentationSource = suppliedPresentationSource
    ?? sqliteThreadTextSource(threadId);
  const style = {
    fontSize: `${fontSizeRem}rem`,
    "--transcript-scale": fontSizeRem,
  } as CSSProperties;
  const transcript = projection && !transcriptExpired ? (
    <ThreadTranscriptProjection
      projection={projection}
      liveTurnId={liveTurn?.id ?? null}
      canLoadPreviousTurn={false}
      historySentinelRef={null}
      presentationSource={presentationSource}
      relatedThreadsById={context.relatedThreadsById ?? {}}
      subagents={context.subagents ?? []}
      hiddenReasoningStep={context.hiddenReasoningStep}
    />
  ) : null;

  return (
    <ContextualProjectProvider
      cwd={thread?.cwd ?? cwd}
      filePaths={context.projectFilePaths ?? []}
      id={context.projectId ?? projection?.thread.projectId ?? null}
      mentions={context.inlineMentionSources}
      rootPath={cwd}
      skillMcpMatchers={skillMcpMatchers ?? undefined}
      skills={knownSkills}
      workspaceRoots={workspaceRoots}
    >
    <ThreadScrollViewport
      ref={viewport?.ref}
      className={`h-full ${className}`}
      contentClassName={header ? "flex flex-col" : undefined}
      onScrollIntent={viewport?.onScrollIntent}
      onTouchActivityChange={viewport?.onTouchActivityChange}
      resetKey={threadId}
    >
    {header}
    <div
      // With a footer the content lays out like a thread view: the transcript above, the sticky footer below it.
      className={`mx-auto w-full min-w-0 max-w-content px-5 py-4 text-text md:px-6 ${
        footer ? `grid grid-cols-1 grid-rows-[1fr auto] ${header ? "flex-1" : "min-h-full"}` : ""}`}
      data-standalone-thread-render-surface="true"
      style={style}
    >
      <div className={footer ? "col-start-1 row-start-1 flex min-w-0 flex-col justify-end" : undefined}>
        {sql?.canLoadPrevious ? (
          <button type="button" className="mb-3 rounded px-2 py-1 text-fg/muted hover:bg-[color-mix(in_srgb,var(--text)_7%,transparent)] hover:text-text" disabled={sql.loading} onClick={sql.loadPrevious}>
            {sql.loading ? "Loading..." : "Load older turns"}
          </button>
        ) : null}
        {transcript ? (expanded ? <ExpandedRuns steps={expanded === true}>{transcript}</ExpandedRuns> : transcript)
          : <p className="text-fg/muted">{transcriptExpired ? "Transcript expired 3 days after settlement." : emptyMessage}</p>}
        {flags.showLiveActivity !== false && liveVerb ? <ThreadStatusRow liveVerb={liveVerb} /> : null}
      </div>
      {footer}
    </div>
    <ThreadScrollViewportEnd />
    </ThreadScrollViewport>
    </ContextualProjectProvider>
  );
}
