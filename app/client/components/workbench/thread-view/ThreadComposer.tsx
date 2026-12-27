/*
 * Exports:
 * - default ThreadComposer: render thread composer controls, message input, attachments, composer reference pills, and every waiting
 *   questionnaire as a page (the one the agent waits on first, then background and kept ones; hidden pages stay mounted), with a jump
 *   back to the thread's end;
 *   a send that compacts context first needs Enter held, or on touch a choice from the send menu; resume shows and declares the same.
 *   A new-thread composer takes seeds as they arrive; a dragged thread drops its id into the text.
 */
"use client";

import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type SubmitEvent, type KeyboardEvent, type ReactNode } from "react";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";

import type { WorkbenchUserInput as UserInput } from "workbench-shared/workbench/provider/provider-input";
import { hasStaleApprovalState, isCurrentTurnWaitingOnApproval, isThreadStatusActive } from "workbench-shared/workbench/thread/thread-runtime-state";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { ThreadHead } from "../../../workbench/thread/ThreadStore";
import type {
  ThreadPayload,
  WorkbenchComposerProfileSlot,
  WorkbenchComposerSettings,
  WorkbenchListModelsOptions,
  WorkbenchModelOption,
  WorkbenchComposerInputDraft,
  WorkbenchSendThreadMessageOptions,
} from "workbench-shared/types";
import { readTransferFiles } from "../../../workbench/dom/clipboard";
import {
  createComposerAttachments, needsSaveBeforeSend, projectFileLocator,
} from "../../../workbench/thread/composer-attachments";
import { useThreadFileSink } from "../ThreadFileDropTarget";
import {
  buildInlineMentionHighlights,
  getActivatedWorkbenchSkillPaths,
  type InlineMentionHighlightSources,
} from "../../../workbench/thread/inline-mention-highlights";
import { toInlineMentionOverlayHighlights } from "../../../workbench/thread/inline-mention-styles";
import {
  createThreadComposerMessageInput,
  isThreadMessageNotSentError,
  runThreadComposerSubmission,
} from "../../../workbench/thread/thread-message-submission";
import {
  createWorkbenchThreadRecoveryInput,
  isWorkbenchThreadRecoveryEligible,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import { isWorkbenchFamilyRoot, isWorkbenchThreadSettlementAvailable, isWorkbenchThreadSnoozeAvailable, type WorkbenchThreadRouteTarget as WorkbenchThreadTarget } from "workbench-shared/workbench/thread/thread-state";
import PrimaryButton from "../../ui/PrimaryButton";
import IconButton from "../../ui/IconButton";
import { hasHoldConfirmModifier } from "../../ui/hold-confirm-mode";
import {
  ListEndIcon, MessageSquareIcon, PaperclipIcon, PlayIcon, QuestionnaireListIcon, SendHorizontalIcon, SettleThreadIcon, SnoozedThreadIcon, SquareIcon,
} from "../workbench-icons";
import { useWorkbenchClientController } from "../workbench-client-context";
import { useNetworkReach } from "../../../workbench/network/use-network-reach";
import { NetworkAccessDecision } from "workbench-shared/workbench/network/network-access";
import { useThread } from "../use-thread";
import AutoCompactSendBadge, { autoCompactSendLabel, autoCompactSendMenu } from "./AutoCompactSendBadge";
import ContextMenuCapability from "../ContextMenuCapability";
import type { WorkbenchContextMenuDefinition } from "../WorkbenchContextMenuContext";
import { ThreadAutoCompactCauses } from "workbench-shared/workbench/settings/thread-auto-compact";
import SendActionBadge from "./SendActionBadge";
import useComposer from "../use-composer";
import { DraftIdSchema, ThreadReferenceSchema } from "workbench-shared/workbench/identity";
import PlaintextEditable, { threadPlaintextEditableClassName, type PlaintextEditableHandle } from "./PlaintextEditable";
import { isCoarseTouchEnvironment } from "../../../workbench/dom/layout/coarse-touch-environment";
import StickyComposerSurface from "./StickyComposerSurface";
import useThreadComposerSettings from "./use-thread-composer-settings";
import type DraftSessionController from "./DraftSessionController";
import { useDraftSession } from "./use-draft-session";
import SurfacePanels from "./SurfacePanels";
import { subscribeNewThreadSeeds, takeNewThreadSeed } from "../../../workbench/thread/new-thread-reference-seeds";
import { appendPromptBlock } from "../../../workbench/thread/reference-landings";
import {
  composerReferenceKey, type ComposerReference,
} from "workbench-shared/workbench/thread/composer-reference";
import ComposerReferencePills, { type ComposerLineChips } from "./ComposerReferencePills";
import ComposerAttachments, { ComposerAttachmentPreview } from "./ComposerAttachments";
import { applyAttachmentTextEdits, renumberAttachmentReferences } from "workbench-shared/workbench/thread/attachment-references";
import ThreadQuestionnaireJumpButton from "./ThreadQuestionnaireJumpButton";
import {
  ThreadQuestionnaireHeaderActions, ThreadQuestionnairePager, ThreadQuestionnaireWaitingBadge,
  ThreadQuestionnaireWaitingTooltip,
  ThreadWaitingQuestionnaireForm,
} from "./ThreadQuestionnairePanel";
import type { ThreadWaitingQuestionnaires } from "./ThreadWaitingQuestionnairesContext";
import { PENDING_QUESTIONNAIRE_PAGE, composerQuestionnairePages, hasQueuedQuietAnswer } from "./waiting-questionnaires";
import ThreadJumpToEndButton from "./jump/ThreadJumpToEndButton";
import ThreadUserInputRequest from "./ThreadUserInputRequest";
import { ThreadPermissionRequestPanel, type ThreadPermissionRequestSubject } from "./ThreadPermissionRequest";
import type { ThreadPermissionAgents } from "./ThreadRequester";
import { mcpToolRequestResponse } from "workbench-shared/workbench/mcp/mcp-tool-request";
import { getThreadComposerEnterAction, getThreadComposerStopControlState, type ThreadComposerStopAction } from "./thread-composer-controls";
import { getThreadUserInputRequestPreviewText } from "./thread-user-input-request-preview";
import { buildPendingUserInputRequestSubmissionOptions } from "./thread-user-input-request-submission";
import { useNonTextInputShiftKey } from "../use-non-text-input-shift-key";
import useCompactSendHold from "./use-compact-send-hold";
import { tooltip } from "../../ui/tooltip-attributes";
import CollapsingSlot from "../../ui/CollapsingSlot";

function joinClasses (...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(" ");
}

// Leaving clusters fade on the short exit timing, then stop taking clicks.
const actionClusterClassName = `
  col-start-1 row-start-1 min-w-0 invisible opacity-0
  [transition:
    opacity var(--transition-duration-surface-exit) var(--ease-surface),
    visibility 0s linear var(--transition-duration-surface-exit)
  ]
  data-[active=true]:(visible opacity-100 transition-[opacity] duration-surface ease-surface)
  motion-reduce:transition-none
`;

const stickyComposerContentClassName = `
  [scrollbar-color: rgb(from var(--fg) r g b / 0) transparent]
  transition-[scrollbar-color] duration-surface ease-surface
  stuck:(
    [max-height: min(52dvh, calc(100dvh - env(safe-area-inset-bottom, 0px) - 11rem))]
    overflow-y-auto overscroll-contain
    [padding-bottom: min(0.75rem, var(--workbench-safe-area-bottom, 0px))]
    pr-[0.15rem] [scrollbar-gutter: stable] [scrollbar-color: inherit]
  )
  motion-reduce:transition-none
`;

export default function ThreadComposer ({
  agents = null,
  onOpenMcpSettings = null,
  autoFocusOnEntry = false,
  children,
  composerSpellCheck,
  controlsMode = "thread",
  header,
  layout = "thread",
  onListModels,
  subscribeModelUpdates,
  onSendMessage,
  onStopThread,
  onThreadSettled,
  onSubmitRejected,
  onCompactSendHoldChange,
  onThreadAgentChange,
  onThreadReasoningEffortChange,
  onThreadServiceTierChange,
  onThreadSettingsChange,
  onThreadModelChange,
  projectId,
  profileSlot,
  sendLabel = "Send",
  surface = "card",
  stickyMode = false,
  bottomUi,
  leadingActions,
  trailingActions,
  highlightSources,
  thread,
  turns,
  threadTarget,
  targetControl,
  controlNotice,
  onDraftSessionChange,
  selectedReferences,
  onReferenceDeselect,
  onReferencesSent,
  lineChips,
  waitingQuestionnaires = null,
}: {
  /** Names the subagents a forwarded request is for or a subscription watches. */
  agents?: ThreadPermissionAgents | null;
  /** Opens MCP server settings from a subscription request; null where settings cannot open. */
  onOpenMcpSettings?: (() => void) | null;
  autoFocusOnEntry?: boolean;
  children?: ReactNode | ((state: { isProfilePickerOpen: boolean }) => ReactNode);
  composerSpellCheck: boolean;
  controlsMode?: "comment" | "thread";
  header?: ReactNode;
  layout?: "thread" | "inline";
  onListModels: (harness: ThreadPayload["harness"], options?: WorkbenchListModelsOptions) => Promise<WorkbenchModelOption[]>;
  subscribeModelUpdates?: (listener: (harness: ThreadPayload["harness"]) => void) => () => void;
  onSendMessage: (
    threadId: string,
    input: UserInput[],
    options?: Pick<WorkbenchSendThreadMessageOptions, "activatedSkillPaths" | "skipAutoCompact" | "expectAutoCompact" | "onThreadLaunched" | "stayInCreate">,
  ) => Promise<void>;
  onStopThread: (threadId: string) => Promise<void> | void;
  onThreadSettled?: (target: WorkbenchThreadTarget, ownerProjectId: string) => void;
  /** A message or answer the daemon rejected; the owner of stale facts (such as known skills) refreshes them. */
  onSubmitRejected?: (error: unknown) => void;
  /** Enter is being held to confirm a compact-first send or answer; the compact control shows its progress. */
  onCompactSendHoldChange?: (holding: boolean) => void;
  onThreadAgentChange: (threadId: string, agentPath: string | null) => void;
  onThreadReasoningEffortChange: (threadId: string, effort: string | null) => void;
  onThreadServiceTierChange: (threadId: string, serviceTier: string | null) => void;
  onThreadSettingsChange?: (threadId: string, settings: WorkbenchComposerSettings) => void;
  onThreadModelChange: (threadId: string, model: string) => void;
  projectId: string;
  profileSlot?: WorkbenchComposerProfileSlot;
  sendLabel?: string;
  surface?: "bare" | "card";
  stickyMode?: boolean;
  bottomUi?: StickyComposerSurface.BottomUi;
  leadingActions?: ReactNode;
  trailingActions?: ReactNode;
  highlightSources: InlineMentionHighlightSources;
  thread: ThreadHead;
  /** Loaded turns without side-history items, newest last. */
  turns: readonly Turn[];
  threadTarget?: WorkbenchThreadTarget | null;
  targetControl?: ReactNode;
  /** Short alert shown at the left of the control row, such as a mode that cannot work yet. */
  controlNotice?: ReactNode;
  onDraftSessionChange?: (session: DraftSessionController<WorkbenchComposerInputDraft> | null) => void;
  /** Thread-owned references (todos, addressed feedback) the user picked to hand the agent with the next message. */
  selectedReferences?: readonly ComposerReference[];
  onReferenceDeselect?: (reference: ComposerReference) => void;
  /** The message carrying these picked references was accepted. */
  onReferencesSent?: (references: readonly ComposerReference[]) => void;
  /** Diff lines the user is picking or kept, offered above the text box. */
  lineChips?: ComposerLineChips;
  /** Background and kept questionnaires, paged after the pending one; the composer reports the page it shows. */
  waitingQuestionnaires?: Omit<ThreadWaitingQuestionnaires, "leadItemId"> | null;
}) {
  const questionnaireTarget = useMemo<WorkbenchThreadTarget>(() => thread.isDraft
    ? { kind: "draft", draftId: DraftIdSchema.parse(thread.id) }
    : threadTarget?.kind === "subagent" && threadTarget.threadId === thread.id ? threadTarget
    : { kind: "provider", threadId: ThreadReferenceSchema.parse(thread.id) },
  [thread.harness, thread.id, thread.isDraft, threadTarget]);
  const threadController = useThread(projectId, questionnaireTarget);
  const questionnaire = useComposer.questionnaire(projectId, questionnaireTarget, threadController);
  const sidebarEntry = threadController.entry;
  const client = useWorkbenchClientController();
  const workspaceClient = client.mounted?.workspace ?? null;
  const networkReach = useNetworkReach();
  // Threads the user works with directly settle from here: top-level threads and forwarded children.
  const userThread = isWorkbenchFamilyRoot(sidebarEntry) ? sidebarEntry : null;
  const summary = useThread.summary(userThread?.threadId ?? null);
  const threadState = useMemo(() => ({ status: thread.status, turns: [...turns] }), [thread.status, turns]);
  const threadLifecycle = sidebarEntry?.lifecycle ?? null;
  const pendingUserInputRequest = questionnaire.getRequest();
  const threadQuestionnaireDraft = questionnaire.getDraft();
  // A background questionnaire the agent now waits on was asked further up; an ordinary one was asked right here.
  const waitedQuestionnaireItemId = threadController.head?.backgroundQuestionnaires
    ?.find(({ requestKey }) => requestKey === questionnaire.requestKey)?.askedAfterItemId ?? null;
  const composerTarget = useMemo<WorkbenchThreadTarget>(() => thread.isDraft
    ? threadTarget ?? { kind: "draft", draftId: thread.id }
    : { kind: "provider", threadId: thread.id },
  [thread.harness, thread.id, thread.isDraft, threadTarget]);
  const emptyDraft = useMemo<WorkbenchComposerInputDraft>(() => ({ attachments: [], text: "", updatedAt: 0 }), []);
  const composer = useComposer(projectId, thread.id, composerTarget);
  const editing = useDraftSession(composer.getDraft() ?? emptyDraft, {
    empty: () => emptyDraft,
    save: (update, options) => composer.save(update, options),
  });
  const isCommentMode = controlsMode === "comment";
  const showsThreadControls = !isCommentMode;
  const composerSettings = useThreadComposerSettings({
    enabled: showsThreadControls, onListModels, projectId, slot: profileSlot, subscribeModelUpdates, targetControl,
    onSlotSettingsChange: onThreadSettingsChange ? settings => onThreadSettingsChange(thread.id, settings) : undefined,
    source: {
      id: thread.id, harness: thread.harness, model: thread.model, agentPath: thread.agentPath,
      reasoningEffort: thread.reasoningEffort, serviceTier: thread.serviceTier, contextWindowTokens: thread.contextWindowTokens,
      direct: {
        model: model => onThreadModelChange(thread.id, model),
        reasoningEffort: effort => onThreadReasoningEffortChange(thread.id, effort),
        serviceTier: serviceTier => onThreadServiceTierChange(thread.id, serviceTier),
        agent: agentPath => onThreadAgentChange(thread.id, agentPath),
      },
    },
  });
  const { hasEffectiveProfile, isProfilePickerOpen } = composerSettings;
  const [localError, setError] = useState("");
  const error = localError || editing.error || composerSettings.profileError;
  const [isComposing, setIsComposing] = useState(false);
  const waitingItems = waitingQuestionnaires?.items ?? [];
  const questionnairePages = composerQuestionnairePages({
    hasPending: pendingUserInputRequest !== null,
    itemKeys: waitingItems.map(({ key }) => key),
    chosenPage: waitingQuestionnaires?.chosenPage ?? null,
  });
  // Opening the thread with nothing typed shows its questions; a message being written keeps the composer.
  const [isQuestionnaireVisible, setIsQuestionnaireVisible] = useState(() => Boolean(pendingUserInputRequest)
    || (waitingItems.length > 0 && !editing.draft.text.trim()));
  // Each page portals its actions into its own cluster, so switching pages crossfades them like the panels above.
  const [pageActionTargets, setPageActionTargets] = useState<ReadonlyMap<string, HTMLDivElement>>(() => new Map());
  const pageActionTargetRefs = useRef(new Map<string, (element: HTMLDivElement | null) => void>());
  const getPageActionTargetRef = (page: string) => {
    let ref = pageActionTargetRefs.current.get(page);
    if (!ref) {
      ref = element => {
        if (!element) pageActionTargetRefs.current.delete(page);
        setPageActionTargets(current => {
          if ((current.get(page) ?? null) === element) return current;
          const next = new Map(current);
          if (element) next.set(page, element);
          else next.delete(page);
          return next;
        });
      };
      pageActionTargetRefs.current.set(page, ref);
    }
    return ref;
  };
  const getPageActionTarget = (page: string) => pageActionTargets.get(page) ?? null;
  const isLaunchingDraft = thread.isDraft && turns.length > 0;
  const isSending = editing.isSubmitting;
  const value = isSending || isLaunchingDraft ? "" : editing.draft.text;
  const attachments = isSending || isLaunchingDraft ? [] : editing.draft.attachments;
  const [isRecoveringInterruptedTurn, setIsRecoveringInterruptedTurn] = useState(false);
  const [isStopping, setIsStopping] = useState(false);
  const [isStickyComposerCollapsed, setIsStickyComposerCollapsed] = useState(false);
  const trimmedValue = value.trim();
  const isAttaching = editing.isAttaching;
  const hasPendingUserInputRequest = pendingUserInputRequest !== null;
  const visiblePendingUserInputRequest = pendingUserInputRequest;
  const hasVisiblePendingUserInputRequest = visiblePendingUserInputRequest !== null;
  const hasQuestionnaire = questionnairePages.pages.length > 0;
  const shownPage = questionnairePages.shown;
  const shownItem = waitingItems.find(({ key }) => key === shownPage) ?? null;
  const questionnaireRequestKey = pendingUserInputRequest?.requestKey ?? "";
  const showQuestionnairePanel = hasQuestionnaire && isQuestionnaireVisible;
  const [isFooterHovered, setIsFooterHovered] = useState(false);
  /** The mode button showed while the pointer was on the footer; it stays until the pointer leaves. */
  const [isModeButtonHeld, setIsModeButtonHeld] = useState(false);
  const composerInputRef = useRef<PlaintextEditableHandle>(null);
  const filePickerRef = useRef<HTMLInputElement>(null);
  const removeAttachment = (id: string) => {
    const current = editing.session.getSnapshot().draft;
    const next = current.attachments.filter(attachment => attachment.id !== id);
    const edits = renumberAttachmentReferences(current.text, current.attachments, next);
    if (!composerInputRef.current?.canEdit()) return;
    if (!composerInputRef.current.applyEdits(current.text, edits)) return;
    editing.session.edit(draft => {
      const attachments = draft.attachments.filter(attachment => attachment.id !== id);
      return { ...draft, attachments, text: applyAttachmentTextEdits(draft.text,
        renumberAttachmentReferences(draft.text, draft.attachments, attachments)) };
    });
  };
  const focusAfterSendRef = useRef(false);
  const isProviderUnavailable = !isCommentMode && !installedProviderKeys.some(key => key === thread.harness);
  const isThreadStateBroken = hasStaleApprovalState(threadState);
  const isApprovalBlocked = isCurrentTurnWaitingOnApproval(threadState);
  // The thread's own status (from its lifecycle) says whether it is working; turn statuses are provider detail.
  const isActiveThread = isThreadStatusActive(thread.status);
  const canRecoverInterruptedTurn = isWorkbenchThreadRecoveryEligible(threadState, threadLifecycle, {
    hasPendingUserInput: hasPendingUserInputRequest, hasQueuedAnswer: hasQueuedQuietAnswer(turns), controlsMode,
  });
  const isInputDisabled = isSending || isLaunchingDraft || isRecoveringInterruptedTurn || isAttaching || isThreadStateBroken;
  useLayoutEffect(() => {
    if (autoFocusOnEntry && !isInputDisabled && !showQuestionnairePanel
      && !isStickyComposerCollapsed && !isCoarseTouchEnvironment()) {
      composerInputRef.current?.focus();
    }
  }, []);
  useLayoutEffect(() => {
    if (!focusAfterSendRef.current || isInputDisabled) return;
    focusAfterSendRef.current = false;
    if (!isCoarseTouchEnvironment()) composerInputRef.current?.focus();
  }, [isInputDisabled]);
  // Seeds, such as feedback being addressed or references dropped on create-new-thread, join the new-thread composer through
  // the normal draft path: taken after the draft session attaches, and again whenever one arrives while it stays open, so each
  // saves as an ordinary edit rather than a detached flush.
  useEffect(() => {
    if (composerTarget.kind !== "new") return;
    const take = () => {
      const seed = takeNewThreadSeed(projectId);
      if (!seed) return;
      editing.session.edit((draft) => {
        const current = draft.references ?? [];
        const known = new Set(current.map(composerReferenceKey));
        return {
          ...draft,
          references: [...current, ...seed.references.filter(reference => !known.has(composerReferenceKey(reference)))],
          text: seed.promptBlocks.reduce(appendPromptBlock, draft.text),
        };
      });
      composerInputRef.current?.focus();
    };
    take();
    return subscribeNewThreadSeeds(take);
  }, [composerTarget.kind, projectId]);
  const draftReferences = isSending || isLaunchingDraft ? [] : editing.draft.references ?? [];
  // Picked references join only thread messages; drafts keep their own durable references. A report both picked and
  // saved in the draft is one reference.
  const pickedReferences = useMemo(() => thread.isDraft ? [] : selectedReferences ?? [], [selectedReferences, thread.isDraft]);
  const pickedKeys = new Set(pickedReferences.map(composerReferenceKey));
  const references: readonly ComposerReference[] = [
    ...pickedReferences, ...draftReferences.filter(reference => !pickedKeys.has(composerReferenceKey(reference))),
  ];
  const isSendDisabled = isInputDisabled || isProviderUnavailable
    || (!isActiveThread && !hasEffectiveProfile);
  const isShiftPressed = useNonTextInputShiftKey({
    allowWhileTextInputFocused: true,
  });
  const hasSendableInput = Boolean(trimmedValue || attachments.length || references.length);
  const willStayInCreate = thread.isDraft && isShiftPressed && hasSendableInput && !isSendDisabled;
  const autoCompactCause = thread.autoCompactCause ?? null;
  // Shift skips compaction, except a staged provider switch, which only compaction can make.
  const autoCompactSkippable = !autoCompactCause || ThreadAutoCompactCauses.skippable(autoCompactCause);
  const compactsDespiteShift = !isShiftPressed || !autoCompactSkippable;
  const sendCompactCause = hasSendableInput && !isSendDisabled && compactsDespiteShift ? autoCompactCause : null;
  const willAutoCompactOnSend = Boolean(sendCompactCause);
  const compactSendHold = useCompactSendHold(willAutoCompactOnSend, onCompactSendHoldChange);
  const resumeCompactCause = canRecoverInterruptedTurn && !isRecoveringInterruptedTurn && hasEffectiveProfile && compactsDespiteShift
    ? autoCompactCause : null;
  const willAutoCompactOnResume = Boolean(resumeCompactCause);
  const sendButtonLabel = isSending
    ? "Sending..."
    : isAttaching
      ? "Attaching..."
      : isThreadStateBroken
        ? "Unavailable"
        : willStayInCreate ? `${sendLabel} (stay in create new thread)`
        : autoCompactSendLabel(sendLabel, sendCompactCause);
  useEffect(() => {
    onDraftSessionChange?.(editing.session);
    return () => onDraftSessionChange?.(null);
  }, [editing.session, onDraftSessionChange]);
  const stopControlState = getThreadComposerStopControlState({
    hasPendingUserInputRequest, isActiveThread, isCommentMode, isStopping,
    // A launching draft previews the working thread it becomes, so its control does not swap on handoff.
    canSnooze: isLaunchingDraft || sidebarEntry?.entryKind === "thread" && isWorkbenchThreadSnoozeAvailable(sidebarEntry),
    canSettle: Boolean(client.controls && summary && userThread
      && isWorkbenchThreadSettlementAvailable(userThread, summary.summary.facts)),
    isApprovalBlocked,
    shiftKey: isShiftPressed,
    snoozed: sidebarEntry?.entryKind === "thread" && sidebarEntry.metadata.snoozed,
  });
  const isStopDisabled = isLaunchingDraft || stopControlState.disabled;
  const helperText = isProviderUnavailable
      ? `Provider ${thread.harness} is not installed. Saved input is retained.`
      : !hasEffectiveProfile
      ? composerSettings.profileError
      : hasQuestionnaire
      ? "\xa0"
      : isAttaching
        ? "Attaching pasted image..."
        : isThreadStateBroken
            ? "Thread state is out of sync. Sending is disabled here."
            : "";
  const composerPlaceholder = isCommentMode
    ? "Write a comment..."
    : isThreadStateBroken
    ? "New messages are disabled for this thread."
    : isProviderUnavailable
      ? "This provider is not installed."
      : isActiveThread
        ? "Message the current turn..."
        : thread.isDraft
          ? "Start a new thread..."
          : "Continue this thread...";
  const showStopButton = stopControlState.visible;
  const composerHighlights = useMemo(() => (
    buildInlineMentionHighlights(value, highlightSources)
  ), [highlightSources, value]);
  const composerOverlayHighlights = useMemo(() => toInlineMentionOverlayHighlights(composerHighlights), [composerHighlights]);

  // A question the agent waits on opens its own page; the toggle then switches between the pages and the message.
  const pendingRequestId = visiblePendingUserInputRequest?.request.id ?? null;
  const choosePage = waitingQuestionnaires?.choosePage;
  useEffect(() => {
    if (!pendingRequestId) return;
    choosePage?.(PENDING_QUESTIONNAIRE_PAGE);
    setIsQuestionnaireVisible(true);
  }, [choosePage, pendingRequestId, thread.id]);
  // A background question arriving later waits behind the toggle.
  useEffect(() => {
    if (!hasQuestionnaire) setIsQuestionnaireVisible(false);
  }, [hasQuestionnaire]);
  // The transcript marks where the shown page was asked.
  const showPage = waitingQuestionnaires?.showPage;
  const reportedPage = showQuestionnairePanel ? shownPage : null;
  useEffect(() => {
    showPage?.(reportedPage);
  }, [reportedPage, showPage]);
  useEffect(() => () => showPage?.(null), [showPage]);

  const submit = async (shiftKey = isShiftPressed) => {
    if (!hasSendableInput || isSendDisabled) {
      return;
    }
    // A launch disables input until the thread (or, staying in create, the next draft) can take it.
    focusAfterSendRef.current = thread.isDraft;

    // Drafts launch from saved references; existing threads carry every attached reference in their next message.
    const input = createThreadComposerMessageInput(
      trimmedValue,
      attachments,
      thread.isDraft ? [] : references,
    );

    const activatedSkillPaths = getActivatedWorkbenchSkillPaths(composerHighlights);
    setError("");
    // Always claimed, even when empty, so the daemon can check them against its own skill catalog.
    const send = (onThreadLaunched?: WorkbenchSendThreadMessageOptions["onThreadLaunched"], message = input) => onSendMessage(thread.id, message, {
      activatedSkillPaths,
      ...(!thread.isDraft && shiftKey ? { skipAutoCompact: true } : {}),
      ...(!thread.isDraft && !shiftKey ? { expectAutoCompact: willAutoCompactOnSend } : {}),
      ...(thread.isDraft && shiftKey ? { stayInCreate: true } : {}),
      onThreadLaunched,
    }).catch((sendError: unknown) => {
      onSubmitRejected?.(sendError);
      throw sendError;
    });
    if (!thread.isDraft) {
      await editing.session.submitAccepted(async draft => {
        // A file reaches the thread from its saved app content, so one not saved yet saves before it sends.
        const saved = draft.attachments.some(needsSaveBeforeSend)
          ? await composer.save(() => draft, { reason: "submission", detached: false }) : null;
        await send(undefined, saved
          ? createThreadComposerMessageInput(trimmedValue, saved.attachments, references) : input);
        if (pickedReferences.length) onReferencesSent?.(pickedReferences);
      }, () => composer.clear(), "message");
      return;
    }
    await threadController.actions.submitDraft(
      createThreadComposerMessageInput(trimmedValue, attachments, references),
      accept => editing.session.submit(async (submitted, options) => {
        return await runThreadComposerSubmission({
          clearDurableDraft: () => composer.clear(),
          preserveDurableDraft: async () => {
            await composer.save(() => submitted, { reason: "submission", detached: options.detached });
          },
          send: () => send(accept),
          showError: setError,
        });
      }),
      { stayInCreate: shiftKey },
    );
  };

  const stop = async (action: ThreadComposerStopAction = stopControlState.action) => {
    if (isStopDisabled) {
      return;
    }

    setIsStopping(true);
    setError("");
    try {
      if (action === "settle") {
        if (!userThread) throw new Error("The thread is no longer available.");
        const accepted = await client.controls?.threadAction(userThread.threadId, { kind: "settle" });
        if (!accepted) throw new Error("The thread changed before it could be settled.");
        onThreadSettled?.({ kind: "provider", threadId: userThread.threadId }, projectId);
      } else if (action === "snooze") {
        await threadController.actions.snooze(questionnaireRequestKey || undefined);
      } else {
        await onStopThread(thread.id);
      }
    } catch (stopError) {
      setError(stopError instanceof Error ? stopError.message : "Unable to update that turn.");
    } finally {
      setIsStopping(false);
    }
  };

  const recoverInterruptedTurn = async (shiftKey = isShiftPressed) => {
    if (!canRecoverInterruptedTurn || isRecoveringInterruptedTurn || !hasEffectiveProfile) {
      return;
    }

    setIsRecoveringInterruptedTurn(true);
    setError("");
    try {
      await onSendMessage(thread.id, createWorkbenchThreadRecoveryInput(),
        shiftKey ? { skipAutoCompact: true } : { expectAutoCompact: willAutoCompactOnResume });
    } catch (resumeError) {
      // A resume bounced because compaction became due leaves the compact badge showing for a deliberate retry.
      if (isThreadMessageNotSentError(resumeError)) return;
      setError(resumeError instanceof Error ? resumeError.message : "Unable to resume that interrupted turn.");
    } finally {
      setIsRecoveringInterruptedTurn(false);
    }
  };

  const handleSubmit = (event: SubmitEvent<HTMLFormElement>) => {
    event.preventDefault();
    void submit();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") compactSendHold.cancel();
    const action = getThreadComposerEnterAction({
      key: event.key, shiftKey: event.shiftKey, ctrlKey: event.ctrlKey, modifier: hasHoldConfirmModifier(event),
      isComposing: isComposing || event.nativeEvent.isComposing,
      isMobile: isCoarseTouchEnvironment(),
      holdsToCompact: willAutoCompactOnSend,
      modifierConfirms: compactSendHold.modifierConfirms,
    });
    if (!action) return;
    event.preventDefault();
    if (action === "compactHold") {
      if (!event.repeat) compactSendHold.begin(event.timeStamp);
      return;
    }
    if (action === "nudge") {
      if (!event.repeat) compactSendHold.nudge();
      return;
    }
    void submit(action === "alt");
  };

  const handleKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" && compactSendHold.release(event.timeStamp)) void submit(false);
  };

  // A draft has no thread on its daemon yet, so its folder answers.
  const locateFile = projectFileLocator((thread.isDraft
    ? client.mounted?.draftContextFor(thread.id) : client.mounted?.threadContextFor(thread.id)) ?? null);
  const attachFiles = (files: readonly File[]) => {
    setError("");
    void editing.session.addAttachments(async () => {
      const { attachments: created, refused } = await createComposerAttachments(files, { locate: locateFile });
      if (refused.length) setError(refused.join(" "));
      return created;
    });
  };
  // A drop lands on the page shown: a questionnaire that takes files, or else the message, which then shows.
  const pageFileSinks = useRef(new Map<string, (files: readonly File[]) => void>());
  const pageFileSinkSetters = useRef(new Map<string, (sink: ((files: readonly File[]) => void) | null) => void>());
  const pageFileSink = (page: string) => {
    let setter = pageFileSinkSetters.current.get(page);
    if (!setter) {
      setter = sink => { if (sink) pageFileSinks.current.set(page, sink); else pageFileSinks.current.delete(page); };
      pageFileSinkSetters.current.set(page, setter);
    }
    return setter;
  };
  const dropFiles = (files: readonly File[]) => {
    const pageSink = showQuestionnairePanel ? pageFileSinks.current.get(shownPage) : undefined;
    if (pageSink) return pageSink(files);
    setIsQuestionnaireVisible(false);
    attachFiles(files);
  };
  useThreadFileSink(dropFiles);

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    const files = readTransferFiles(event.clipboardData.items);
    if (!files.length) {
      return;
    }

    event.preventDefault();
    setError("");
    attachFiles(files);
  };

  const stopPresentations: Record<ThreadComposerStopAction, { label: string; pendingLabel: string; Icon: typeof SquareIcon }> = {
    settle: { label: "Settle thread", pendingLabel: "Settling thread", Icon: SettleThreadIcon },
    snooze: { label: "Snooze thread", pendingLabel: "Snoozing thread", Icon: SnoozedThreadIcon },
    stop: { label: isActiveThread ? "Stop current turn" : "Dismiss questionnaire", pendingLabel: "Stopping current turn", Icon: SquareIcon },
  };
  const stopPresentation = stopPresentations[stopControlState.action];
  // Shift picks the button's other action on a keyboard; its menu offers every one, which is touch's only way to them.
  const stopMenu: WorkbenchContextMenuDefinition | null = stopControlState.actions.length > 1 && !isStopDisabled ? {
    id: `composer-stop:${thread.id}`,
    label: "Thread actions",
    items: stopControlState.actions.map(action => {
      const { Icon, label } = stopPresentations[action];
      return { id: action, icon: <Icon size={16} />, label, onSelect: () => { void stop(action); } };
    }),
  } : null;
  const stopButton = showStopButton ? (
    <ContextMenuCapability menu={stopMenu}>
      <PrimaryButton
        type="button"
        aria-label={isStopping ? stopPresentation.pendingLabel : stopPresentation.label}
        {...tooltip(stopPresentation.label)}
        disabled={isStopDisabled}
        pendingHalo={isStopping}
        shape="circle"
        onClick={() => {
          void stop();
        }}
      >
        <stopPresentation.Icon size={18} />
      </PrimaryButton>
    </ContextMenuCapability>
  ) : null;
  const resumeButtonLabel = isRecoveringInterruptedTurn ? "Resuming thread"
    : autoCompactSendLabel("Resume thread", resumeCompactCause);
  // Shift's alternates as menus: a compact-first send asks on touch which way to go, since a tap should never compact
  // unasked; a draft can launch and stay in create new thread.
  const sendable = hasSendableInput && !isSendDisabled;
  const sendMenuOnTap = Boolean(sendable && !thread.isDraft && sendCompactCause && autoCompactSkippable);
  const sendMenu: WorkbenchContextMenuDefinition | null = !sendable ? null
    : sendMenuOnTap && sendCompactCause ? autoCompactSendMenu({
      cause: sendCompactCause, Icon: SendHorizontalIcon, id: `composer-send:${thread.id}`, label: sendLabel,
      onSend: skipAutoCompact => { void submit(skipAutoCompact); },
    })
    : thread.isDraft ? {
      id: `composer-send:${thread.id}`,
      label: sendLabel,
      items: [
        { id: "send", icon: <SendHorizontalIcon size={16} />, label: sendLabel, onSelect: () => { void submit(false); } },
        { id: "stay", icon: <ListEndIcon size={16} />, label: `${sendLabel} and stay in create new thread`, onSelect: () => { void submit(true); } },
      ],
    } : null;
  const resumeMenu = resumeCompactCause && autoCompactSkippable ? autoCompactSendMenu({
    cause: resumeCompactCause, Icon: PlayIcon, id: `composer-resume:${thread.id}`, label: "Resume",
    onSend: skipAutoCompact => { void recoverInterruptedTurn(skipAutoCompact); },
  }) : null;
  const resumeButton = !canRecoverInterruptedTurn ? null : (
    <ContextMenuCapability menu={resumeMenu} tapOpens>
      <PrimaryButton
        type="button"
        aria-label={resumeButtonLabel}
        {...tooltip(resumeButtonLabel)}
        disabled={isRecoveringInterruptedTurn || !hasEffectiveProfile}
        shape="circle"
        onClick={event => {
          void recoverInterruptedTurn(event.shiftKey);
        }}
      >
        <PlayIcon size={18} />
        {resumeCompactCause ? <AutoCompactSendBadge cause={resumeCompactCause} /> : null}
      </PrimaryButton>
    </ContextMenuCapability>
  );
  // Only a question the agent is stopped on signals; background asks wait quietly in the picker. While the message box shows,
  // the toggle (and the collapsed row) carry the sidebar footer's corner dot; the composer takes the needs-attention look only
  // while that question's page is the one shown.
  const blockedOnUser = hasVisiblePendingUserInputRequest;
  const pageLabels = questionnairePages.pages.map(page => {
    const item = waitingItems.find(({ key }) => key === page);
    const request = page === PENDING_QUESTIONNAIRE_PAGE ? visiblePendingUserInputRequest?.request : item?.request;
    return {
      page,
      label: request ? getThreadUserInputRequestPreviewText(request) : "",
      blocking: page === PENDING_QUESTIONNAIRE_PAGE,
      kept: item?.state === "kept",
    };
  });
  const waitingToggleIcon = (
    <ThreadQuestionnaireWaitingBadge shown={blockedOnUser}><QuestionnaireListIcon size={20} /></ThreadQuestionnaireWaitingBadge>
  );
  const openPage = (page: string) => {
    choosePage?.(page);
    setIsQuestionnaireVisible(true);
  };
  // The mode button leads back to the message from the pages, and from the message to the question the agent is stopped on.
  // With neither it hides, but not from under the pointer: once shown while the footer is hovered it stays, disabled, until the
  // pointer leaves, so the pager beside it holds still. Showing never waits.
  const modeButtonWanted = showQuestionnairePanel || blockedOnUser;
  if (isFooterHovered && modeButtonWanted && !isModeButtonHeld) setIsModeButtonHeld(true);
  const modeButtonShown = modeButtonWanted || isModeButtonHeld;
  const modeLabel = showQuestionnairePanel ? "Show composer"
    : blockedOnUser ? "Show the question the agent is waiting on" : "No question is holding the agent";
  const waitingTooltip = blockedOnUser ? <ThreadQuestionnaireWaitingTooltip pages={pageLabels} /> : null;
  const modeTooltip = showQuestionnairePanel ? modeLabel : waitingTooltip ?? modeLabel;
  const questionnaireModeButton = !hasQuestionnaire ? null : (
    <CollapsingSlot gap="after" shown={modeButtonShown}>
      <button
        type="button"
        aria-label={modeLabel}
        {...tooltip(modeTooltip)}
        className={joinClasses(
          "relative inline-flex size-10 shrink-0 items-center justify-center rounded-full border transition",
          "border-[color-mix(in srgb, var(--text) 12%, transparent)] bg-[color-mix(in srgb, var(--bg) 96%, transparent)] [--fg-bg: color-mix(in srgb, var(--bg) 96%, var(--app-bg-solid))] text-fg/muted",
          "enabled:hover:text-text disabled:cursor-default disabled:opacity-45",
        )}
        disabled={!showQuestionnairePanel && !blockedOnUser}
        onClick={() => {
          if (showQuestionnairePanel) setIsQuestionnaireVisible(false);
          else if (blockedOnUser) openPage(PENDING_QUESTIONNAIRE_PAGE);
        }}
      >
        {showQuestionnairePanel ? <MessageSquareIcon size={20} /> : waitingToggleIcon}
      </button>
    </CollapsingSlot>
  );
  const collapsedMark = blockedOnUser ? waitingToggleIcon : null;

  // Permission requests (MCP tool call, sign-in, connect, register, subscribe, network access) are answered with their own decision controls.
  const pendingPermission = visiblePendingUserInputRequest?.request.permission;
  const pendingMcpSubject: ThreadPermissionRequestSubject | null = pendingPermission?.kind === "network"
    ? { ...pendingPermission, reachable: networkReach.reach.has(pendingPermission.target.daemonId) }
    : pendingPermission ?? null;
  const isPendingPageShown = shownPage === PENDING_QUESTIONNAIRE_PAGE;
  const shownQuestionnaireRequest = isPendingPageShown ? visiblePendingUserInputRequest?.request ?? null : shownItem?.request ?? null;
  const questionnairePreviewText = showQuestionnairePanel && shownQuestionnaireRequest
    ? getThreadUserInputRequestPreviewText(shownQuestionnaireRequest) : "";
  const pager = (
    <ThreadQuestionnairePager
      atMessage={!showQuestionnairePanel}
      onMessage={() => setIsQuestionnaireVisible(false)}
      onPage={openPage}
      pages={pageLabels}
      shown={shownPage}
    />
  );
  // Desktop keeps the jump on the moments rail; a phone's floats just above the composer, taking no composer space.
  const floatingJumpToEnd = stickyMode ? (
    <span className="absolute right-0 bottom-[calc(100%+0.5rem)] z-10">
      <ThreadJumpToEndButton className="rounded-full border border-fg/10 bg-canvas/90 backdrop-blur-[8px] md:hidden" />
    </span>
  ) : null;
  const pageHeaderActions = (askedAfterItemId: string | null) => askedAfterItemId
    ? <ThreadQuestionnaireHeaderActions><ThreadQuestionnaireJumpButton itemId={askedAfterItemId} /></ThreadQuestionnaireHeaderActions>
    : undefined;
  const stickyPreviewKind = questionnairePreviewText
    ? "questionnaire"
    : trimmedValue
      ? "draft"
      : "placeholder";
  const stickyPreviewText = (
    questionnairePreviewText || trimmedValue || composerPlaceholder
  ).replace(/\s+/g, " ").trim();
  const collapsedAttachmentPreviews = attachments.slice(0, 3);
  const hiddenAttachmentCount = Math.max(0, attachments.length - collapsedAttachmentPreviews.length);
  const effectiveSurface = stickyMode ? "bare" : surface;
  const hasNormalComposerSupplementalContent = attachments.length > 0 || Boolean(helperText);
  const isComposerPanelActive = !showQuestionnairePanel;
  const isPageActive = (page: string) => showQuestionnairePanel && shownPage === page;
  const activePanelKey = showQuestionnairePanel ? `page:${shownPage}` : "composer";
  const composerForm = (
      <form
        className={joinClasses(
          layout === "thread" && !stickyMode
            ? "mt-6 border-t border-[color-mix(in srgb, var(--text) 10%, transparent)] pt-4"
            : "m-0",
        )}
        onSubmit={handleSubmit}
      >
        <div className={effectiveSurface === "card"
          ? "rounded-[1.15rem] bg-fg/4 p-3"
          : "p-0"}>
          {header ? (
            <div className="mb-3 px-1">
              {header}
            </div>
          ) : null}
          <SurfacePanels activeKey={activePanelKey}>
                {visiblePendingUserInputRequest ? (
                <SurfacePanels.Panel active={isPageActive(PENDING_QUESTIONNAIRE_PAGE)}>
                {pendingMcpSubject ? <>
                <ThreadPermissionRequestPanel
                  key={`${projectId}:${thread.id}:${questionnaireRequestKey}`}
                  agents={agents}
                  contentClassName={stickyMode ? stickyComposerContentClassName : undefined}
                  onOpenMcpSettings={onOpenMcpSettings}
                  subject={pendingMcpSubject}
                  reason={visiblePendingUserInputRequest.request.questions[0]?.question ?? ""}
                  actionTarget={getPageActionTarget(PENDING_QUESTIONNAIRE_PAGE)}
                  stop={showStopButton && stopControlState.actions.includes("stop") ? {
                    run: () => { void stop("stop"); }, pending: isStopping, disabled: isStopDisabled, label: stopPresentations.stop.label,
                  } : null}
                  onDecide={async decision => {
                    try {
                      // Approval writes a grant on the target daemon, so it goes through the app rather than a plain answer.
                      if (pendingMcpSubject.kind === "network" && decision !== "deny") {
                        if (!workspaceClient) throw new Error("The app connection is unavailable.");
                        await workspaceClient.approveNetwork(thread.id, questionnaireRequestKey);
                        return;
                      }
                      await questionnaire.submit(
                        pendingMcpSubject.kind === "network" ? NetworkAccessDecision.response(false) : mcpToolRequestResponse(decision),
                        buildPendingUserInputRequestSubmissionOptions(turns, visiblePendingUserInputRequest),
                      );
                    } catch (submitError) {
                      onSubmitRejected?.(submitError);
                      throw submitError;
                    }
                  }}
                /></> : <ThreadUserInputRequest
                  key={`${projectId}:${thread.id}:${questionnaireRequestKey}`}
                  agents={agents}
                  contentClassName={stickyMode ? stickyComposerContentClassName : undefined}
                  draft={threadQuestionnaireDraft}
                  files={{ locate: locateFile, onSink: pageFileSink(PENDING_QUESTIONNAIRE_PAGE) }}
                  headerActions={pageHeaderActions(waitedQuestionnaireItemId)}
                  highlightSources={highlightSources}
                  spellCheck={composerSpellCheck}
                  submitTarget={getPageActionTarget(PENDING_QUESTIONNAIRE_PAGE)}
                  onDraftChange={questionnaire.save}
                  onDraftClear={questionnaire.clear}
                  request={visiblePendingUserInputRequest.request}
                  mode="live"
                  autoCompactCause={autoCompactCause}
                  onCompactSendHoldChange={onCompactSendHoldChange}
                  onSubmit={async (response, options) => {
                    try {
                      await questionnaire.submit(response, {
                        ...buildPendingUserInputRequestSubmissionOptions(turns, visiblePendingUserInputRequest),
                        ...options,
                      });
                    } catch (submitError) {
                      onSubmitRejected?.(submitError);
                      throw submitError;
                    }
                  }}
                />}
                </SurfacePanels.Panel>
                ) : null}
                {waitingItems.map(item => (
                  <SurfacePanels.Panel active={isPageActive(item.key)} key={item.key}>
                    <ThreadWaitingQuestionnaireForm
                      autoCompactCause={autoCompactCause}
                      onCompactSendHoldChange={onCompactSendHoldChange}
                      contentClassName={stickyMode ? stickyComposerContentClassName : undefined}
                      files={{ locate: locateFile, onSink: pageFileSink(item.key) }}
                      headerActions={pageHeaderActions(item.askedAfterItemId)}
                      highlightSources={highlightSources}
                      item={item}
                      presentation="full"
                      spellCheck={composerSpellCheck}
                      submitTarget={getPageActionTarget(item.key)}
                    />
                  </SurfacePanels.Panel>
                ))}
            <SurfacePanels.Panel active={isComposerPanelActive}>
              <div className={stickyMode ? `${stickyComposerContentClassName} pl-[var(--composer-lead-inset,0px)]` : undefined}>
                <span className="sr-only">{isCommentMode ? "Write comment" : "Message thread"}</span>
                <ComposerReferencePills
                  className="mb-2 px-1"
                  lines={lineChips}
                  onRemove={(reference) => {
                    const key = composerReferenceKey(reference);
                    if (pickedKeys.has(key)) onReferenceDeselect?.(reference);
                    if (!draftReferences.some(item => composerReferenceKey(item) === key)) return;
                    editing.session.edit((draft) => ({
                      ...draft, references: (draft.references ?? []).filter(item => composerReferenceKey(item) !== key),
                    }));
                  }}
                  references={references}
                />
                <PlaintextEditable
                  ref={composerInputRef}
                  acceptsDraggedText
                  attachmentCount={attachments.length}
                  onEditError={error => editing.session.reportError(error, "Unable to edit attachment references.")}
                  id={`thread-composer:${thread.id}`}
                  ariaLabel={isCommentMode ? "Write comment" : "Message thread"}
                  className={`${threadPlaintextEditableClassName} min-h-[5.75rem] w-full border-0 bg-transparent px-1 py-1 text-[0.96em] leading-[1.65] text-text outline-none`}
                  disabled={isInputDisabled}
                  placeholder={composerPlaceholder}
                  highlights={composerOverlayHighlights}
                  mentionSources={highlightSources}
                  mentionSuggestionsPlacement="above"
                  spellCheck={composerSpellCheck}
                  value={value}
                  onChange={(nextValue) => {
                    editing.session.edit((draft) => ({ ...draft, text: nextValue }));
                    if (error) {
                      setError("");
                    }
                  }}
                  onCompositionStart={() => {
                    setIsComposing(true);
                  }}
                  onCompositionEnd={() => {
                    setIsComposing(false);
                  }}
                  onBlur={compactSendHold.cancel}
                  onKeyDown={handleKeyDown}
                  onKeyUp={handleKeyUp}
                  onPaste={handlePaste}
                />
                {hasNormalComposerSupplementalContent ? (
                  <div className="mt-3 space-y-3">
                    {attachments.length ? <ComposerAttachments attachments={attachments} disabled={isInputDisabled || isComposing}
                      onRemove={removeAttachment}
                      onReference={number => composerInputRef.current?.insertText(`#[attach:${number}]`)} /> : null}
                    {helperText ? (
                      <p className={joinClasses(
                        attachments.length ? "mt-2 mb-0 px-1 text-[0.78em] leading-[1.6]" : "m-0 px-1 text-[0.78em] leading-[1.6]",
                        isThreadStateBroken ? "text-danger" : "text-fg/muted",
                      )}>
                        {helperText}
                      </p>
                    ) : null}
                  </div>
                ) : null}
              </div>
            </SurfacePanels.Panel>
          </SurfacePanels>
          <div
            className={`
              flex min-w-0 items-center justify-between gap-3
              ${showQuestionnairePanel && shownQuestionnaireRequest ? "mt-[0.1rem]" : "mt-3"}
            `}
            onPointerEnter={() => setIsFooterHovered(true)}
            onPointerLeave={() => {
              setIsFooterHovered(false);
              setIsModeButtonHeld(false);
            }}
          >
            <div className="flex min-w-0 shrink items-center gap-2">
              <IconButton display="hover-border" disabled={isInputDisabled} label="Attach files"
                onClick={() => filePickerRef.current?.click()}>
                <PaperclipIcon size={20} />
              </IconButton>
              <input ref={filePickerRef} className="hidden" multiple tabIndex={-1} type="file" onChange={event => {
                const files = [...event.currentTarget.files ?? []];
                event.currentTarget.value = "";
                if (files.length) dropFiles(files);
              }} />
              {questionnaireModeButton}
              {pager}
              {isComposerPanelActive ? controlNotice : null}
            </div>
            <div className="flex min-w-0 flex-1 items-center justify-end gap-2">
              <div className="grid min-w-0 flex-1 grid-cols-[minmax(0, 1fr)]">
                <div
                  aria-hidden={!isComposerPanelActive}
                  className={`${actionClusterClassName} flex min-w-0 items-center justify-end gap-2`}
                  data-active={isComposerPanelActive ? "true" : "false"}
                  inert={!isComposerPanelActive}
                >
                  {composerSettings.ribbon}
                  <div className="flex shrink-0 items-center gap-2">
                    {leadingActions}
                    <ContextMenuCapability menu={sendMenu} tapOpens={sendMenuOnTap}>
                      <PrimaryButton
                        type="submit"
                        onClick={event => {
                          event.preventDefault();
                          void submit(event.shiftKey);
                        }}
                        disabled={!hasSendableInput || isSendDisabled}
                        shape="circle"
                        aria-label={sendButtonLabel}
                        {...tooltip(sendButtonLabel)}
                        {...compactSendHold.sendButton}
                        pendingHalo={isSending && !isLaunchingDraft || isAttaching}
                      >
                        <SendHorizontalIcon size={20} />
                        {sendCompactCause ? <AutoCompactSendBadge cause={sendCompactCause} /> : null}
                        {willStayInCreate ? <SendActionBadge><ListEndIcon size={12} /></SendActionBadge> : null}
                      </PrimaryButton>
                    </ContextMenuCapability>
                    {trailingActions}
                    {resumeButton}
                  </div>
                </div>
                {questionnairePages.pages.map(page => (
                  <div
                    key={page}
                    ref={getPageActionTargetRef(page)}
                    aria-hidden={!isPageActive(page)}
                    className={`${actionClusterClassName} flex items-center justify-end gap-2`}
                    data-active={isPageActive(page) ? "true" : "false"}
                    inert={!isPageActive(page)}
                  />
                ))}
              </div>
              {/* Stop and snooze act on the agent, so they sit where the agent is: the message box and the page it is stopped on. */}
              {stopButton ? (
                <CollapsingSlot gap="before" shown={isComposerPanelActive || isPendingPageShown && !pendingMcpSubject}>
                  {stopButton}
                </CollapsingSlot>
              ) : null}
            </div>
          </div>
        </div>
        {error ? (
          <p className="mt-2 mb-0 text-[0.84em] leading-[1.6] text-danger">{error}</p>
        ) : null}
      </form>
  );
  const composerContent = stickyMode ? (
    <StickyComposerSurface
      above={floatingJumpToEnd}
      attention={showQuestionnairePanel && isPendingPageShown && blockedOnUser}
      bottomUi={bottomUi}
      collapseLabel="Collapse composer"
      collapsed={isStickyComposerCollapsed}
      collapsedAccessory={collapsedAttachmentPreviews.length || collapsedMark ? (
        <>
          {collapsedAttachmentPreviews.map((attachment, index) => (
            <span
              key={attachment.id}
              onClick={(event) => {
                event.stopPropagation();
              }}
            >
              <ComposerAttachmentPreview attachment={attachment} className="size-10 rounded-[0.75rem]" index={index} size="small" />
            </span>
          ))}
          {hiddenAttachmentCount ? (
            <span className="inline-flex size-10 items-center justify-center rounded-[0.75rem] bg-fg/6 text-[0.76em] font-medium text-fg/muted">
              +{hiddenAttachmentCount}
            </span>
          ) : null}
          {collapsedMark ? (
            <span className="inline-flex items-center" {...waitingTooltip ? tooltip(waitingTooltip) : {}}>{collapsedMark}</span>
          ) : null}
        </>
      ) : undefined}
      collapsedContent={stickyPreviewText}
      collapsedLabel="Expand composer"
      collapsedPreviewKind={stickyPreviewKind}
      onCollapsedChange={setIsStickyComposerCollapsed}
    >
      {composerForm}
    </StickyComposerSurface>
  ) : composerForm;

  return (
    <>
      {composerContent}
      {composerSettings.editor}
      {typeof children === "function" ? children({ isProfilePickerOpen }) : children}
    </>
  );
}
