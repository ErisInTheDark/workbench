/*
 * Exports:
 * - ObservedThreadSourcePorts: daemon channels, transports and app-owned context the observed feed needs.
 * - default createObservedThreadSource: feed one thread store from the family thread observation (entry + runtime) and the transcript subscription, with a store-local optimistic overlay and id-based actions.
 */
import type {
  WorkbenchHarness, WorkbenchPendingUserInputRequest, WorkbenchSteerHistoryEntry, WorkbenchSubagentSummary,
} from "workbench-shared/types";
import type WorkbenchDaemonClient from "workbench-shared/workbench/daemon/WorkbenchDaemonClient";
import { createWorkbenchTextInput, type WorkbenchMessageContext, type WorkbenchUserInput as UserInput } from "workbench-shared/workbench/provider/provider-input";
import type { WorkbenchAccountLimits } from "workbench-shared/workbench/provider/provider-account";
import type { GitCheckpointProposal } from "workbench-shared/workbench/git/checkpoint-contracts";
import {
  isWorkbenchThreadStatusProviderOwned, type ThreadRuntime, type WorkbenchThreadRouteTarget, type WorkbenchThreadSidebarEntry,
} from "workbench-shared/workbench/thread/thread-state";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import { withWorkbenchTurnAdmission } from "workbench-shared/workbench/thread/thread-admission";
import { isWorkbenchMcpQuestionnaireRequestKey } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import { heldSteerOwner, isQuestionnaireAnswerHold } from "workbench-shared/workbench/thread/thread-held-steer-owners";
import {
  getWorkbenchApprovalSupplementalSteerText, hasWorkbenchApprovalDecisionSelection, isWorkbenchApprovalRequest,
} from "workbench-shared/workbench/thread/thread-user-input-requests";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";
import type { ThreadMoment } from "workbench-shared/workbench/thread/thread-moments";
import type { TranscriptTextUpdate } from "workbench-shared/workbench/transcript/thread-transcript-stream";
import type ThreadObservationController from "./ThreadObservationController";
import { getThreadObservationKey } from "./ThreadObservationController";
import type ThreadTranscriptProjectionController from "../transcript/ThreadTranscriptProjectionController";
import type { ThreadTranscriptLocalThread, ThreadTranscriptProjectionState } from "../transcript/ThreadTranscriptProjectionController";
import ThreadTranscriptBodies from "../transcript/ThreadTranscriptBodies";
import { createOptimisticItem } from "./thread-optimistic-items";
import ThreadGitArcClaimObserver, { type ThreadGitArcClaimObserverPorts } from "./ThreadGitArcClaimObserver";
import ThreadGitArcProposalObserver from "./ThreadGitArcProposalObserver";
import { ThreadMessageNotSentError } from "./thread-message-submission";
import { isUndeliveredFilePart } from "./composer-attachments";
import {
  createThreadTurnsSlice, EMPTY_THREAD_STORE_STATE, type ThreadHead, type ThreadStoreSource, type ThreadStoreState,
} from "./ThreadStore";
import { HISTORY_TRANSCRIPT_ITEM_CREDIT } from "../../components/workbench/thread-view/thread-progressive-window-policy";

type ObservedTarget = Exclude<WorkbenchThreadRouteTarget, { kind: "new" | "draft" }>;
const NO_SHELL_OUTPUT: NonNullable<ThreadRuntime["shellOutput"]> = [];
type ThreadEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>;

