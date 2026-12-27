/*
 * Exports:
 * - ThreadMachineSettings: opens one section of the shown thread's machine settings.
 * - default ThreadViewComposer: the shown thread's composer: profile slot and selection, send/stop/compact/model actions, approval mode, the previewed model's rate limits and context status, the thread's waiting questionnaires as composer pages, the lines picked in its dock as chips; a compact-first hold scrolls the compact control into view.
 */
"use client";

import { useCallback, useEffect, useMemo, useState, type ReactNode } from "react";

import type { WorkbenchComposerInputDraft, WorkbenchSendThreadMessageOptions } from "workbench-shared/types";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import { WorkbenchAccountLimits } from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchUserInput as UserInput } from "workbench-shared/workbench/provider/provider-input";
import { readCompactionEdge, readCompactionWindow } from "workbench-shared/workbench/thread/thread-compaction-window";
import { isThreadStatusActive } from "workbench-shared/workbench/thread/thread-runtime-state";
import { isWorkbenchFamilyRoot, type WorkbenchThreadRouteTarget } from "workbench-shared/workbench/thread/thread-state";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import useDockLinePicks, { DockLinePicks } from "../../../workbench/dock/dock-line-picks";
import resolveThreadComposerProfileSlot from "../../../workbench/thread/thread-composer-profile-slot";
import { filterSubagentsByParentThreadId } from "../../../workbench/thread/thread-subagents";
import { ThreadMessageNotSentError } from "../../../workbench/thread/thread-message-submission";
import useComposer from "../use-composer";
import { useThread } from "../use-thread";
import { useThreads } from "../use-threads";
import { useTranscript } from "../use-transcript";
import WorkbenchApprovalModeMenu, { ApprovalReviewerSetupNotice, useApprovalReviewerReady } from "../WorkbenchApprovalModeMenu";
import { useWorkbenchComposerProfiles } from "../WorkbenchComposerProfileContext";
import type DraftSessionController from "./DraftSessionController";
import ThreadComposer from "./ThreadComposer";
import ThreadContextStatus from "./ThreadContextStatus";
import ThreadRateLimits from "./ThreadRateLimits";
import { useThreadScrollViewportContext } from "./thread-scroll-viewport-context";
import type { ThreadReferenceSelection } from "./use-thread-reference-selection";
import { readActiveTranscript } from "./ThreadViewTranscript";
import { useThreadWaitingQuestionnaires } from "./ThreadWaitingQuestionnairesContext";

type ThreadTarget = WorkbenchThreadRouteTarget;
const EMPTY_TURNS: readonly Turn[] = [];
type HighlightSources = Parameters<typeof ThreadComposer>[0]["highlightSources"];

/** Opens one section of the shown thread's machine settings. */
export interface ThreadMachineSettings {
  open(section: "settings-auto-approve" | "settings-mcp-servers"): void;
}

