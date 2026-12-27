/*
 * Exports:
 * - default ThreadUserInputRequest: render full or compact questionnaires (reaction questions' options as reaction buttons), including loading, live answers, previews, and history;
 *   Enter submits from the last answer and Ctrl/Cmd+Enter from any; a compact-first answer needs Enter held, or on touch a choice
 *   from the submit menu; hosts may put controls beside the title.
 * - ThreadUserInputRequestFiles: how a hosting composer hands a live page dropped files.
 * Local components bind a keyed editing session; approval command, path and auto-review context render through ThreadApprovalContext.
 * Approvals whose context says what they do are titled as a question naming the agent they reach (a forwarded one's subagent); others
 * keep their title, with a forwarded one's subagent beside it.
 */
"use client";

import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { applyAttachmentTextEdits, renumberAttachmentReferences } from "workbench-shared/workbench/thread/attachment-references";
import type {
  WorkbenchQuestionnaireDraft,
  WorkbenchSubmitUserInputRequestOptions,
  WorkbenchThreadComposerAttachmentDraft,
  WorkbenchUserInputQuestion,
  WorkbenchUserInputRequest,
  WorkbenchUserInputResponse,
} from "workbench-shared/types";
import { readTransferFiles } from "../../../workbench/dom/clipboard";
import {
  attachmentInput, createComposerAttachments, needsSaveBeforeSend, type ProjectFileLocate,
} from "../../../workbench/thread/composer-attachments";
import {
  buildInlineMentionHighlights,
  getActivatedWorkbenchSkillPathsForTextValues,
  type InlineMentionHighlightSources,
} from "../../../workbench/thread/inline-mention-highlights";
import { toInlineMentionOverlayHighlights } from "../../../workbench/thread/inline-mention-styles";
import {
  hasWorkbenchApprovalDecisionSelection,
  isWorkbenchApprovalDecisionQuestion,
  isWorkbenchApprovalRequest,
} from "workbench-shared/workbench/thread/thread-user-input-requests";
import PrimaryButton from "../../ui/PrimaryButton";
import { FeatherIcon, SendHorizontalIcon } from "../workbench-icons";
import { OptionCard } from "../../ui/OptionCards";
import PlaintextEditable, { threadPlaintextEditableClassName, type PlaintextEditableHandle } from "./PlaintextEditable";
import ComposerAttachments from "./ComposerAttachments";
import ThreadReactionPicker from "./ThreadReactionPicker";
import { isCoarseTouchEnvironment } from "../../../workbench/dom/layout/coarse-touch-environment";
import ContextMenuCapability from "../ContextMenuCapability";
import { formatQuestionDisplay, shouldUseCompactSingleQuestionDisplay } from "./thread-user-input-request-preview";
import { getQuestionnaireTitle } from "workbench-shared/workbench/thread/thread-questionnaire-transcript";
import ThreadApprovalContext, { ThreadApprovalCommand } from "./ThreadApprovalContext";
import ThreadRequester, { ThreadRequesterAgent, type ThreadPermissionAgents } from "./ThreadRequester";
import { renderThreadInlineMarkdown } from "./thread-markdown-render";
import type { DraftUpdate } from "./DraftSessionController";
import { useDraftSession } from "./use-draft-session";
import { useNonTextInputShiftKey } from "../use-non-text-input-shift-key";
import { ThreadAutoCompactCauses, type ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import AutoCompactSendBadge, { autoCompactSendLabel, autoCompactSendMenu } from "./AutoCompactSendBadge";
import { getQuestionnaireEnterAction } from "./thread-composer-controls";
import useCompactSendHold from "./use-compact-send-hold";
import { hasHoldConfirmModifier } from "../../ui/hold-confirm-mode";
import { questionnaireDraftResponse } from "./questionnaire-draft-response";
import { tooltip } from "../../ui/tooltip-attributes";
function joinClasses (...values: Array<string | false | null | undefined>) {
  return values.filter(Boolean).join(" ");
}

/** What an approval asks to do, as the end of "Allow <agent> to ...?"; null when its context does not say. */
function approvalAsk(approval: WorkbenchUserInputRequest["approval"]) {
  const plural = (count: number, noun: string) => `${count} ${noun}${count === 1 ? "" : "s"}`;
  if (approval?.command) return "run this command";
  if (approval?.files?.action === "write") return `write ${plural(approval.files.paths.length, "file")}`;
  if (approval?.files?.action === "claim") return `edit ${plural(approval.files.paths.length, "machine file")}`;
  return null;
}

const EMPTY_HISTORY_CUSTOM_TEXT_SPACER_CLASS = "w-full min-h-[2.45rem] rounded-lg px-3 py-2";

// The answer field keeps constant padding (its hover and click area, and the gap from the options above) and its
// container draws the fill as an ::after whose insets animate, so hovering never re-lays anything out. Focused or
// written, top padding and bottom margin make room for the bigger fill (margin above would collapse into the options'
// gap) and the line height opens up for multi-line text, each trimmed by the extra half-leading so a single line sits
// where the compact empty field had it. The container owns the text size so the fill's em trims match the field's.
// Field rules key on data-empty so they skip PlaintextEditable's highlight overlay, which shares this className and
// follows the padding and line height through its voice-field group.
const ANSWER_FIELD_CLASS = `
  cursor-text px-3 pt-[0.3rem] pb-2 mb-0 leading-[1.1] min-h-[calc(1.1em + 0.8rem)]
  transition-[padding,margin,line-height] duration-surface ease-surface motion-reduce:transition-none
`;
const ANSWER_FIELD_FULL_ON_USE_CLASS = `
  ${ANSWER_FIELD_CLASS}
  group-has-[[data-empty=false],[data-empty]:focus-visible]/voice-field:(
    pt-[calc(0.675rem - 0.2em)] leading-[1.5] duration-surface-exit
  )
  focus-visible:(mb-[calc(1.125rem - 0.2em)] duration-surface-exit)
  data-[empty=false]:(mb-[calc(1.125rem - 0.2em)] duration-surface-exit)
`;
const ANSWER_FIELD_ALWAYS_FULL_CLASS = `
  ${ANSWER_FIELD_CLASS}
  group-has-[[data-empty]]/voice-field:(pt-[calc(0.675rem - 0.2em)] leading-[1.5])
  data-[empty]:mb-[calc(1.125rem - 0.2em)]
`;
const ANSWER_FIELD_FILL_CLASS = `
  isolate text-[0.84em] coarse-touch:text-[max(1rem,1em)]
  after:(
    content-[''] pointer-events-none absolute inset-x-0 top-[0.3rem] bottom-2 -z-10 rounded-lg bg-fg/0
    transition-[background-color,top,bottom] duration-surface ease-surface motion-reduce:transition-none
  )
`;
const ANSWER_FIELD_FULL_ON_USE_FILL_CLASS = `
  ${ANSWER_FIELD_FILL_CLASS}
  has-[[data-empty=true]:hover:not(:focus-visible)]:after:(bg-fg/4 top-[-0.05rem] bottom-0 duration-surface-exit)
  has-[[data-empty=false],[data-empty]:focus-visible]:after:(
    bg-fg/4 top-[-0.05rem] bottom-[calc(0.2em - 0.375rem)] duration-surface-exit
  )
`;
const ANSWER_FIELD_ALWAYS_FULL_FILL_CLASS = `
  ${ANSWER_FIELD_FILL_CLASS}
  after:(bg-fg/4 top-[-0.05rem] bottom-[calc(0.2em - 0.375rem)])
`;
const APPROVAL_OPTION_REQUIRED_MESSAGE = "Choose one of the approval options before submitting.";

function deriveAnsweredValues (
  question: WorkbenchUserInputQuestion,
  response: WorkbenchUserInputResponse | null,
) {
  const answers = response?.answers[question.id]?.answers ?? [];
  const optionLabels = new Set(question.options.map((option) => option.label));
  const matchedOptions = answers.filter((answer) => optionLabels.has(answer));
  const unmatchedAnswers = answers.filter((answer) => !optionLabels.has(answer));

  return {
    customValue: unmatchedAnswers.join("\n\n"),
    selectedValues: matchedOptions,
  };
}

const emptyQuestionnaireDraft = (): WorkbenchQuestionnaireDraft => ({
  attachments: [], customValues: {}, selectedValues: {}, updatedAt: 0,
});

function isSingleChoiceQuestion (
  request: WorkbenchUserInputRequest,
  question: WorkbenchUserInputQuestion,
) {
  if (request.approval) {
    return true;
  }

  return isWorkbenchApprovalDecisionQuestion(question);
}

/** How a hosting composer hands this page dropped files, and recognises ones its project already holds. */
export interface ThreadUserInputRequestFiles {
  locate?: ProjectFileLocate;
  onSink: (sink: ((files: readonly File[]) => void) | null) => void;
}

type InteractiveThreadUserInputRequestProps = {
  draft: WorkbenchQuestionnaireDraft | null;
  files?: ThreadUserInputRequestFiles;
  highlightSources?: InlineMentionHighlightSources;
  mode: "live";
  onDraftChange: (update: DraftUpdate<WorkbenchQuestionnaireDraft>) => Promise<WorkbenchQuestionnaireDraft> | WorkbenchQuestionnaireDraft;
  onDraftClear: () => Promise<void> | void;
  onSubmit: (
    response: WorkbenchUserInputResponse,
    options: Pick<WorkbenchSubmitUserInputRequestOptions, "activatedSkillPaths" | "skipAutoCompact" | "expectAutoCompact" | "supplementalInput">,
  ) => Promise<void>;
  presentation?: "compact" | "full";
  request: WorkbenchUserInputRequest;
  spellCheck: boolean;
  /** Host action row that receives the full layout's submit control instead of an inline row. */
  submitTarget?: HTMLElement | null;
  /** The thread compacts before an answer that starts a turn; shift-submitting skips it. */
  autoCompactCause: ThreadAutoCompactCause | null;
  /** Enter is being held to confirm a compact-first answer; a host taking this shows the progress, otherwise submit does. */
  onCompactSendHoldChange?: (holding: boolean) => void;
};

type HistoryThreadUserInputRequestProps = {
  highlightSources?: InlineMentionHighlightSources;
  mode: "history";
  presentation?: "compact" | "full";
  request: WorkbenchUserInputRequest;
  response: WorkbenchUserInputResponse | null;
  statusLabel?: string;
};

type PreviewThreadUserInputRequestProps = {
  draft: WorkbenchQuestionnaireDraft | null;
  highlightSources?: InlineMentionHighlightSources;
  mode: "preview";
  presentation?: "compact" | "full";
  request: WorkbenchUserInputRequest;
};

type ThreadUserInputRequestProps = (
  | HistoryThreadUserInputRequestProps
  | InteractiveThreadUserInputRequestProps
  | PreviewThreadUserInputRequestProps
) & {
  /** Names the subagent a forwarded approval is for. */
  agents?: ThreadPermissionAgents | null;
  /** The agent cancelled this question; it stays answerable for what the user wrote, and reads as withdrawn. */
  cancelled?: boolean;
  contentClassName?: string;
  /** Host controls at the title's right, such as paging between waiting questionnaires; history shows its status there instead. */
  headerActions?: ReactNode;
  /** Host actions either side of a live form's submit control, such as turning a background question into a todo or dismissing it. */
  submitActions?: { before?: ReactNode; after?: ReactNode };};

type LoadingThreadUserInputRequestProps = {
  contentClassName?: string;
  mode: "loading";
  presentation?: "compact" | "full";
};

function ThreadUserInputRequestFrame({
  children,
  compact,
  loading = false,
}: {
  children: ReactNode;
  compact: boolean;
  loading?: boolean;
}) {
  return (
    <div
      aria-busy={loading || undefined}
      aria-label={loading ? "Loading questionnaire" : undefined}
      role={loading ? "status" : undefined}
      className={joinClasses("thread-user-input-request px-1 pt-1 pb-[0.3rem]", compact ? "space-y-2" : "space-y-4")}
      data-thread-user-input-presentation={compact ? "compact" : "full"}
    >
      {children}
    </div>
  );
}

export default function ThreadUserInputRequest (props: ThreadUserInputRequestProps | LoadingThreadUserInputRequestProps) {
  if (props.mode === "loading") {
    const compact = props.presentation === "compact";
    return (
      <ThreadUserInputRequestFrame compact={compact} loading>
        <div className={joinClasses("thread-user-input-request-content", compact ? "space-y-2.5" : "space-y-4", props.contentClassName)} aria-hidden="true">
          <div className="space-y-1 text-[1.02em] leading-[1.35]">
            <div className="h-[1.35em] w-4/5 rounded workbench-skeleton" />
            <div className="h-[1.35em] w-1/2 rounded workbench-skeleton" />
          </div>
          <div className="flex items-center gap-2">
            <div className="min-h-[2.45rem] min-w-0 flex-1 rounded-lg workbench-skeleton" />
            <div className="size-8 shrink-0 rounded-full workbench-skeleton" />
          </div>
        </div>
      </ThreadUserInputRequestFrame>
    );
  }
  return <ThreadUserInputRequestContent key={`${props.mode}:${props.request.id}`} {...props} />;
}

function ThreadUserInputRequestContent (props: ThreadUserInputRequestProps) {
  const { mode, request } = props;
  const isHistoryMode = mode === "history";
  const isPreviewMode = mode === "preview";
  const isInteractiveMode = mode === "live";
  const isReadOnlyMode = isHistoryMode || isPreviewMode;
  const compact = props.presentation === "compact";
  const useCompactSingleQuestionDisplay = shouldUseCompactSingleQuestionDisplay(request);
  const isApproval = Boolean(request.approval) || request.questions.some(isWorkbenchApprovalDecisionQuestion);
  const requestTitle = isApproval ? request.title : getQuestionnaireTitle(request);
  const requester = request.approval?.requester ?? null;
  const namedAsk = isApproval ? approvalAsk(request.approval) : null;
  // One span keeps the sentence one flex item of the heading, so its words wrap as text.
  const shownTitle: ReactNode = namedAsk
    ? <span>Allow <ThreadRequesterAgent agents={props.agents ?? null} requester={requester ?? undefined} /> to {namedAsk}?</span>
    : <>{requestTitle}{requester && requester !== props.agents?.threadId ? <span className="font-normal text-fg/muted">
      for <ThreadRequester agents={props.agents ?? null} threadId={requester} />
    </span> : null}</>;
  const requestSummary = !isApproval && useCompactSingleQuestionDisplay ? "" : request.summary.trim();
  const historyProps = mode === "history" ? props : null;
  const previewProps = mode === "preview" ? props : null;
  const interactiveProps = isInteractiveMode ? props : null;
  const highlightSources = props.highlightSources;
  const interactiveDraft = interactiveProps?.draft ?? null;
  const quickResponseQuestion = isInteractiveMode
    && !request.approval
    && request.questions.length === 1
    && request.questions[0]?.options.length === 1
    ? request.questions[0]
    : null;
  const initialDraft = useMemo(() => emptyQuestionnaireDraft(), []);
  const editing = useDraftSession(interactiveDraft ?? initialDraft, {
    empty: emptyQuestionnaireDraft,
    save: (update) => interactiveProps
      ? interactiveProps.onDraftChange(update)
      : update(initialDraft),
  });
  const { selectedValues, customValues, attachments } = editing.draft;
  const answerEditors = useRef(new Map<string, PlaintextEditableHandle>());
  const activeAnswer = useRef<string | null>(null);
  const removeAttachment = (id: string) => {
    if ([...answerEditors.current.values()].some(editor => !editor.canEdit())) return;
    const current = editing.session.getSnapshot().draft;
    const next = current.attachments.filter(attachment => attachment.id !== id);
    for (const [key, text] of Object.entries(current.customValues)) {
      const editor = answerEditors.current.get(key);
      if (editor && !editor.applyEdits(text, renumberAttachmentReferences(text, current.attachments, next))) return;
    }
    editing.session.edit(draft => {
      const attachments = draft.attachments.filter(attachment => attachment.id !== id);
      return { ...draft, attachments, customValues: Object.fromEntries(Object.entries(draft.customValues).map(([key, text]) => [
        key, applyAttachmentTextEdits(text, renumberAttachmentReferences(text, draft.attachments, attachments)),
      ])) };
    });
  };
  const answerEditorProps = (id: string) => ({
    acceptsDraggedText: true,
    attachmentCount: attachments.length,
    onEditError: (error: Error) => editing.session.reportError(error, "Unable to edit attachment references."),
    ref: (editor: PlaintextEditableHandle | null) => {
      if (editor) answerEditors.current.set(id, editor);
      else answerEditors.current.delete(id);
    },
    onSelectionChange: (range: { start: number; end: number } | null) => { if (range) activeAnswer.current = id; },
  });
  const [isQuickResponseCustomInputRequested, setIsQuickResponseCustomInputRequested] = useState(false);
  const [localError, setError] = useState("");
  const error = localError || editing.error;
  const { isSubmitting, isAttaching } = editing;
  const setQuestionSelection = (questionId: string, values: readonly string[]) => {
    editing.session.edit((draft) => {
      const next = { ...draft.selectedValues };
      if (values.length) next[questionId] = [...values];
      else delete next[questionId];
      return { ...draft, selectedValues: next };
    });
    if (error) {
      setError("");
    }
  };
  const lastQuestion = request.questions.at(-1) ?? null;
  const sendRowReactionQuestion = lastQuestion?.reaction && isInteractiveMode && !compact && !props.submitTarget ? lastQuestion : null;
  const soleReaction = request.questions.length === 1 && Boolean(lastQuestion?.reaction);
  const renderReactionPicker = (question: WorkbenchUserInputQuestion, picked: readonly string[]) => (
    <ThreadReactionPicker
      disabled={isReadOnlyMode || isSubmitting}
      onChange={values => setQuestionSelection(question.id, values)}
      onSend={isInteractiveMode ? reaction => {
        const note = customValues[question.id]?.trim();
        const drafted = questionnaireDraftResponse(request, { selectedValues, customValues }).answers;
        void submitResponse({ answers: { ...drafted, [question.id]: { answers: [reaction, ...note ? [note] : []] } } }, attachments, customValues);
      } : undefined}
      options={question.options.map(({ label }) => label)}
      picked={picked}
    />
  );
  const isShiftPressed = useNonTextInputShiftKey({ allowWhileTextInputFocused: true });
  const autoCompactCause = interactiveProps?.autoCompactCause ?? null;
  // Shift skips compaction, except a staged provider switch, which only compaction can make.
  const autoCompactSkippable = !autoCompactCause || ThreadAutoCompactCauses.skippable(autoCompactCause);
  const submitCompactCause = isShiftPressed && autoCompactSkippable ? null : autoCompactCause;
  const willAutoCompactOnSubmit = Boolean(submitCompactCause);
  const compactSubmitHold = useCompactSendHold(
    willAutoCompactOnSubmit && !isSubmitting && !isAttaching, interactiveProps?.onCompactSendHoldChange);
  const hasCustomResponseContent = Object.values(customValues).some((value) => value.trim())
    || attachments.length > 0;
  const useQuickResponseLayout = Boolean(
    quickResponseQuestion
    && !isQuickResponseCustomInputRequested
    && !hasCustomResponseContent,
  );

  const submitResponse = async (
    response: WorkbenchUserInputResponse,
    responseAttachments: WorkbenchThreadComposerAttachmentDraft[],
    responseCustomValues: Record<string, string>,
    skipAutoCompact = isShiftPressed,
  ) => {
    if (!interactiveProps || isSubmitting || isAttaching) {
      return;
    }

    if (isWorkbenchApprovalRequest(request) && !hasWorkbenchApprovalDecisionSelection(request, response)) {
      setError(APPROVAL_OPTION_REQUIRED_MESSAGE);
      return;
    }

    const activatedSkillPaths = highlightSources
      ? getActivatedWorkbenchSkillPathsForTextValues(Object.values(responseCustomValues), highlightSources)
      : [];
    setError("");
    await editing.session.submitAccepted(async draft => {
      // A file reaches the thread from its saved app content, so one not saved yet saves before the answer sends.
      const saved = responseAttachments.some(needsSaveBeforeSend) ? await interactiveProps.onDraftChange(() => draft) : null;
      const supplementalInput = responseAttachments
        .map(attachment => saved?.attachments.find(({ id }) => id === attachment.id) ?? attachment)
        .map(attachmentInput);
      await interactiveProps.onSubmit(response, {
        ...(supplementalInput.length ? { supplementalInput } : {}),
        // Always claimed, even when empty, so the daemon can check them against its own skill catalog.
        activatedSkillPaths,
        ...(skipAutoCompact ? { skipAutoCompact: true } : { expectAutoCompact: Boolean(interactiveProps.autoCompactCause) }),
      });
    }, interactiveProps.onDraftClear);
  };

  const handleSubmit = async (skipAutoCompact = isShiftPressed) => {
    await submitResponse(questionnaireDraftResponse(request, { selectedValues, customValues }), attachments, customValues, skipAutoCompact);
  };

  const handleQuickResponse = async (
    question: WorkbenchUserInputQuestion,
    optionLabel: string,
  ) => {
    await submitResponse({
      answers: {
        [question.id]: {
          answers: [optionLabel],
        },
      },
    }, [], {});
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!interactiveProps) {
      return;
    }

    const files = readTransferFiles(event.clipboardData.items);
    if (!files.length) {
      return;
    }

    event.preventDefault();
    attachFiles(files);
  };

  const attachFiles = (files: readonly File[]) => {
    setError("");
    void editing.session.addAttachments(async () => {
      const { attachments: created, refused } = await createComposerAttachments(files, { locate: interactiveProps?.files?.locate });
      if (refused.length) setError(refused.join(" "));
      return created;
    });
  };
  const latestAttachFiles = useRef(attachFiles);
  latestAttachFiles.current = attachFiles;
  const onFileSink = interactiveProps?.files?.onSink;
  useEffect(() => {
    if (!onFileSink) return;
    onFileSink(files => latestAttachFiles.current(files));
    return () => onFileSink(null);
  }, [onFileSink]);

  const handleAnswerKeyDown = (event: KeyboardEvent<HTMLDivElement>, lastAnswer: boolean) => {
    if (event.key === "Escape") compactSubmitHold.cancel();
    if (!interactiveProps || isSubmitting || isAttaching) return;
    const modifier = hasHoldConfirmModifier(event);
    const action = getQuestionnaireEnterAction({
      key: event.key,
      modified: event.shiftKey || event.altKey || (event.ctrlKey || event.metaKey) && !modifier,
      modifier,
      lastAnswer,
      isComposing: event.nativeEvent.isComposing,
      isMobile: isCoarseTouchEnvironment(),
      holdsToCompact: willAutoCompactOnSubmit,
      modifierConfirms: compactSubmitHold.modifierConfirms,
    });
    if (!action) return;
    event.preventDefault();
    if (action === "compactHold") {
      if (!event.repeat) compactSubmitHold.begin(event.timeStamp);
      return;
    }
    if (action === "nudge") {
      if (!event.repeat) compactSubmitHold.nudge();
      return;
    }
    void handleSubmit();
  };
  const handleAnswerKeyUp = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Enter" && compactSubmitHold.release(event.timeStamp)) void handleSubmit(false);
  };
  const submitLabel = isSubmitting ? "Submitting..." : isAttaching ? "Attaching..."
    : autoCompactSendLabel("Submit", submitCompactCause);
  const renderSubmitButton = () => props.submitActions
    ? (
      <span className="flex items-center gap-2 justify-self-end">
        {props.submitActions.before}{renderSubmitControl()}{props.submitActions.after}
      </span>
    )
    : renderSubmitControl();
  // A compact-first answer asks on touch which way to go, since a tap should never compact unasked; Shift skips it on a keyboard.
  const submitMenu = submitCompactCause && autoCompactSkippable && !isSubmitting && !isAttaching ? autoCompactSendMenu({
    cause: submitCompactCause, Icon: SendHorizontalIcon, id: `questionnaire-submit:${request.id}`, label: "Submit",
    onSend: skipAutoCompact => { void handleSubmit(skipAutoCompact); },
  }) : null;
  const renderSubmitControl = () => <ContextMenuCapability menu={submitMenu} tapOpens>
    <PrimaryButton
      type="button"
      data-thread-questionnaire-submit="true"
      onClick={() => {
        void handleSubmit();
      }}
      disabled={isSubmitting || isAttaching}
      className="justify-self-end"
      shape="circle"
      aria-label={submitLabel}
      {...tooltip(submitLabel)}
      pendingHalo={isSubmitting || isAttaching}
      externalHold={interactiveProps?.onCompactSendHoldChange
        ? undefined : { holding: compactSubmitHold.holding, durationMs: compactSubmitHold.durationMs }}
      {...compactSubmitHold.sendButton}
    >
      <SendHorizontalIcon size={20} />
      {submitCompactCause && !isSubmitting && !isAttaching ? <AutoCompactSendBadge cause={submitCompactCause} /> : null}
    </PrimaryButton>
  </ContextMenuCapability>;
  const cancelledTextClassName = props.cancelled ? "!text-fg/muted line-through" : "";
  const answerKeyProps = (lastAnswer: boolean) => ({
    onBlur: compactSubmitHold.cancel,
    onKeyDown: (event: KeyboardEvent<HTMLDivElement>) => handleAnswerKeyDown(event, lastAnswer),
    onKeyUp: handleAnswerKeyUp,
  });

  return (
    <ThreadUserInputRequestFrame compact={compact}>
      <div
        className={joinClasses(
          "thread-user-input-request-content",
          soleReaction && compact ? "space-y-0" : compact ? "space-y-2.5" : "space-y-4",
          props.contentClassName,
        )}
      >
        <div className={`flex items-start justify-between gap-3 ${props.headerActions ? "" : "flex-wrap"}`}>
          <div className="min-w-0 space-y-2">
            <div className="space-y-1">
              <h3 className={`m-0 flex flex-wrap items-center gap-x-2 pl-[var(--composer-lead-inset,0px)] text-[1.02em] font-semibold leading-[1.35] text-text ${cancelledTextClassName}`}>
                {shownTitle}
              </h3>
              {requestSummary ? (
                <p className="m-0 max-w-3xl text-[0.88em] leading-[1.7] text-fg/muted">
                  {requestSummary}
                </p>
              ) : null}
            </div>
          </div>
          {isHistoryMode ? (
            historyProps?.statusLabel ? (
              <p className="m-0 text-[0.76em] font-medium leading-[1.6] text-fg/muted">{historyProps.statusLabel}</p>
            ) : null
          ) : props.headerActions ?? null}
        </div>

        <ThreadApprovalCommand request={request} />

        <div className="space-y-3">
          {request.questions.map((question, index) => {
            const isLastQuestion = index === request.questions.length - 1;
            // Live reactions share the send row; read-only answers show them where options go.
            const reactionsInSendRow = Boolean(question.reaction) && isInteractiveMode && isLastQuestion
              && (compact || !props.submitTarget);
            const { headerText, questionText } = formatQuestionDisplay(question, index);
            const answerValues = isHistoryMode
              ? deriveAnsweredValues(question, historyProps?.response ?? null)
              : isPreviewMode ? {
                customValue: previewProps?.draft?.customValues[question.id] ?? "",
                selectedValues: previewProps?.draft?.selectedValues[question.id] ?? [],
              } : {
                customValue: customValues[question.id] ?? "",
                selectedValues: selectedValues[question.id] ?? [],
              };
            const selectedQuestionValues = answerValues.selectedValues;
            const customValue = answerValues.customValue;
            const isSingleChoice = isSingleChoiceQuestion(request, question);
            const toggleOption = (label: string) => setQuestionSelection(question.id, selectedQuestionValues.includes(label)
              ? selectedQuestionValues.filter((value) => value !== label)
              : isSingleChoice ? [label] : [...selectedQuestionValues, label]);
            const customValueHighlights = highlightSources
              ? toInlineMentionOverlayHighlights(buildInlineMentionHighlights(customValue, highlightSources))
              : [];
            const quickResponseOption = quickResponseQuestion?.id === question.id
              ? quickResponseQuestion.options[0] ?? null
              : null;
            const isSoleFreeformQuestion = isInteractiveMode
              && request.questions.length === 1
              && question.options.length === 0;
            const showQuestionHeader = request.questions.length !== 1;
            const showQuestionText = request.approval?.command?.justification === undefined && Boolean(questionText)
              && (showQuestionHeader || questionText !== requestTitle.trim());

            return (
              <section
                key={question.id}
                className={isLastQuestion ? "mb-0" : "mb-2"}
              >
                {showQuestionHeader || showQuestionText ? (
                  <div className="space-y-1">
                    {showQuestionHeader ? (
                      <p className="m-0 text-[0.72em] font-semibold tracking-[0.08em] text-fg/muted uppercase">
                        {headerText}
                      </p>
                    ) : null}
                    {showQuestionText ? (
                      <p className={`m-0 whitespace-pre-wrap break-words text-[0.92em] leading-[1.65] text-text ${cancelledTextClassName}`}>
                        {questionText}
                      </p>
                    ) : null}
                  </div>
                ) : null}
                {isWorkbenchApprovalDecisionQuestion(question) ? <ThreadApprovalContext request={request} /> : null}
                <div className={question.reaction && compact ? "" : compact ? "mt-2 space-y-0.5"
                  : !question.reaction && question.options.length === 0 ? "mt-[0.2rem] space-y-2" : "mt-3 space-y-2"}>
                  {useQuickResponseLayout && quickResponseOption ? (
                    <div className="flex items-stretch gap-2">
                      <OptionCard
                        className="min-w-0 flex-1"
                        description={quickResponseOption.description}
                        disabled={isSubmitting || isAttaching}
                        isChecked={selectedQuestionValues.includes(quickResponseOption.label)}
                        isSingleChoice={false}
                        label={quickResponseOption.label}
                        presentation={compact ? "compact-card" : "card"}
                        showMarker={false}
                        onClick={() => {
                          void handleQuickResponse(question, quickResponseOption.label);
                        }}
                      />
                      <OptionCard
                        ariaLabel="Write a custom response"
                        className={joinClasses(
                          "shrink-0 self-stretch !items-center justify-center",
                          compact ? "!w-10 !px-2" : "!w-16 !px-3",
                        )}
                        disabled={isSubmitting || isAttaching}
                        isChecked={false}
                        isSingleChoice={false}
                        label={(
                          <FeatherIcon size={compact ? 20 : 32} />
                        )}
                        presentation={compact ? "compact-card" : "card"}
                        showMarker={false}
                        onClick={() => {
                          setIsQuickResponseCustomInputRequested(true);
                          if (error) {
                            setError("");
                          }
                        }}
                      />
                    </div>
                  ) : (
                    <>
                      {question.reaction ? (
                        reactionsInSendRow ? null : renderReactionPicker(question, selectedQuestionValues)
                      ) : question.options.map((option, index) => {
                        const optionId = `${request.id}:${question.id}:option:${index}`;
                        const isChecked = selectedQuestionValues.includes(option.label);

                        if (isReadOnlyMode) {
                          return (
                            <OptionCard
                              key={optionId}
                              description={isApproval
                                ? renderThreadInlineMarkdown(option.description, {}, `${optionId}:description`)
                                : option.description}
                              isChecked={isChecked}
                              isHistoryMode
                              isSingleChoice={isSingleChoice}
                              label={option.label}
                              wrapLabel={isApproval}
                              markerId={optionId}
                              presentation={isApproval || compact ? "compact-inline" : "card"}
                            />
                          );
                        }

                        return (
                          <OptionCard
                            key={optionId}
                            disabled={isSubmitting}
                            description={isApproval
                              ? renderThreadInlineMarkdown(option.description, {}, `${optionId}:description`)
                              : option.description}
                            isChecked={isChecked}
                            isSingleChoice={isSingleChoice}
                            label={option.label}
                            wrapLabel={isApproval}
                            markerId={optionId}
                            presentation={isApproval || compact ? "compact-inline" : "card"}
                            onClick={() => toggleOption(option.label)}
                          />
                        );
                      })}
                      {isReadOnlyMode ? (
                        customValue ? (
                          <PlaintextEditable
                            {...answerEditorProps(question.id)}
                            id={`${request.id}:${question.id}:custom`}
                            ariaLabel={`${headerText} answer`}
                            className={`${threadPlaintextEditableClassName} min-h-[2.45rem] w-full rounded-lg bg-fg/4 px-3 py-3 text-[0.84em] leading-[1.5] text-text outline-none`}
                            readOnly
                            spellCheck={false}
                            highlights={customValueHighlights}
                            value={customValue}
                          />
                        ) : (
                          !isLastQuestion ? (
                            <div
                              aria-hidden="true"
                              className={EMPTY_HISTORY_CUSTOM_TEXT_SPACER_CLASS}
                            />
                          ) : null
                        )
                      ) : compact && isLastQuestion ? (
                        <div
                          className={reactionsInSendRow
                            // The field takes the first row; the reactions share the second with send.
                            ? "grid grid-cols-[minmax(0, 1fr) auto] items-center gap-x-2 [&>:first-child]:col-span-2"
                            : "grid grid-cols-[minmax(0, 1fr) auto] items-end gap-2 [&:has([data-empty=false])]:grid-cols-1"}
                          data-thread-questionnaire-custom-layout="compact-flow"
                        >
                          <PlaintextEditable
                            {...answerEditorProps(question.id)}
                            id={`${request.id}:${question.id}:custom`}
                            ariaLabel={`${headerText} answer`}
                            autoFocus={isSoleFreeformQuestion || isQuickResponseCustomInputRequested}
                            // Like the composer field: hidden until hovered or focused, filled once it holds text.
                            className={question.reaction ? joinClasses(
                              `
                                ${threadPlaintextEditableClassName} min-h-2.5 w-full rounded-lg px-2.5 text-[0.82em] leading-[1.45] text-text outline-none
                                transition-[background-color,padding,margin] ease-surface motion-reduce:transition-none
                              `,
                              // Each state's duration times entering it: expanding answers the pointer quickly, collapsing settles slower.
                              customValue
                                ? "bg-fg/4 py-1.5 my-2 duration-surface-exit"
                                : `
                                  -my-1 py-0 duration-surface
                                  hover:not-focus:(bg-fg/4 -my-2.5 py-1.5 duration-surface-exit)
                                  hover:after:(absolute inset-x-0 -top-2 -bottom-2 -z-10 cursor-text)
                                  focus:(bg-fg/4 py-1.5 my-2 duration-surface-exit)
                                `,
                            ) : joinClasses(
                              `${threadPlaintextEditableClassName} min-h-8 w-full rounded-lg px-2.5 py-1.5 text-[0.82em] leading-[1.45] text-text outline-none transition`,
                              customValue || isSoleFreeformQuestion ? "bg-fg/4" : "hover:bg-fg/4 focus-visible:bg-fg/4",
                            )}
                            placeholder={isSoleFreeformQuestion ? "Write a response" : undefined}
                            spellCheck={!question.isSecret && (interactiveProps?.spellCheck ?? false)}
                            highlights={customValueHighlights}
                            mentionSources={highlightSources}
                            mentionSuggestionsPlacement="below"
                            disabled={isSubmitting}
                            value={customValue}
                            onChange={(nextValue) => {
                              editing.session.edit((draft) => ({
                                ...draft,
                                customValues: { ...draft.customValues, [question.id]: nextValue },
                              }));
                              if (error) {
                                setError("");
                              }
                            }}
                            {...answerKeyProps(true)}
                            onPaste={handlePaste}
                          />
                          {reactionsInSendRow ? renderReactionPicker(question, selectedQuestionValues) : null}
                          {renderSubmitButton()}
                        </div>
                      ) : (
                        <PlaintextEditable
                          {...answerEditorProps(question.id)}
                          id={`${request.id}:${question.id}:custom`}
                          ariaLabel={`${headerText} answer`}
                          autoFocus={isSoleFreeformQuestion || isQuickResponseCustomInputRequested}
                          className={joinClasses(
                            `${threadPlaintextEditableClassName} w-full text-text outline-none`,
                            isSoleFreeformQuestion ? ANSWER_FIELD_ALWAYS_FULL_CLASS : ANSWER_FIELD_FULL_ON_USE_CLASS,
                          )}
                          containerClassName={isSoleFreeformQuestion ? ANSWER_FIELD_ALWAYS_FULL_FILL_CLASS : ANSWER_FIELD_FULL_ON_USE_FILL_CLASS}
                          placeholder={isSoleFreeformQuestion ? "Write a response" : undefined}
                          spellCheck={!question.isSecret && (interactiveProps?.spellCheck ?? false)}
                          highlights={customValueHighlights}
                          mentionSources={highlightSources}
                          mentionSuggestionsPlacement="below"
                          disabled={isSubmitting}
                          value={customValue}
                          onChange={(nextValue) => {
                            editing.session.edit((draft) => ({
                              ...draft,
                              customValues: { ...draft.customValues, [question.id]: nextValue },
                            }));
                            if (error) {
                              setError("");
                            }
                          }}
                          {...answerKeyProps(isLastQuestion)}
                          onPaste={handlePaste}
                        />
                      )}
                    </>
                  )}
                </div>
              </section>
            );
          })}
        </div>
        {!isHistoryMode && ((isPreviewMode ? previewProps?.draft?.attachments.length : attachments.length) || isAttaching) ? (
          <div className="space-y-2">
            {(isPreviewMode ? previewProps?.draft?.attachments ?? [] : attachments).length ? (
              <ComposerAttachments attachments={isPreviewMode ? previewProps?.draft?.attachments ?? [] : attachments}
                compact={compact} disabled={isSubmitting || isAttaching}
                onRemove={isPreviewMode ? undefined : removeAttachment}
                onReference={isPreviewMode ? undefined : number => {
                  const editor = answerEditors.current.get(activeAnswer.current ?? "") ?? answerEditors.current.values().next().value;
                  editor?.insertText(`#[attach:${number}]`);
                }} />
            ) : null}
            {isAttaching && !isPreviewMode ? (
              <p className="m-0 text-[0.78em] leading-[1.6] text-fg/muted">Attaching pasted image...</p>
            ) : null}
          </div>
        ) : null}
      </div>

      {interactiveProps && !compact && !useQuickResponseLayout ? (
        interactiveProps.submitTarget
          ? createPortal(renderSubmitButton(), interactiveProps.submitTarget)
          : (
            <div className="flex items-center justify-end gap-2">
              {sendRowReactionQuestion ? (
                <div className="min-w-0 flex-1">
                  {renderReactionPicker(sendRowReactionQuestion, selectedValues[sendRowReactionQuestion.id] ?? [])}
                </div>
              ) : null}
              {renderSubmitButton()}
            </div>
          )
      ) : null}

      {interactiveProps && error ? (
        <p className="m-0 text-[0.84em] leading-[1.6] text-danger">{error}</p>
      ) : null}
    </ThreadUserInputRequestFrame>
  );
}