export interface ObservedThreadSourcePorts {
  projectId: string;
  target: ObservedTarget;
  observations: ThreadObservationController;
  daemon: Pick<WorkbenchDaemonClient, "threads">;
  connect: () => Promise<void>;
  createTranscript: (
    onState: (state: ThreadTranscriptProjectionState) => void,
    onText: (update: TranscriptTextUpdate, canonicalText: string) => void,
    onMoments: (moments: readonly ThreadMoment[]) => void,
  ) => { controller: ThreadTranscriptProjectionController; stopAvailability: () => void };
  presentText: (update: TranscriptTextUpdate, canonicalText: string) => void;
  /** Absent `workflowIds` keeps the thread's recorded workflows. */
  messageContext: (options: { workflowIds?: readonly string[]; instructionInjections?: Record<string, string>; activatedSkillPaths?: readonly string[] }) => WorkbenchMessageContext;
  readRateLimits: (harness: WorkbenchHarness) => WorkbenchAccountLimits | null;
  /** Demand the provider's account limits while a view shows them (idempotent). */
  watchRateLimits: (harness: WorkbenchHarness) => void;
  subscribeRateLimits: (listener: () => void) => () => void;
  /** The owning project's root, the thread's cwd for Git arc reads while no transcript has loaded. */
  projectRootPath?: () => string | null;
  readGitArcProposal?: (input: {
    cwd: string; includeNewer: boolean; includeUnclaimed: boolean; proposalId: string; rootId?: string; threadId: string;
  }) => Promise<GitCheckpointProposal>;
  /** Compares the thread's active claim with its checkpoint, for the claimed files' dirty state; aborting cancels it upstream. */
  compareGitArcClaims?: ThreadGitArcClaimObserverPorts["compare"];
  /** Fires when observed Git arc reads may be stale, such as when the window regains focus. */
  subscribeGitArcProposalRefresh?: (listener: () => void) => () => void;
  /** App-owned snooze; `requestKey` interrupts that questionnaire's turn first, keeping the questionnaire. */
  snoozeThread: (threadId: string, requestKey?: string) => Promise<boolean>;
  reportError: (message: string) => void;
  /** Saved composer attachments are app URLs; the daemon needs an image's data and a file delivered to its own disk. */
  resolveInput: (part: UserInput) => Promise<UserInput>;
}

/** The newest-turn window size; loading older turns raises it by the same step. */
const TURN_WINDOW_STEP = 4;

interface PendingInput {
  clientId: string;
  turn: Turn;
  /** Set once the provider started a turn for it; the overlay stays until the transcript delivers the input. */
  startedTurnId: string | null;
  /** Set once the daemon held it; the overlay stands in for that admission hold until anything else carries the message. */
  admitted: boolean;
  /** The transcript showed its admission hold, so that hold leaving means routing finished. */
  sawHold: boolean;
}

function statusOf(entry: ThreadEntry) {
  return entry.lifecycle.kind === "working" ? "active"
    : entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"
      && (entry.entryKind === "subagent" || !entry.metadata.snoozed) ? "active:waitingOnUserInput"
      : "idle";
}

/** `answering`: request keys whose admitted answer shows in the thread, so they no longer ask. */
function headOf(entry: ThreadEntry, runtime: ThreadRuntime | undefined, cwd: string, answering?: ReadonlySet<string>): ThreadHead {
  const settings = entry.profile?.settings;
  return {
    id: entry.threadId, harness: entry.provider, isDraft: false, name: entry.title,
    agentNickname: entry.name ?? null, agentRole: null,
    cwd: entry.entryKind === "subagent" ? entry.cwd : cwd, status: statusOf(entry),
    model: settings?.model ?? null, reasoningEffort: settings?.reasoningEffort ?? null,
    serviceTier: settings?.serviceTier ?? null, agentPath: settings?.agentPath ?? null,
    contextWindowTokens: settings?.contextWindowTokens ?? null,
    tokenUsage: runtime?.tokenUsage ?? null,
    autoCompactCause: runtime?.autoCompactCause ?? null,
    ...(runtime?.turnLive != null ? { turnLive: runtime.turnLive } : {}),
    goal: runtime?.goal ?? null,
    skills: runtime?.skills ?? [],
    todos: runtime?.todos ?? [],
    // Unknown until the runtime arrives, so a kept draft is never mistaken for one whose questionnaire was cancelled.
    ...(runtime ? {
      backgroundQuestionnaires: (runtime.backgroundQuestionnaires ?? [])
        .filter(({ requestKey, answer }) => !answer && !answering?.has(requestKey)),
      deliveringAnswers: (runtime.backgroundQuestionnaires ?? []).filter(({ answer }) => answer),
    } : {}),
    addressedFeedback: runtime?.addressedFeedback ?? [],
    taskSlices: runtime?.taskSlices ?? [],
    networkHistory: runtime?.networkHistory ?? [],
    grants: runtime?.grants ?? [],
    eventSubscriptions: runtime?.eventSubscriptions ?? [],
    shellQueue: runtime?.shellQueue ?? [],
    yieldedShells: runtime?.backgroundShells ?? [],
  };
}