export default function ThreadViewComposer ({
  machineSettings,
  autoFocusOnEntry,
  bottomBefore,
  bottomPaddingClassName,
  composerSpellCheck,
  draftLeadingContent,
  draftTargetControl,
  header,
  highlightSources,
  onDraftSessionChange,
  onSubmitRejected,
  onThreadSettled,
  projectId,
  referenceSelection,
  rootTarget,
  routeTarget,
  target,
  threadOwnerContent,
  viewInstanceKey,
}: {
  /** Daemon projects only: they replace the folder picker with an approval mode menu on drafts and threads. */
  machineSettings: ThreadMachineSettings | null;
  autoFocusOnEntry: boolean;
  /** Thread chrome above the bottom status row (status area, error card, agent tabs); never shown on a draft. */
  bottomBefore: ReactNode;
  bottomPaddingClassName: string;
  composerSpellCheck: boolean;
  draftLeadingContent: ReactNode;
  draftTargetControl: ReactNode;
  header: ReactNode;
  highlightSources: HighlightSources;
  onDraftSessionChange: (session: DraftSessionController<WorkbenchComposerInputDraft> | null) => void;
  onSubmitRejected: (error: unknown) => void;
  onThreadSettled?: (target: ThreadTarget, ownerProjectId: string) => void;
  projectId: string;
  referenceSelection: ThreadReferenceSelection;
  rootTarget: Exclude<ThreadTarget, { kind: "new" }>;
  /** The route's own thread target; a draft route's composer writes through it. */
  routeTarget: ThreadTarget | null;
  /** The shown thread: the root, or the selected subagent. */
  target: ThreadTarget;
  threadOwnerContent: ReactNode;
  viewInstanceKey: string;
}) {
  const rootThread = useThread(projectId, rootTarget);
  const rootThreadId = rootThread.head?.id ?? "";
  // Lines picked in the view's dock belong to its root thread, whichever of its threads the composer writes to.
  const linePicks = useDockLinePicks(rootThreadId || null);
  const active = useThread(projectId, target, "view");
  const activeThread = active.head;
  const activeSidebarEntry = active.entry;
  const turns = useTranscript.turns(active.store);
  const threads = useThreads(undefined, rootThreadId);
  const { controller: composerProfileController, snapshot: composerProfileSnapshot } = useWorkbenchComposerProfiles();
  const [isCompactSendHolding, setIsCompactSendHolding] = useState(false);
  const { revealEnd } = useThreadScrollViewportContext();
  const waitingQuestionnaires = useThreadWaitingQuestionnaires();
  // The compact control docks at the thread's end; bring it into view so the hold's progress is visible.
  const handleCompactSendHoldChange = useCallback((holding: boolean) => {
    setIsCompactSendHolding(holding);
    if (holding) revealEnd();
  }, [revealEnd]);
  const holdableQuestionnaire = isWorkbenchFamilyRoot(activeSidebarEntry) && Boolean(activeSidebarEntry.pendingQuestionnaire);
  const { projection } = readActiveTranscript(activeThread, turns.transcript);
  const loadedTurns = activeThread?.isDraft || projection ? turns.turns : EMPTY_TURNS;
  const isDraftThreadView = Boolean(activeThread?.isDraft);
  const isLaunchingDraft = isDraftThreadView && loadedTurns.length > 0;
  const showDraftComposer = isDraftThreadView && !isLaunchingDraft;

  // A draft route whose saved draft is gone composes as new again, so its next words recreate it.
  const routeDraftSaved = Boolean(useComposer(projectId, activeThread?.id ?? "", routeTarget ?? null).getDraft());
  const composerTarget = useMemo(() => activeThread?.isDraft && !routeDraftSaved && routeTarget?.kind === "draft"
    ? { kind: "new" as const } : routeTarget, [activeThread?.isDraft, routeDraftSaved, routeTarget]);
  const activeProfileSlot = useMemo(() => activeThread
    ? resolveThreadComposerProfileSlot(ProjectIdSchema.parse(projectId), composerTarget, activeThread)
    : null, [activeThread?.harness, activeThread?.id, projectId, composerTarget]);
  const resolvedActiveThread = activeThread && activeProfileSlot
    ? composerProfileController.resolveThread(activeProfileSlot, activeThread)
    : activeThread;
  // The running turn compacts at its provider's current selection; one staged on another provider waits for the switch.
  const modelCatalogues = useThread.models(activeThread?.id ?? "");
  const windowSelection = resolvedActiveThread && resolvedActiveThread.harness === activeThread?.harness ? resolvedActiveThread : null;
  const compactionWindow = activeThread ? readCompactionWindow(
    modelCatalogues.get(activeThread.harness) ?? [], windowSelection, activeThread.tokenUsage?.modelContextWindow ?? null,
  ) : null;
  const compactionEdgeTokens = compactionWindow ? readCompactionEdge(compactionWindow) : null;
  // The next turn's quota: the source its previewed model spends, read for that model's provider only.
  const rateLimits = active.rateLimits && resolvedActiveThread?.harness === activeThread?.harness
    ? WorkbenchAccountLimits.select(active.rateLimits, { model: resolvedActiveThread?.model })?.rateLimits ?? null
    : null;
  void composerProfileSnapshot;
  useEffect(() => {
    if (activeProfileSlot) void composerProfileController.loadSelection(activeProfileSlot);
  }, [activeProfileSlot, composerProfileController]);
  const projectedProfile = activeSidebarEntry && "profile" in activeSidebarEntry ? activeSidebarEntry.profile : undefined;
  useEffect(() => {
    if (activeProfileSlot && projectedProfile !== undefined) void composerProfileController.observeSelection(activeProfileSlot, projectedProfile);
  }, [activeProfileSlot, composerProfileController, projectedProfile]);

  const onSendMessage = useComposer.send(composerProfileController);
  const handleSendMessage = useCallback(async (
    _threadId: string,
    input: UserInput[],
    options?: Pick<WorkbenchSendThreadMessageOptions, "activatedSkillPaths" | "skipAutoCompact" | "expectAutoCompact" | "onThreadLaunched" | "stayInCreate">,
  ) => {
    if (!resolvedActiveThread || !activeProfileSlot) {
      throw new ThreadMessageNotSentError();
    }
    const draftDocument = active.draftDocument;
    if (draftDocument) {
      await onSendMessage(composerProfileController.resolveThread(activeProfileSlot, draftDocument), input, {
        ...options,
        composerProfileSlot: activeProfileSlot,
        selectThread: draftDocument.id === rootThreadId,
      });
      return;
    }
    // The daemon starts turns with the persisted profile selection, so a pending selection lands first.
    if (!isThreadStatusActive(resolvedActiveThread.status)) await composerProfileController.waitForSelection(activeProfileSlot);
    await active.actions.send(input, options);
  }, [active.actions, active.draftDocument, activeProfileSlot, composerProfileController, onSendMessage, resolvedActiveThread, rootThreadId]);

  const handleStopThread = useCallback(async () => {
    await active.actions.stop();
  }, [active.actions]);

  const handleCompactThread = useCallback(async () => {
    await active.actions.compact();
  }, [active.actions]);

  const actionsFor = useCallback((threadId: string) => (threadId === rootThreadId ? rootThread : active).actions,
    [active, rootThread, rootThreadId]);
  const handleThreadModelChange = useCallback((threadId: string, model: string) => {
    actionsFor(threadId).changeModel(model);
  }, [actionsFor]);
  const handleThreadAgentChange = useCallback((threadId: string, agentPath: string | null) => {
    actionsFor(threadId).changeAgent(agentPath);
  }, [actionsFor]);
  const handleThreadReasoningEffortChange = useCallback((threadId: string, effort: string | null) => {
    actionsFor(threadId).changeReasoningEffort(effort);
  }, [actionsFor]);
  const handleThreadServiceTierChange = useCallback((threadId: string, serviceTier: string | null) => {
    actionsFor(threadId).changeServiceTier(serviceTier);
  }, [actionsFor]);

  const handleThreadSettingsChange = useComposer.settings();
  // A draft's provider comes from its selection: move the draft document harness to match so
  // dispatch and the account rate-limit row agree. The target identity does not move.
  useEffect(() => {
    if (!activeThread?.isDraft || !activeProfileSlot) return;
    if (activeProfileSlot.kind !== "draft" && activeProfileSlot.kind !== "new-thread") return;
    const resolvedHarness = resolvedActiveThread?.harness;
    if (!resolvedHarness || resolvedHarness === activeThread.harness) return;
    const settings = composerProfileController.resolveSettings(activeProfileSlot);
    if (settings) handleThreadSettingsChange(activeThread.id, settings);
  }, [activeProfileSlot, activeThread?.harness, activeThread?.id, activeThread?.isDraft, composerProfileController, handleThreadSettingsChange, resolvedActiveThread?.harness]);

  const approvalMode = machineSettings && activeProfileSlot ? composerProfileController.getApprovalMode(activeProfileSlot) : null;
  const approvalReviewer = useApprovalReviewerReady(approvalMode !== null);
  const activeThreadId = activeThread?.id ?? "";
  const activeThreadName = activeThread?.agentNickname ?? null;
  const agents = useMemo(() => ({
    threadId: activeThreadId, name: activeThreadName,
    subagents: filterSubagentsByParentThreadId(rootThread.subagents, activeThreadId),
  }), [activeThreadId, activeThreadName, rootThread.subagents]);
  if (!activeThread) return null;
  const approvalModeControl = approvalMode && activeProfileSlot ? (
    <WorkbenchApprovalModeMenu
      mode={approvalMode}
      reviewer={approvalReviewer.reviewer}
      onOpen={approvalReviewer.refresh}
      onSelect={mode => {
        const harness = resolvedActiveThread?.harness ?? activeThread.harness;
        void composerProfileController.setApprovalMode(activeProfileSlot, mode, {
          harness, loadModels: () => threads.listModels(harness),
        });
      }}
    />
  ) : null;
  const approvalNotice = approvalMode === "auto" && approvalReviewer.ready === false && machineSettings
    ? <ApprovalReviewerSetupNotice onOpenSettings={() => machineSettings.open("settings-auto-approve")} /> : null;
  const harness = resolvedActiveThread?.harness ?? activeThread.harness;
  return (
    <ThreadComposer
      agents={agents}
      onOpenMcpSettings={machineSettings ? () => machineSettings.open("settings-mcp-servers") : null}
      autoFocusOnEntry={autoFocusOnEntry}
      onDraftSessionChange={onDraftSessionChange}
      targetControl={approvalModeControl ?? (showDraftComposer ? draftTargetControl : null)}
      controlNotice={approvalNotice}
      header={header}
      key={target.kind === "subagent" ? activeThread.id : viewInstanceKey}
      composerSpellCheck={composerSpellCheck}
      onListModels={threads.listModels}
      subscribeModelUpdates={threads.subscribeModelUpdates}
      highlightSources={highlightSources}
      onSubmitRejected={onSubmitRejected}
      onCompactSendHoldChange={handleCompactSendHoldChange}
      waitingQuestionnaires={waitingQuestionnaires}
      onSendMessage={handleSendMessage}
      onStopThread={handleStopThread}
      onThreadSettled={onThreadSettled}
      onThreadAgentChange={handleThreadAgentChange}
      onThreadReasoningEffortChange={handleThreadReasoningEffortChange}
      onThreadServiceTierChange={handleThreadServiceTierChange}
      onThreadSettingsChange={handleThreadSettingsChange}
      onThreadModelChange={handleThreadModelChange}
      projectId={projectId}
      profileSlot={activeProfileSlot!}
      stickyMode={!showDraftComposer}
      bottomUi={!showDraftComposer ? {
        before: bottomBefore,
        after: (
          <ThreadRateLimits
            harness={activeThread.harness}
            leadingContent={threadOwnerContent}
            model={resolvedActiveThread?.model}
            rateLimits={rateLimits}
            trailingContent={(
              <ThreadContextStatus
                compactionEdgeTokens={compactionEdgeTokens}
                holdableQuestionnaire={holdableQuestionnaire}
                launching={isLaunchingDraft}
                lifecycle={activeSidebarEntry?.lifecycle}
                onCompactThread={handleCompactThread}
                sendHolding={isCompactSendHolding}
                thread={activeThread}
              />
            )}
          />
        ),
        paddingClassName: bottomPaddingClassName,
      } : undefined}
      thread={resolvedActiveThread!}
      turns={loadedTurns}
      threadTarget={activeThread.isDraft ? composerTarget : target}
      lineChips={activeThread.isDraft ? undefined : {
        pending: DockLinePicks.pendingRanges(linePicks.picks),
        saved: linePicks.picks.saved,
        onSave: lines => linePicks.update(current => DockLinePicks.keep(current, lines)),
        onClearPending: lines => linePicks.update(current => DockLinePicks.clear(current, lines.path)),
        onRemove: lines => linePicks.update(current => DockLinePicks.remove(current, lines)),
      }}
      selectedReferences={referenceSelection.selected}
      onReferenceDeselect={reference => referenceSelection.deselect([reference])}
      onReferencesSent={referenceSelection.deselect}
    >
      {showDraftComposer ? (
        <ThreadRateLimits
          harness={harness}
          leadingContent={draftLeadingContent}
          model={resolvedActiveThread?.model}
          rateLimits={rateLimits}
          trailingContent={<ThreadContextStatus compactionEdgeTokens={compactionEdgeTokens} holdableQuestionnaire={holdableQuestionnaire} lifecycle={activeSidebarEntry?.lifecycle} onCompactThread={handleCompactThread} sendHolding={isCompactSendHolding} thread={activeThread} />}
        />
      ) : null}
    </ThreadComposer>
  );
}
