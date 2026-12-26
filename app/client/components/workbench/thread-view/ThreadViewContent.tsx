/*
 * Exports:
 * - default ThreadViewContent: lay out one thread view (transcript, pending task slices, composer, status, agent tabs) and own the state its
 *   sections share, including where its references are dragged out of, its waiting questionnaires (one pinnable into the composer),
 *   and files dropped anywhere on it, which land in its composer.
 */
"use client";

import { memo, useCallback, useContext, useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode, type RefObject } from "react";

import type { WorkbenchComposerInputDraft, WorkbenchProjectRoot } from "workbench-shared/types";
import { ProjectIdSchema, ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import { createLogicalExistingThreadRoute } from "workbench-shared/workbench/navigation/workbench-route";
import { isWorkbenchTaskSlicePending } from "workbench-shared/workbench/thread/thread-task-slice";
import type { ProjectTreeFileCandidate } from "workbench-shared/workbench/project/ProjectTreeFileIndex";
import type { WorkbenchThreadRouteTarget as WorkbenchThreadTarget } from "workbench-shared/workbench/thread/thread-state";
import { workbenchThreadTodoReference } from "workbench-shared/workbench/thread/thread-todo";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { WorkspaceFileLinkRoot } from "../../../workbench/markdown/markdown-links";
import { useWorkbenchProjectNavigation } from "../../../workbench/navigation/use-workbench-project-navigation";
import { attachComposerDraftReference } from "../../../workbench/state/draft-persistence";
import { filterSubagentsByParentThreadId, sortWorkbenchSubagents } from "../../../workbench/thread/thread-subagents";
import { WorkbenchFeedbackAddressingContext, type WorkbenchFeedbackAddressing } from "../address-feedback-context";
import ContextualProjectProvider from "../ContextualProjectProvider";
import ThreadFileDropTarget, { ThreadFileSinkContext, useThreadFileSinkOwner } from "../ThreadFileDropTarget";
import { useThread } from "../use-thread";
import { useThreads } from "../use-threads";
import { useTranscript } from "../use-transcript";
import type DraftSessionController from "./DraftSessionController";
import ThreadCheckpointCommitActions from "./ThreadCheckpointCommitActions";
import ThreadSkillExtensions, { useThreadSkillExtensionsOwner } from "./ThreadSkillExtensions";
import { ThreadStoreGitArcObservationProvider } from "./ThreadGitArcObservationContext";
import ThreadGitArcPresentationContext from "./ThreadGitArcPresentationContext";
import getThreadGitArcProposalPresentation from "./thread-git-arc-presentation";
import { ThreadScrollViewportContext, useThreadScrollViewportContext } from "./thread-scroll-viewport-context";
import type { ThreadTodoControls } from "./thread-todo-controls";
import type { SubagentTab } from "./ThreadAgentTabs";
import { ThreadReferenceDragSourceContext, type ThreadReferenceDragSource } from "./ThreadReferenceDraggable";
import ThreadTaskSlice from "./ThreadTaskSlice";
import ThreadViewComposer, { type ThreadMachineSettings } from "./ThreadViewComposer";
import ThreadViewStatus from "./ThreadViewStatus";
import ThreadViewTranscript, { readActiveTranscript } from "./ThreadViewTranscript";
import ThreadWaitingQuestionnairesContext, { useThreadWaitingQuestionnairesOwner } from "./ThreadWaitingQuestionnairesContext";
import { useBackgroundInlineMentionSources, useBackgroundProjectFilePathDisambiguationIndex } from "./use-background-thread-indexes";
import useThreadCodeBlockActions from "./use-thread-code-block-actions";
import useThreadEntryMotion from "./use-thread-entry-motion";
import useThreadReferenceSelection from "./use-thread-reference-selection";
import useThreadSubagentTabs from "./use-thread-subagent-tabs";
import useWorkbenchSkillCatalogue from "./use-workbench-skill-catalogue";
import useProofOfWorkCatalogue, { ThreadProofOfWorkCatalogueContext } from "./use-proof-of-work-catalogue";
import useWorkflowModeCatalogue, { ThreadWorkflowModeCatalogueContext } from "./use-workflow-mode-catalogue";
import { WorkbenchThreadDisplaySettingsContext } from "./WorkbenchThreadDisplaySettingsContext";

const EMPTY_TURNS: readonly Turn[] = [];

function joinClasses (...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(" ");
}

export default memo(function ThreadViewContent ({
  machineSettings = null,
  composerSpellCheck,
  draftLeadingContent = null,
  draftTargetControl = null,
  draftTitle = "New task",
  threadOwnerContent = null,
  onDraftSessionChange,
  mobileFullBleed = false,
  fontSizeRem,
  getThreadHref,
  onThreadCodeBlockWrapChange,
  onThreadSettled,
  onSelectedThreadChange,
  projectId,
  projectFileCandidates: browseFileCandidates,
  projectFileIndexId: browseFileIndexId,
  projectFileLinkRoots,
  projectFilePaths: browseFilePaths,
  useOwnerFileIndex = false,
  projectRootPath,
  projectRoots,
  scrollViewportRef,
  selectedThreadId,
  threadCodeBlockWrap,
  threadCodeDetails = null,
  rootTarget,
  threadTarget,
  viewInstanceKey = rootTarget.kind === "draft" ? rootTarget.draftId : rootTarget.threadId,
}: {
  /** Daemon projects only: opens the thread's machine settings, such as auto-approve or MCP servers. */
  machineSettings?: ThreadMachineSettings | null;
  composerSpellCheck: boolean;
  draftLeadingContent?: ReactNode;
  draftTargetControl?: ReactNode;
  /** The new-thread composer's heading: a chat or a task. */
  draftTitle?: string;
  threadOwnerContent?: ReactNode;
  onDraftSessionChange?: (session: DraftSessionController<WorkbenchComposerInputDraft> | null) => void;
  mobileFullBleed?: boolean;
  fontSizeRem: number;
  getThreadHref?: (target: WorkbenchThreadTarget) => string | undefined;
  onThreadCodeBlockWrapChange: (nextValue: boolean) => void;
  onThreadSettled?: (target: WorkbenchThreadTarget, ownerProjectId: string) => void;
  onSelectedThreadChange?: (threadId: string) => void;
  projectId: string;
  projectFileCandidates: readonly ProjectTreeFileCandidate[];
  projectFileIndexId: string;
  projectFileLinkRoots?: readonly WorkspaceFileLinkRoot[];
  projectFilePaths: readonly string[];
  useOwnerFileIndex?: boolean;
  projectRootPath: string;
  projectRoots?: readonly WorkbenchProjectRoot[];
  scrollViewportRef: RefObject<HTMLDivElement | null>;
  selectedThreadId?: string;
  threadCodeBlockWrap: boolean;
  threadCodeDetails?: boolean | null;
  rootTarget: Exclude<WorkbenchThreadTarget, { kind: "new" }>;
  threadTarget: WorkbenchThreadTarget | null;
  viewInstanceKey?: string;
}) {
  const rootThread = useThread(projectId, rootTarget);
  // ThreadView admits this subtree only while the root head is available.
  const thread = rootThread.head!;
  const activeThreadId = selectedThreadId ?? thread.id;
  const ownedFileIndex = useThread.fileIndex(activeThreadId, useOwnerFileIndex);
  const projectFileCandidates = useOwnerFileIndex ? ownedFileIndex.snapshot.candidates : browseFileCandidates;
  const projectFileIndexId = useOwnerFileIndex ? ownedFileIndex.snapshot.id : browseFileIndexId;
  const projectFilePaths = useOwnerFileIndex ? ownedFileIndex.snapshot.paths : browseFilePaths;
  const threads = useThreads(undefined, thread.id);
  const activeTarget: WorkbenchThreadTarget = activeThreadId === thread.id ? rootTarget
    : { kind: "subagent", parentThreadId: ThreadReferenceSchema.parse(thread.id), threadId: ThreadReferenceSchema.parse(activeThreadId) };
  const active = useThread(projectId, activeTarget, "view");
  const activeThread = active.head;
  const waitingQuestionnaires = useThreadWaitingQuestionnairesOwner(activeThreadId, active);
  const styleId = useId();
  const styleScope = `thread-${Array.from(styleId, character => character.codePointAt(0)!.toString(16)).join("-")}`;
  const activeTurns = useTranscript.turns(active.store);
  const threadScrollViewport = useThreadScrollViewportContext();
  const [checkpointCommitActions] = useState(() => new ThreadCheckpointCommitActions());
  const [isMessageBoardOpen, setIsMessageBoardOpen] = useState(false);
  useEffect(() => { setIsMessageBoardOpen(false); }, [thread.id]);
  const threadViewRef = useRef<HTMLDivElement>(null);
  const handleThreadViewClick = useThreadCodeBlockActions(threadViewRef, threadCodeBlockWrap, onThreadCodeBlockWrapChange);
  const subagents = useMemo(
    () => sortWorkbenchSubagents(filterSubagentsByParentThreadId(rootThread.subagents, thread.id)),
    [rootThread.subagents, thread.id],
  );
  const relatedThreadsById = rootThread.relatedHeads;
  // Pending slices pin under the transcript, below any pending steers; resolved ones live on their `task slice` call.
  const pendingTaskSlices = (activeThread?.taskSlices ?? []).filter(isWorkbenchTaskSlicePending);
  const projectHref = useWorkbenchProjectNavigation();
  const taskSliceRunTab = (threadId: string): SubagentTab => {
    const subagent = subagents.find(candidate => candidate.threadId === threadId) ?? null;
    return { id: threadId, isLoading: !subagent, isForwarded: subagent?.forwarded ?? true, placement: null, subagent, suffix: "", thread: relatedThreadsById[threadId] ?? null };
  };
  const usesSqlTranscript = Boolean(activeThread && !activeThread.isDraft);
  const { source: activeTranscriptSource, projection: activeTranscriptProjection } = readActiveTranscript(activeThread, activeTurns.transcript);
  const entryMotion = useThreadEntryMotion(
    activeTarget.kind === "subagent" ? `${viewInstanceKey}:subagent:${activeThreadId}` : viewInstanceKey,
    activeThreadId,
    activeTranscriptProjection?.turns ?? null,
  );
  const entryMotionContext = useMemo(() => ({
    ...threadScrollViewport,
    activityRuns: entryMotion.activityRunController,
    entryMotion: entryMotion.controller,
  }), [entryMotion.activityRunController, entryMotion.controller, threadScrollViewport]);
  const [workbenchSkills, reconcileRejectedSkills] = useWorkbenchSkillCatalogue(projectId, activeThread?.harness ?? thread.harness);
  const proofOfWorkChecklists = useProofOfWorkCatalogue(projectId);
  const workflowModes = useWorkflowModeCatalogue(projectId);
  const skillExtensions = useThreadSkillExtensionsOwner(activeThread && !activeThread.isDraft ? activeThread : null);
  const skillMcpMatchers = skillExtensions.state.matchers;
  const loadedTurns = activeThread?.isDraft || activeTranscriptProjection ? activeTurns.turns : EMPTY_TURNS;
  const isDraftThreadView = Boolean(activeThread?.isDraft);
  const showDraftComposer = isDraftThreadView && loadedTurns.length === 0;
  const workspaceFileLinkRoots = useMemo(() => (
    projectFileLinkRoots ?? (projectRoots && projectRoots.length > 1
      ? projectRoots.map((root) => ({ id: root.id, rootPath: root.rootPath }))
      : [])
  ), [projectFileLinkRoots, projectRoots]);
  const inlineMentionSources = useBackgroundInlineMentionSources({
    files: projectFileCandidates,
    filesIdentity: projectFileIndexId,
    threadCwdPath: activeThread?.cwd || undefined,
    projectRootPath,
    skills: workbenchSkills,
    workspaceRoots: workspaceFileLinkRoots,
  });
  const projectFilePathDisambiguationIndex = useBackgroundProjectFilePathDisambiguationIndex(
    projectFilePaths,
    projectFileIndexId,
  );

  // Todo and feedback references are picked in the status panel and transcript, then sent by the composer.
  const headTodos = activeThread?.todos;
  const headFeedback = activeThread?.addressedFeedback;
  const pickableReferences = useMemo(
    () => [...(headTodos ?? []).map(workbenchThreadTodoReference), ...(headFeedback ?? [])],
    [headFeedback, headTodos],
  );
  const referenceSelection = useThreadReferenceSelection(activeThread?.id ?? "", pickableReferences);
  const referenceDragSource = useMemo<ThreadReferenceDragSource>(() => ({
    sourceThreadId: activeThread?.id ?? null,
    feedbackDaemonId: id => headFeedback?.find(report => report.id === id)?.daemonId ?? null,
  }), [activeThread?.id, headFeedback]);
  const todoControls = useMemo<ThreadTodoControls>(() => ({
    todos: headTodos ?? [],
    selection: referenceSelection,
    remove: (...args) => active.actions.removeTodo(...args),
    setRequired: (...args) => active.actions.setTodoRequired(...args),
    setText: (...args) => active.actions.setTodoText(...args),
  }), [headTodos, referenceSelection, active.actions]);
  // The composer's live draft session, so feedback addressed here joins its next message as an ordinary edit.
  const composerSessionRef = useRef<DraftSessionController<WorkbenchComposerInputDraft> | null>(null);
  const trackDraftSession = useCallback((session: DraftSessionController<WorkbenchComposerInputDraft> | null) => {
    composerSessionRef.current = session;
    onDraftSessionChange?.(session);
  }, [onDraftSessionChange]);
  const composerFileSink = useThreadFileSinkOwner();
  const appFeedbackAddressing = useContext(WorkbenchFeedbackAddressingContext);
  const feedbackAddressing = useMemo<WorkbenchFeedbackAddressing>(() => ({
    ...appFeedbackAddressing,
    here: isDraftThreadView ? null : (report) => {
      const session = composerSessionRef.current;
      if (!session) throw new Error("This thread's composer is unavailable.");
      session.edit(draft => attachComposerDraftReference(draft, report));
    },
  }), [appFeedbackAddressing, isDraftThreadView]);
  const visibleGitArcProposalPresentation = useMemo(() => getThreadGitArcProposalPresentation({
    knownSkills: workbenchSkills,
    projectRootPath,
    turns: activeTranscriptProjection?.turns ?? [],
    workspaceRoots: workspaceFileLinkRoots,
  }), [
    activeTranscriptProjection?.turns,
    projectRootPath,
    workbenchSkills,
    workspaceFileLinkRoots,
  ]);

  const handleSubthreadSelection = useCallback((threadId: string) => {
    setIsMessageBoardOpen(false);
    onSelectedThreadChange?.(threadId);
  }, [onSelectedThreadChange]);
  const handleOpenMessageBoard = useCallback(() => {
    setIsMessageBoardOpen(true);
  }, []);
  const agentTabs = useThreadSubagentTabs({
    activeThreadId,
    getThreadHref,
    isMessageBoardOpen,
    onOpenMessageBoard: handleOpenMessageBoard,
    onSelectThread: handleSubthreadSelection,
    projectId,
    relatedThreadsById,
    subagents,
    thread,
    updateThreadState: threads.updateState,
  });

  const fileIndexError = useOwnerFileIndex && ownedFileIndex.snapshot.status === "error"
    ? <p role="alert" className="m-0 py-2 text-[0.76rem] text-danger">
      File suggestions unavailable: {ownedFileIndex.snapshot.error}
      {ownedFileIndex.canRetry ? <button className="ml-2 rounded px-1 hover:bg-accent-soft" type="button"
        onClick={() => { void ownedFileIndex.retry(); }}>Retry</button> : null}
    </p> : null;
  const bottomPaddingClassName = mobileFullBleed
    ? "pb-[min(0.75rem,var(--workbench-safe-area-bottom,0px))]"
    : "pb-16";
  const transcriptSourceMessage = activeTranscriptSource?.status === "failed"
    ? activeTranscriptSource.message
    : activeTranscriptSource?.status === "absent" || activeTranscriptSource?.status === "unavailable"
      ? activeTranscriptSource.status
      : null;
  const initialThreadContentReady = Boolean(
    activeThread && (!usesSqlTranscript || activeTranscriptProjection || transcriptSourceMessage),
  );
  return (
    <ThreadReferenceDragSourceContext.Provider value={referenceDragSource}>
    <WorkbenchThreadDisplaySettingsContext.Provider value={threadCodeDetails}>
    <ThreadProofOfWorkCatalogueContext.Provider value={proofOfWorkChecklists}>
    <ThreadWorkflowModeCatalogueContext.Provider value={workflowModes}>
    <ThreadScrollViewportContext.Provider value={entryMotionContext}>
    <ContextualProjectProvider
      cwd={activeThread?.cwd}
      filePaths={projectFilePaths}
      id={projectId}
      mentions={inlineMentionSources}
      pathDisambiguation={projectFileIndexId === undefined ? undefined
        : { index: projectFilePathDisambiguationIndex ?? null, key: projectFileIndexId }}
      rootPath={projectRootPath}
      skillMcpMatchers={skillMcpMatchers}
      skills={workbenchSkills}
      workspaceRoots={workspaceFileLinkRoots}
    >
      <ThreadSkillExtensions extensions={skillExtensions} scope={styleScope}>
      <ThreadStoreGitArcObservationProvider thread={active}>
      <ThreadGitArcPresentationContext.Provider value={{
        gitArcPlan: active.entry?.gitArcPlan ?? null,
        hasActiveGitArc: active.entry?.gitArc?.phase === "active",
        projectId,
        threadId: activeThread?.id ?? thread.id,
        proposalIntents: visibleGitArcProposalPresentation.intents,
      }}>
      <ThreadWaitingQuestionnairesContext.Provider value={waitingQuestionnaires}>
      <ThreadFileSinkContext.Provider value={composerFileSink}>
        <div
          ref={threadViewRef}
          data-thread-component-style={styleScope}
          data-thread-history-above={activeTurns.canLoadOlder ? "true" : undefined}
          data-thread-codeblock-wrap={threadCodeBlockWrap ? "true" : "false"}
          data-thread-project-file-link-boundary="true"
          className={joinClasses(
            // Side padding as wide as mode dividers reach past the text (md:-mx-16), so narrow columns never clip them; the
            // right side is the moments rail's lane. The max width grows by the same, so wide screens keep their content width.
            "relative mx-auto min-h-full w-full min-w-0 max-w-content overflow-x-clip md:overflow-x-visible",
            "md:max-w-[calc(var(--container-content)+8rem)] md:px-16",
            showDraftComposer
              ? "flex flex-col"
              : "grid grid-cols-1 grid-rows-[1fr auto]",
            mobileFullBleed && "px-5",
            showDraftComposer && bottomPaddingClassName,
          )}
          onClick={handleThreadViewClick}
          style={{ fontSize: `${fontSizeRem}rem`, "--transcript-scale": fontSizeRem } as CSSProperties}
        >
        {/* Anywhere on the view lands in its composer; tabs and rows inside it take their own drops first. */}
        <ThreadFileDropTarget onDrop={files => composerFileSink.current?.(files)} selectionPriority={0} />
        <div
          hidden={showDraftComposer}
          data-thread-transcript="true"
          className={showDraftComposer
            ? undefined
            : "col-start-1 row-start-1 flex min-w-0 flex-col justify-end"}
        >
          <div>
            <ThreadViewTranscript
              feedbackAddressing={feedbackAddressing}
              isMessageBoardOpen={isMessageBoardOpen}
              projectId={projectId}
              relatedThreadsById={relatedThreadsById}
              scrollViewportRef={scrollViewportRef}
              subagents={subagents}
              target={activeTarget}
              todoControls={active.entry && !isDraftThreadView ? todoControls : null}
              viewInstanceKey={viewInstanceKey}
            />
          </div>
        </div>
        {activeThread ? (
          <div className={showDraftComposer
            ? "flex w-full flex-1 items-center"
            : "contents"}>
            <div className={showDraftComposer ? "w-full" : "contents"}>
              {showDraftComposer ? <header className="pb-4">
                <h2 className="m-0 text-[1.55em] font-semibold leading-[1.1] tracking-tight text-text">
                  {draftTitle}
                </h2>
              </header> : null}
              <ThreadViewComposer
                machineSettings={machineSettings}
                autoFocusOnEntry={entryMotion.initialThreadId === activeThreadId}
                bottomBefore={<>
                  {pendingTaskSlices.map(slice => (
                    <ThreadTaskSlice
                      agentName={activeThread.agentNickname ?? "The agent"}
                      fallbackHarness={activeThread.harness}
                      getRunHref={threadId => projectHref(createLogicalExistingThreadRoute(null, {
                        kind: "provider", threadId: ThreadReferenceSchema.parse(threadId),
                      }))}
                      key={slice.id}
                      onListModels={threads.listModels}
                      onOpenRun={handleSubthreadSelection}
                      onResolve={outcome => active.actions.resolveTaskSlice(slice.id, outcome)}
                      onStart={(profileId, brief) => active.actions.startTaskSlice(slice.id, profileId, brief)}
                      onStopRun={() => active.actions.stopTaskSliceRun(slice.id)}
                      parentThreadId={activeThread.id}
                      projectId={ProjectIdSchema.parse(projectId)}
                      run={slice.runThreadId ? taskSliceRunTab(slice.runThreadId) : null}
                      runName={null}
                      slice={slice}
                      subscribeModelUpdates={threads.subscribeModelUpdates}
                    />
                  ))}
                  <ThreadViewStatus
                    checkpointCommitActions={checkpointCommitActions}
                    isMessageBoardOpen={isMessageBoardOpen}
                    projectId={projectId}
                    projectRootPath={projectRootPath}
                    referenceSelection={referenceSelection}
                    skills={workbenchSkills}
                    target={activeTarget}
                    threadId={activeThreadId}
                    todoControls={todoControls}
                    workspaceRoots={workspaceFileLinkRoots}
                  />
                  {agentTabs ? <div className="mt-6">{agentTabs}</div> : null}
                </>}
                bottomPaddingClassName={bottomPaddingClassName}
                composerSpellCheck={composerSpellCheck}
                draftLeadingContent={draftLeadingContent}
                draftTargetControl={draftTargetControl}
                header={fileIndexError}
                highlightSources={inlineMentionSources}
                onDraftSessionChange={trackDraftSession}
                onSubmitRejected={reconcileRejectedSkills}
                onThreadSettled={onThreadSettled}
                projectId={projectId}
                referenceSelection={referenceSelection}
                rootTarget={rootTarget}
                routeTarget={threadTarget}
                target={activeTarget}
                threadOwnerContent={threadOwnerContent}
                viewInstanceKey={viewInstanceKey}
              />
            </div>
          </div>
        ) : null}
        </div>
        <div
          ref={initialThreadContentReady ? threadScrollViewport.setEndTarget : null}
          aria-hidden="true"
          className={joinClasses(
            "h-px w-full shrink-0",
            !showDraftComposer && "relative bottom-4",
            initialThreadContentReady && "[scroll-margin-block-start:var(--thread-scroll-snap-distance)] snap-end",
          )}
          data-thread-scroll-end={initialThreadContentReady ? "true" : undefined}
        />
      </ThreadFileSinkContext.Provider>
      </ThreadWaitingQuestionnairesContext.Provider>
      </ThreadGitArcPresentationContext.Provider>
      </ThreadStoreGitArcObservationProvider>
      </ThreadSkillExtensions>
    </ContextualProjectProvider>
    </ThreadScrollViewportContext.Provider>
    </ThreadWorkflowModeCatalogueContext.Provider>
    </ThreadProofOfWorkCatalogueContext.Provider>
    </WorkbenchThreadDisplaySettingsContext.Provider>
    </ThreadReferenceDragSourceContext.Provider>
  );
});