/** The thread's open question: a durable questionnaire on the entry, else a live approval prompt from the runtime. */
function pendingOf(entry: ThreadEntry | null, runtime: ThreadRuntime | undefined): WorkbenchPendingUserInputRequest | null {
  if (!entry) return null;
  const pending = entry.pendingQuestionnaire ?? runtime?.pendingApproval ?? null;
  return pending ? {
    harness: entry.provider, threadId: entry.threadId,
    itemId: pending.itemId, request: pending.request, requestKey: pending.requestKey, turnId: pending.turnId,
  } : null;
}

/** Working, or paused mid-turn on a live approval or question; a question held after its turn ended is not live. */
function hasLiveTurn(entry: ThreadEntry | null, runtime: ThreadRuntime | undefined) {
  if (!entry) return false;
  return entry.lifecycle.kind === "working"
    || (isWorkbenchThreadStatusProviderOwned(entry.lifecycle) && runtime?.turnLive === true);
}

/** Trims each input part and drops the empty ones; the daemon rejects blank parts. */
function normalizeInput(input: readonly UserInput[]): UserInput[] {
  return input.flatMap((entry): UserInput[] => {
    switch (entry.type) {
      case "text": {
        const text = entry.text.trim();
        return text ? [createWorkbenchTextInput(text)] : [];
      }
      case "image": {
        const url = entry.url.trim();
        return url ? [{ type: "image", url }] : [];
      }
      case "localImage": {
        const path = entry.path.trim();
        return path ? [{ type: "localImage", path }] : [];
      }
      case "skill":
      case "mention":
      case "file": {
        const name = entry.name.trim();
        const path = entry.path.trim();
        return name && path ? [{ type: entry.type, name, path }] : [];
      }
      // Audio never comes from a composer.
      case "audio":
      case "localAudio":
        return [];
    }
  });
}

function sanitize(message: string) {
  return message.replace(/\p{Cc}/gu, "?").slice(0, 500);
}

export default function createObservedThreadSource(
  ports: ObservedThreadSourcePorts,
  publish: (next: Partial<ThreadStoreState>) => void,
): ThreadStoreSource {
  const threadId = ports.target.threadId;
  const observationKey = getThreadObservationKey(ports.projectId, ports.target);
  let disposed = false;
  let leases = 0;
  let views = 0;
  let observation: ReturnType<ThreadObservationController["acquire"]> | null = null;
  let stopRateLimits: (() => void) | null = null;
  let transcript: ReturnType<ObservedThreadSourcePorts["createTranscript"]> | null = null;
  /** The projection controller reports availability while it is constructed, before `transcript` is assigned. */
  let creatingTranscript = false;
  let transcriptState: ThreadTranscriptProjectionState = { status: "idle" };
  // One stable owner for hook subscribers; each open transcript binds it and closing drops hydrated bodies.
  const transcriptBodies = new ThreadTranscriptBodies();
  let turnLimit = TURN_WINDOW_STEP;
  const pending = new Map<string, PendingInput>();
  const gitArc = new ThreadGitArcProposalObserver({
    ...(ports.readGitArcProposal ? { read: ports.readGitArcProposal } : {}),
    ...(ports.subscribeGitArcProposalRefresh ? { subscribeRefresh: ports.subscribeGitArcProposalRefresh } : {}),
    changed: () => sync(),
    isLive: () => !disposed && leases > 0,
  });
  const gitArcClaims = new ThreadGitArcClaimObserver({
    ...(ports.compareGitArcClaims ? { compare: ports.compareGitArcClaims } : {}),
    ...(ports.subscribeGitArcProposalRefresh ? { subscribeRefresh: ports.subscribeGitArcProposalRefresh } : {}),
    changed: () => sync(),
    isLive: () => !disposed && leases > 0,
  });

  const readEntry = () => {
    const state = ports.observations.getSnapshot(observationKey);
    const candidate = state.observation?.entries.find(entry => entry.entryKind !== "draft" && entry.threadId === threadId);
    return { state, entry: candidate && candidate.entryKind !== "draft" ? candidate : null };
  };

  const projection = () => "projection" in transcriptState ? transcriptState.projection : null;

  const localThread = (entry: ThreadEntry): ThreadTranscriptLocalThread => ({
    id: entry.threadId, harness: entry.provider,
    turns: [...pending.values()].map(input => input.turn), turnHistory: [],
  });

  const select = (entry: ThreadEntry) => {
    transcript?.controller.select({ thread: localThread(entry), turnLimit });
  };

  /**
   * Drops overlay inputs the transcript now carries: delivered, held by the owner that routed them, or settled out of their
   * admission hold. True when the overlay changed (and was re-selected).
   */
  const settleDelivered = (state: ThreadTranscriptProjectionState) => {
    const current = "projection" in state ? state.projection : null;
    if (!current || !pending.size) return false;
    const delivered = new Set(current.turns.flatMap(turn => turn.items.flatMap(item =>
      item.type === "userMessage" && item.clientId ? [item.clientId] : [])));
    const admissionHolds = new Map<string, WorkbenchSteerHistoryEntry>();
    for (const entry of current.steerEntries) {
      if (!entry.clientUserMessageId) continue;
      if (heldSteerOwner(entry) === "admission") admissionHolds.set(entry.clientUserMessageId, entry);
      else delivered.add(entry.clientUserMessageId);
    }
    let changed = false;
    for (const [clientId, entry] of pending) {
      const startedTurn = entry.startedTurnId ? current.turns.find(turn => turn.id === entry.startedTurnId) : null;
      const hold = admissionHolds.get(clientId);
      if (hold) entry.sawHold = true;
      const routed = entry.admitted && ((hold && hold.status !== "pending") || (!hold && entry.sawHold));
      if (delivered.has(clientId) || routed || (startedTurn && startedTurn.status !== "inProgress")) {
        pending.delete(clientId);
        changed = true;
      }
    }
    return changed;
  };

  const acceptTranscript = (state: ThreadTranscriptProjectionState) => {
    transcriptState = state;
    const { entry } = readEntry();
    if (entry && settleDelivered(state)) {
      select(entry);
      return;
    }
    sync();
  };

  const presentText = (update: TranscriptTextUpdate, canonicalText: string) => {
    const { entry } = readEntry();
    if (entry) ports.presentText(update, canonicalText);
  };

  function sync() {
    if (disposed || !leases) return;
    const { state, entry } = readEntry();
    const failure = state.status === "failed" || (!entry && (state.status === "absent" || state.status === "ready"))
      ? state.error || "This thread is no longer available." : null;
    if (entry && views) ports.watchRateLimits(entry.provider);
    if (entry && views && !transcript && !creatingTranscript) {
      // Creation and selection publish synchronously (re-entering sync); everything below reads the result.
      creatingTranscript = true;
      try { transcript = ports.createTranscript(acceptTranscript, presentText, moments => publish({ moments: { moments } })); }
      finally { creatingTranscript = false; }
      const controller = transcript.controller;
      transcriptBodies.bind(itemIds => controller.readBodies(itemIds));
      select(entry);
    }
    const runtime = state.observation?.runtime ?? {};
    const current = projection();
    // An admitted answer shows in the thread, so its questionnaire no longer asks.
    const answering = new Set(current?.steerEntries.flatMap(steer => isQuestionnaireAnswerHold(steer) && steer.status !== "dismissed"
      && steer.clientUserMessageId ? [steer.clientUserMessageId] : []));
    // Without a transcript the owning project's root stands in: Git arc endpoints resolve the project from cwd.
    const head = entry ? headOf(entry, runtime[threadId], current?.thread.cwd || ports.projectRootPath?.() || "", answering) : null;
    // Proposal reads are demand-driven, so summary leases (such as tooltips) read only the cards they show.
    gitArc.sync(entry, head?.cwd || null);
    gitArcClaims.sync(entry, views && head?.cwd ? head.cwd : null);
    const subagents: WorkbenchSubagentSummary[] = ports.observations.getSubagents(observationKey);
    const family = state.observation?.entries ?? [];
    const relatedHeads = Object.fromEntries(family.flatMap(candidate =>
      candidate.entryKind === "subagent" ? [[candidate.threadId, headOf(candidate, runtime[candidate.threadId], candidate.cwd)]] : []));
    const subagentClaimPaths = Object.fromEntries(family.flatMap(candidate =>
      candidate.entryKind === "subagent" && candidate.parentThreadId === threadId && candidate.gitArc?.claimedPaths.length
        ? [[candidate.threadId, candidate.gitArc.claimedPaths]] : []));
    // The observation computes intersections for its root only.
    const observedTarget = state.observation?.target;
    const observedRootId = observedTarget?.kind === "subagent" ? observedTarget.parentThreadId : observedTarget?.threadId;
    const claimIntersections = entry && entry.threadId === observedRootId ? state.observation?.claimIntersections ?? null : null;
    const asked = pendingOf(entry, runtime[threadId]);
    const pendingQuestionnaire = asked && answering.has(asked.requestKey) ? null : asked;
    publish({
      summary: {
        status: failure ? "failed" : entry ? "ready" : "loading", error: failure, head, entry,
        subagents, rateLimits: entry ? ports.readRateLimits(entry.provider) : null,
        gitArcProposals: gitArc.proposals, gitArcClaimChanges: gitArcClaims.claimChanges, relatedHeads,
        subagentClaimPaths, claimIntersections, olderSettledSubagents: state.observation?.olderSettledSubagents ?? 0, draftDocument: null,
      },
      turns: createThreadTurnsSlice(transcriptState, Boolean(current?.hasPreviousTurns), hasLiveTurn(entry, runtime[threadId])),
      questionnaire: { pending: pendingQuestionnaire },
      approvals: { entries: current?.approvalEntries ?? [] },
      shellOutput: { entries: runtime[threadId]?.shellOutput ?? NO_SHELL_OUTPUT },
    });
  }

  const releaseTranscript = () => {
    transcript?.stopAvailability();
    void transcript?.controller.dispose();
    transcript = null;
    transcriptBodies.bind(null);
    publish({ moments: EMPTY_THREAD_STORE_STATE.moments });
    transcriptState = { status: "idle" };
  };

  const requireEntry = () => {
    const { entry } = readEntry();
    if (!entry) throw new Error("This thread is not admitted yet.");
    return entry;
  };
  const readPending = () => {
    const { state, entry } = readEntry();
    return pendingOf(entry, state.observation?.runtime?.[threadId]);
  };
  /** A background questionnaire answered like a pending one; nothing in the transcript places it. */
  const readBackground = (requestKey: string) => {
    const background = readEntry().state.observation?.runtime?.[threadId]?.backgroundQuestionnaires
      ?.find(questionnaire => questionnaire.requestKey === requestKey);
    return background ? { requestKey, request: background.request, itemId: null, turnId: null } : null;
  };

  return {
    feed: "observed",
    transcriptBodies,
    actions: {
      submitDraft: async () => { throw new Error("An existing thread cannot launch a draft."); },
      async send(input, options = {}) {
        const entry = requireEntry();
        const raw = normalizeInput(input);
        if (!raw.length) throw new Error("Message input cannot be empty.");
        const clientId = crypto.randomUUID();
        const overlay = (parts: typeof raw, status: "uploading" | "pending") => {
          const item = createOptimisticItem({ handle: clientId, clientUserMessageId: clientId, input: parts, placement: "initial", status });
          return withWorkbenchTurnAdmission({
            id: `pending:${clientId}`, items: [item], status: "inProgress", error: null,
            startedAt: Math.floor(Date.now() / 1000), completedAt: null, durationMs: null, itemsView: "full",
          } satisfies Turn, "providerPending");
        };
        // Files deliver to the thread before the message can name them, so the message shows as uploading meanwhile.
        if (raw.some(isUndeliveredFilePart)) {
          pending.set(clientId, { clientId, turn: overlay(raw, "uploading"), startedTurnId: null, admitted: false, sawHold: false });
          select(entry);
        }
        let normalized: typeof raw;
        try {
          normalized = await Promise.all(raw.map(part => ports.resolveInput(part)));
          await ports.connect();
        } catch (error) {
          if (pending.delete(clientId) && !disposed) select(entry);
          throw error;
        }
        if (disposed) throw new ThreadMessageNotSentError();
        const turn = overlay(normalized, "pending");
        pending.set(clientId, { clientId, turn, startedTurnId: null, admitted: false, sawHold: false });
        select(entry);
        try {
          const result = await ports.daemon.threads.message({
            intent: options.startNewTurn ? "newTurn" : "continue",
            clientMessageId: clientId,
            input: normalized,
            threadId: entry.threadId,
            context: ports.messageContext({
              // Without a chosen workflow the daemon keeps the thread's recorded one, or its kind's default.
              ...(options.workflowIds ? { workflowIds: options.workflowIds } : {}),
              ...(options.instructionInjections ? { instructionInjections: options.instructionInjections } : {}),
              ...(options.activatedSkillPaths ? { activatedSkillPaths: options.activatedSkillPaths } : {}),
            }),
            ...(options.skipAutoCompact ? { skipAutoCompact: true } : {}),
            ...(options.expectAutoCompact !== undefined ? { expectAutoCompact: options.expectAutoCompact } : {}),
          });
          // Compaction turned out to be due; the thread now says so, and the draft stays for a deliberate resend.
          if (result.kind === "autoCompactDue") throw new ThreadMessageNotSentError();
          if (result.warning) ports.reportError(result.warning);
          const overlay = pending.get(clientId);
          if (result.kind === "started" && overlay) {
            overlay.startedTurnId = result.turn.id;
          } else if (result.kind === "queued" && overlay) {
            // The daemon holds it now; the overlay keeps its place until the transcript shows where it went.
            overlay.admitted = true;
            if (settleDelivered(transcriptState)) select(entry);
          } else {
            // Steers reach the transcript as held or delivered steer history.
            pending.delete(clientId);
            select(entry);
          }
        } catch (error) {
          pending.delete(clientId);
          if (!disposed) select(entry);
          throw error;
        }
      },
      // The thread's lifecycle, not a provider turn status, decides whether there is anything to stop.
      async stop() {
        const entry = requireEntry();
        const requestKey = readPending()?.requestKey ?? null;
        if (entry.lifecycle.kind !== "working" && !requestKey) return;
        await ports.daemon.threads.stop({
          threadId: entry.threadId, intent: "stop", ...(requestKey ? { requestKey } : {}),
        });
      },
      async compact() { await ports.daemon.threads.compact({ threadId: requireEntry().threadId }); },
      async resendSteer(itemId) { await ports.daemon.threads.steer.resend({ threadId, itemId }); },
      async dismissSteer(itemId) { await ports.daemon.threads.steer.dismiss({ threadId, itemId }); },
      async stopCall(itemId) {
        try { await ports.daemon.threads.call.stop({ threadId, itemId }); }
        catch (error) { throw new Error(`It could not be stopped:${sanitize(error instanceof Error ? error.message : String(error)).slice(0, 300)}`, { cause: error }); }
      },
      async startShellNow(itemId) {
        try { await ports.daemon.threads.shell.start({ threadId, itemId }); }
        catch (error) { throw new Error(`The command could not be started: ${sanitize(error instanceof Error ? error.message : String(error)).slice(0, 300)}`, { cause: error }); }
      },
      async interruptWaits() {
        try { await ports.daemon.threads.waits.interrupt({ threadId }); }
        catch (error) { throw new Error(`The wait could not be ended: ${sanitize(error instanceof Error ? error.message : String(error)).slice(0, 300)}`, { cause: error }); }
      },
      showSettledSubagentsSince(since) {
        ports.observations.setView(observationKey, { settledSince: since });
      },
      async takeBackPromotedSubagent(itemId, childThreadId) {
        const turnId = projection()?.turns.find(turn => turn.items.some(item => item.id === itemId))?.id;
        if (!turnId) throw new Error("This promotion is no longer loaded; reopen the thread and try again.");
        try { await ports.daemon.threads.subagent.takeBack({ threadId, turnId, itemId, childThreadId }); }
        catch (error) { throw new Error(sanitize(error instanceof Error ? error.message : String(error)).slice(0, 300), { cause: error }); }
      },
      async submitQuestionnaire(response, options = {}) {
        const pending = readPending();
        const durable = !options.requestKey || options.requestKey === pending?.requestKey ? pending : readBackground(options.requestKey);
        if (!durable) throw new Error(options.requestKey ? "That question is no longer open." : "There is no pending question for this thread.");
        if (isWorkbenchApprovalRequest(durable.request) && !hasWorkbenchApprovalDecisionSelection(durable.request, response)) {
          throw new Error("Choose one of the approval options before submitting.");
        }
        const steerText = getWorkbenchApprovalSupplementalSteerText(durable.request, response);
        const supplementalInput = [...(steerText ? [createWorkbenchTextInput(steerText)] : []), ...(options.supplementalInput ?? [])];
        const result = await ports.daemon.threads.questionnaire.respond({
          ...(options.activatedSkillPaths ? { activatedSkillPaths: options.activatedSkillPaths } : {}),
          insertAfterItemId: options.insertAfterItemId ?? (isWorkbenchMcpQuestionnaireRequestKey(durable.requestKey) ? null : durable.itemId),
          insertAfterItemIndex: options.insertAfterItemIndex ?? null,
          projectId: ProjectIdSchema.parse(ports.projectId),
          requestKey: durable.requestKey,
          response,
          ...(options.skipAutoCompact ? { skipAutoCompact: true } : {}),
          ...(options.expectAutoCompact !== undefined ? { expectAutoCompact: options.expectAutoCompact } : {}),
          ...(supplementalInput.length ? { supplementalInput } : {}),
          threadId,
          turnId: options.turnId ?? durable.turnId,
        });
        if (!result.ok) throw new ThreadMessageNotSentError();
        if (result.warning) ports.reportError(result.warning);
      },
      async revokeGrant(grantId) {
        await ports.daemon.threads.grants.revoke({ projectId: ProjectIdSchema.parse(ports.projectId), threadId, grantId });
      },
      async setAsideQuestionnaire(requestKey, setAside) {
        await ports.daemon.threads.questionnaire.setAside({ projectId: ProjectIdSchema.parse(ports.projectId), threadId, requestKey, ...setAside });
      },
      async snooze(requestKey) {
        const entry = requireEntry();
        const accepted = await ports.snoozeThread(entry.threadId, requestKey || undefined);
        if (!accepted) throw new Error("The thread changed before it could be snoozed.");
      },
      // Settings are owned by the composer profile selection, which persists to the thread entry.
      changeAgent: () => {},
      changeModel: () => {},
      changeReasoningEffort: () => {},
      changeServiceTier: () => {},
      changeSettings: () => {},
      loadOlder() {
        const current = projection();
        if (!transcript || !current?.hasPreviousTurns) return Promise.resolve(null);
        return transcript.controller.loadOlder(HISTORY_TRANSCRIPT_ITEM_CREDIT);
      },
      loadHistoryAt: async target => await transcript?.controller.loadAt(target) ?? null,
      observeGitArcProposal(proposalId, variant) {
        if (disposed) return () => {};
        const release = gitArc.demand(proposalId, variant);
        sync();
        return release;
      },
      observeGitArcClaimChanges() {
        if (disposed) return () => {};
        const release = gitArcClaims.demand();
        sync();
        return () => {
          release();
          sync();
        };
      },
      refreshGitArcClaimChanges() {
        gitArcClaims.refresh();
        sync();
      },
      holdGitArcClaimChanges() {
        if (disposed) return () => {};
        const release = gitArcClaims.hold();
        sync();
        return () => {
          release();
          sync();
        };
      },
      // The observation's runtime carries the resulting goal and skills.
      async setGoal(objective) { await ports.daemon.threads.goal.set({ threadId, objective }); },
      async clearGoal() { await ports.daemon.threads.goal.clear({ threadId }); },
      async deactivateSkill(path) { await ports.daemon.threads.skills.deactivate({ threadId, path }); },
      // The observation's runtime carries the resulting todos and addressed feedback.
      async addTodo(text, required) { await ports.daemon.threads.todo.add({ threadId, text, required }); },
      async removeTodo(id) { await ports.daemon.threads.todo.remove({ threadId, id }); },
      async setTodoRequired(id, required) { await ports.daemon.threads.todo.setRequired({ threadId, id, required }); },
      async setTodoText(id, text) { await ports.daemon.threads.todo.setText({ threadId, id, text }); },
      async detachAddressedFeedback(reports) {
        await ports.daemon.threads.addressedFeedback.detach({ threadId, reports: reports.map(({ daemonId, id }) => ({ daemonId, id })) });
      },
      // The observation's runtime carries each slice's resulting state.
      async startTaskSlice(sliceId, profileId, brief) { await ports.daemon.threads.taskSlice.start({ threadId, sliceId, profileId, brief }); },
      async stopTaskSliceRun(sliceId) { await ports.daemon.threads.taskSlice.stopRun({ threadId, sliceId }); },
      async resolveTaskSlice(sliceId, outcome) { await ports.daemon.threads.taskSlice.resolve({ threadId, sliceId, outcome }); },
    },
    acquire(interest) {
      if (disposed) throw new Error("The thread store is disposed.");
      if (!leases++) {
        observation = ports.observations.acquire(ports.projectId, ports.target, sync);
        stopRateLimits = ports.subscribeRateLimits(sync);
      }
      const view = interest !== "summary";
      if (view) views++;
      sync();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (view && !--views) {
          releaseTranscript();
          pending.clear();
          turnLimit = TURN_WINDOW_STEP;
        }
        if (!--leases) {
          gitArc.clear();
          gitArcClaims.clear();
          stopRateLimits?.();
          stopRateLimits = null;
          observation?.release();
          observation = null;
          publish({ summary: { status: "loading", error: null, head: null, entry: null, subagents: [], rateLimits: null,
            gitArcProposals: {}, gitArcClaimChanges: null, relatedHeads: {}, subagentClaimPaths: {}, claimIntersections: null,
            olderSettledSubagents: 0, draftDocument: null } });
        } else sync();
      };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      releaseTranscript();
      gitArc.dispose();
      gitArcClaims.dispose();
      stopRateLimits?.();
      observation?.release();
      observation = null;
      pending.clear();
    },
  };
}
