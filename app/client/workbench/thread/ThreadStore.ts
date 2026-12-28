/*
 * Exports:
 * - ThreadHead: the metadata every thread consumer reads (identity, settings, usage, status), without turn content.
 * - RelatedThread: a child or linked thread for renderers: head plus turns when loaded.
 * - ThreadSummarySlice/ThreadTurnsSlice/ThreadMomentsSlice/ThreadQuestionnaireSlice/ThreadApprovalsSlice/ThreadShellOutputSlice: one thread's
 *   independently subscribed slices.
 * - createThreadTurnsSlice: build a turns slice whose provider-item turns are derived once per projection.
 * - ThreadStoreState/ThreadSliceName: all slices and their keys.
 * - ThreadStoreActions: id-based thread actions.
 * - ThreadStoreSource: one feed that publishes slices and owns actions and deferred transcript bodies (legacy document owner or observed daemon channels).
 * - ThreadInterest: how much of a thread one consumer needs.
 * - ThreadFeed: which feed backs a store (observed daemon channels, or a local draft document).
 * - EMPTY_THREAD_STORE_STATE: initial empty slices shared by stores and unavailable views.
 * - default ThreadStore: per-thread slice cache with per-slice listeners and consumer leases over one source.
 */
import type {
  ThreadPayload, WorkbenchControls, WorkbenchHarness, WorkbenchPendingUserInputRequest, WorkbenchSendThreadMessageOptions,
  WorkbenchSubagentSummary, WorkbenchSubmitUserInputRequestOptions, WorkbenchUserInputResponse,
} from "workbench-shared/types";
import type { WorkbenchUserInput as UserInput } from "workbench-shared/workbench/provider/provider-input";
import type { ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import type { WorkbenchAccountLimits } from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchApprovalOutcomeEntry } from "workbench-shared/workbench/provider/provider-approval";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import type { WorkbenchThreadGoal } from "workbench-shared/workbench/thread/thread-goal";
import type { WorkbenchThreadSkill } from "workbench-shared/workbench/thread/thread-skill-state";
import type { WorkbenchThreadTodo } from "workbench-shared/workbench/thread/thread-todo";
import type { WorkbenchThreadAddressedFeedback } from "workbench-shared/workbench/thread/thread-addressed-feedback";
import type { WorkbenchTaskSlice } from "workbench-shared/workbench/thread/thread-task-slice";
import type { NetworkHistoryEntry } from "workbench-shared/workbench/network/network-access";
import type { ThreadGrant } from "workbench-shared/workbench/thread/thread-grants";
import type { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import type {
  WorkbenchBackgroundQuestionnaire, WorkbenchBackgroundShell, WorkbenchObservedClaimIntersections, WorkbenchShellOutputEntry, WorkbenchShellQueueEntry,
  WorkbenchThreadSidebarEntry, WorkbenchThreadRouteTarget,
} from "workbench-shared/workbench/thread/thread-state";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type { DraftId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import type { WorkbenchTranscriptProjection } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import type { ThreadMoment } from "workbench-shared/workbench/thread/thread-moments";
import type { WorkspaceTranscriptDemandTarget } from "workbench-shared/workbench/workspace/workspace-commands";
import type { ThreadTranscriptProjectionState } from "../transcript/ThreadTranscriptProjectionController";
import type ThreadTranscriptBodies from "../transcript/ThreadTranscriptBodies";
import type { ThreadGitArcClaimObservation } from "./ThreadGitArcClaimObserver";
import type { ThreadGitArcProposalObservation, ThreadGitArcProposalVariant } from "./ThreadGitArcProposalObserver";

export type ThreadHead = ThreadHeadFields & ({ id: DraftId; isDraft: true } | { id: WorkbenchThreadId; isDraft: false });

interface ThreadHeadFields {
  harness: WorkbenchHarness;
  name: string | null;
  agentNickname: string | null;
  agentRole: string | null;
  cwd: string;
  /** Provider-style status: `active`, `active:waitingOnUserInput`, `idle` or `notLoaded`. */
  status: string;
  model: string | null;
  reasoningEffort: string | null;
  serviceTier: string | null;
  agentPath: string | null;
  tokenUsage: ThreadTokenUsage | null;
  contextWindowTokens?: number | null;
  autoCompactCause?: ThreadAutoCompactCause | null;
  /** Whether the provider runs the latest turn; a held questionnaire's thread waits on input without one. Absent from older daemons. */
  turnLive?: boolean;
  /** The user-set Workbench goal; drafts have none. */
  goal?: WorkbenchThreadGoal | null;
  skills?: readonly WorkbenchThreadSkill[];
  /** Follow-up todos; drafts have none. */
  todos?: readonly WorkbenchThreadTodo[];
  /** Questionnaires the agent asked without waiting, minus those whose answer already shows in the thread; drafts have none. */
  backgroundQuestionnaires?: readonly WorkbenchBackgroundQuestionnaire[];
  /** Background questionnaires the user answered whose answer has not reached the agent yet; it waits in the held overlay. */
  deliveringAnswers?: readonly WorkbenchBackgroundQuestionnaire[];
  /** Feedback the thread was launched to address, until the user deletes or clears it. */
  addressedFeedback?: readonly WorkbenchThreadAddressedFeedback[];
  /** Tasks the thread sliced up to the user, pending first; drafts have none. */
  taskSlices?: readonly WorkbenchTaskSlice[];
  /** Remote threads, folders and feedback the user let this thread reach, including revoked ones. */
  networkHistory?: readonly NetworkHistoryEntry[];
  /** Standing permissions the user's Always answers gave this thread, including revoked ones. */
  grants?: readonly ThreadGrant[];
  /** MCP event subscriptions whose events start this thread's turns. */
  eventSubscriptions?: readonly WorkbenchThreadEventSubscription[];
  /** Live wb shells that waited in the expensive queue; drafts and older daemons have none. */
  shellQueue?: readonly WorkbenchShellQueueEntry[];
  /** Running wb shells whose call already answered, with their commands; drafts and older daemons have none. */
  yieldedShells?: readonly WorkbenchBackgroundShell[];
}

/** A child or linked thread as renderers see it: its head, plus turns when they are loaded. */
export type RelatedThread = ThreadHead & { turns?: readonly Turn[] };

type ThreadEntry = Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }>;

export interface ThreadSummarySlice {
  status: "loading" | "ready" | "failed";
  error: string | null;
  head: ThreadHead | null;
  entry: ThreadEntry | null;
  subagents: WorkbenchSubagentSummary[];
  /** The provider's limits with every named source; views select the source their model spends. */
  rateLimits: WorkbenchAccountLimits | null;
  /** Demanded proposal reads, by `getThreadGitArcProposalObservationKey`. */
  gitArcProposals: Record<string, ThreadGitArcProposalObservation>;
  /** The demanded active claim's change state; null while nothing demands it or no stopped active claim exists. */
  gitArcClaimChanges: ThreadGitArcClaimObservation | null;
  /** Child heads by thread id, for subagent tab labels and linked items. */
  relatedHeads: Record<string, ThreadHead>;
  /** Direct children's live claim paths by thread id; sidebar rows only count them. */
  subagentClaimPaths: Record<string, readonly string[]>;
  /** The root thread's intersections with other threads' claims and plans; null for subagents and older daemons. */
  claimIntersections: WorkbenchObservedClaimIntersections | null;
  /** Settled subagents the family observation left out because they were last active before its view's cutoff. */
  olderSettledSubagents: number;
  /** Drafts only: the local draft document the app launches a thread from on first send. */
  draftDocument: ThreadPayload | null;
}

export interface ThreadTurnsSlice {
  transcript: ThreadTranscriptProjectionState;
  /** The loaded turns with provider thread items only; generic and questionnaire items render from the projection. */
  turns: readonly Turn[];
  canLoadOlder: boolean;
  /** The newest turn while the thread itself is working, else null. A turn's own status is a provider detail, never activity. */
  liveTurnId: string | null;
}

const NO_TURNS: readonly Turn[] = [];
const threadTurnsByProjection = new WeakMap<WorkbenchTranscriptProjection, readonly Turn[]>();

/** One turns slice per transcript state; the provider-item turns are derived once per projection. */
export function createThreadTurnsSlice(transcript: ThreadTranscriptProjectionState, canLoadOlder: boolean, working: boolean): ThreadTurnsSlice {
  const projection = "projection" in transcript ? transcript.projection : null;
  let turns = projection ? threadTurnsByProjection.get(projection) : NO_TURNS;
  if (!turns && projection) {
    turns = projection.turns.map(turn => ({
      ...turn,
      items: turn.items.filter((item): item is ThreadItem => item.type !== "generic" && !("requestKey" in item)),
    }));
    threadTurnsByProjection.set(projection, turns);
  }
  return { transcript, turns: turns ?? NO_TURNS, canLoadOlder, liveTurnId: working ? projection?.turns.at(-1)?.id ?? null : null };
}

export interface ThreadQuestionnaireSlice {
  pending: WorkbenchPendingUserInputRequest | null;
}

export interface ThreadApprovalsSlice {
  entries: readonly WorkbenchApprovalOutcomeEntry[];
}

/** Running wb shells' newest output; its own slice so a chatty command wakes only its rows, never the summary. */
export interface ThreadShellOutputSlice {
  entries: readonly WorkbenchShellOutputEntry[];
}

/** Every moment of the thread, oldest first, whether or not its history is loaded; drafts have none. */
export interface ThreadMomentsSlice {
  moments: readonly ThreadMoment[];
}

export interface ThreadStoreState {
  summary: ThreadSummarySlice;
  turns: ThreadTurnsSlice;
  moments: ThreadMomentsSlice;
  questionnaire: ThreadQuestionnaireSlice;
  approvals: ThreadApprovalsSlice;
  shellOutput: ThreadShellOutputSlice;
}
export type ThreadSliceName = keyof ThreadStoreState;

export interface ThreadStoreActions {
  send(input: UserInput[], options?: WorkbenchSendThreadMessageOptions): Promise<void>;
  /** Present first input; acceptance updates its decoration independently of draft cleanup. */
  submitDraft(input: UserInput[], submit: (accept: () => void) => Promise<boolean>, options?: { stayInCreate?: boolean }): Promise<boolean>;
  stop(): Promise<void>;
  compact(): Promise<void>;
  resendSteer: (itemId: string) => Promise<void>;
  dismissSteer: (itemId: string) => Promise<void>;
  stopCall(itemId: string): Promise<void>;
  /** Start a wb shell waiting in the expensive queue now, as though it was never expensive. */
  startShellNow(itemId: string): Promise<void>;
  /** End the agent's current waits as a user steer would, so input that never ends them by itself is read now. */
  interruptWaits(): Promise<void>;
  /** Make a sidebar thread this thread's promote item promoted its subagent again. */
  takeBackPromotedSubagent(itemId: string, childThreadId: string): Promise<void>;
  /** Lists the family's settled subagents active since `since` (epoch ms); 0 lists every one. */
  showSettledSubagentsSince: (since: number) => void;
  /** Answers the pending questionnaire, or the open background questionnaire `requestKey` names. */
  submitQuestionnaire(response: WorkbenchUserInputResponse, options?: WorkbenchSubmitUserInputRequestOptions & { requestKey?: string }): Promise<void>;
  /** Sets an open background questionnaire aside unanswered, dismissed or kept as a thread todo carrying `todo`. */
  setAsideQuestionnaire(requestKey: string, setAside: { outcome: "dismissed" } | { outcome: "todo"; todo: string }): Promise<void>;
  /** Ends one standing grant; later asks it covered ask the user again. */
  revokeGrant(grantId: string): Promise<void>;
  snooze(requestKey?: string): Promise<void>;
  changeAgent(value: string | null): void;
  changeModel(value: string): void;
  changeReasoningEffort(value: string | null): void;
  changeServiceTier(value: string | null): void;
  changeSettings(value: Parameters<WorkbenchControls["setCurrentThreadComposerSettings"]>[1]): void;
  /** Loads one older turn window; resolves with the newly loaded turn ids, or null when nothing loaded. */
  loadOlder: () => Promise<readonly string[] | null>;
  /**
   * Loads history at a place inside one unloaded gap, or around one item. Resolves once the read answered: an item
   * target with the loaded item that draws at its place (itself unless hidden), anything else with null.
   */
  loadHistoryAt: (target: WorkspaceTranscriptDemandTarget) => Promise<string | null>;
  /** Demands one Git arc proposal card, or one read variant of it, until released. */
  observeGitArcProposal(proposalId: string, variant?: ThreadGitArcProposalVariant): () => void;
  /** Demands the active claim's change state until released. */
  observeGitArcClaimChanges(): () => void;
  /** Re-reads the active claim's change state, such as after reverting its files. */
  refreshGitArcClaimChanges(): void;
  /** Cancels and suspends the claim comparison while a claim mutation runs, so the mutation never waits behind it. */
  holdGitArcClaimChanges(): () => void;
  setGoal: (objective: string) => Promise<void>;
  clearGoal: () => Promise<void>;
  deactivateSkill: (path: string) => Promise<void>;
  addTodo: (text: string, required: boolean) => Promise<void>;
  removeTodo(id: number): Promise<void>;
  setTodoRequired(id: number, required: boolean): Promise<void>;
  setTodoText(id: number, text: string): Promise<void>;
  /** The thread stops addressing these reports in one write; the reports stay with their machines. */
  detachAddressedFeedback: (reports: readonly { daemonId: string; id: number }[]) => Promise<void>;
  /** Runs a pending slice as a locked subagent on the profile, with the user's brief. */
  startTaskSlice(sliceId: string, profileId: string, brief: string): Promise<void>;
  stopTaskSliceRun(sliceId: string): Promise<void>;
  resolveTaskSlice(sliceId: string, outcome: "doneByUser" | "dropped"): Promise<void>;
}

export type ThreadFeed = "draft" | "observed";
export type ThreadInterest = "summary" | "view" | "route";

export interface ThreadStoreSource {
  readonly feed: ThreadFeed;
  readonly actions: ThreadStoreActions;
  /** Deferred tool output hydration for the source's transcript; drafts have none. */
  readonly transcriptBodies?: ThreadTranscriptBodies;
  /** `view` consumers need turn content; `summary` consumers only the summary slice; `route` is the route's own view. */
  acquire(interest: ThreadInterest): () => void;
  dispose(): void;
}

export const EMPTY_THREAD_STORE_STATE: ThreadStoreState = {
  summary: {
    status: "loading", error: null, head: null, entry: null, subagents: [], rateLimits: null,
    gitArcProposals: {}, gitArcClaimChanges: null, relatedHeads: {}, subagentClaimPaths: {}, claimIntersections: null, olderSettledSubagents: 0, draftDocument: null,
  },
  turns: { transcript: { status: "idle" }, turns: NO_TURNS, canLoadOlder: false, liveTurnId: null },
  moments: { moments: [] },
  questionnaire: { pending: null },
  approvals: { entries: [] },
  shellOutput: { entries: [] },
};

function sameSlice(name: ThreadSliceName, left: object, right: object) {
  if (name === "summary" || name === "questionnaire" || name === "shellOutput") return areDeeplyEqual(left, right);
  // Turn content is large and streamed; sources keep references stable until something changes.
  const leftValues = left as Record<string, unknown>;
  const rightValues = right as Record<string, unknown>;
  const keys = new Set([...Object.keys(leftValues), ...Object.keys(rightValues)]);
  return [...keys].every(key => Object.is(leftValues[key], rightValues[key]));
}

export default class ThreadStore {
  #state: ThreadStoreState = EMPTY_THREAD_STORE_STATE;
  readonly #listeners = new Map<ThreadSliceName, Set<() => void>>();
  readonly #source: ThreadStoreSource;
  #consumers = 0;
  #disposed = false;

  constructor(
    readonly projectId: string,
    readonly target: Exclude<WorkbenchThreadRouteTarget, { kind: "new" }>,
    createSource: (publish: (next: Partial<ThreadStoreState>) => void) => ThreadStoreSource,
  ) {
    this.#source = createSource(next => this.#publish(next));
  }

  get threadId() { return this.target.kind === "draft" ? this.target.draftId : this.target.threadId; }
  get feed() { return this.#source.feed; }
  get actions() { return this.#source.actions; }
  get transcriptBodies() { return this.#source.transcriptBodies ?? null; }
  get hasConsumers() { return this.#consumers > 0; }

  getSlice<Name extends ThreadSliceName>(name: Name): ThreadStoreState[Name] {
    return this.#state[name];
  }

  subscribe(name: ThreadSliceName, listener: () => void) {
    let listeners = this.#listeners.get(name);
    if (!listeners) this.#listeners.set(name, listeners = new Set());
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }

  acquire(interest: ThreadInterest) {
    if (this.#disposed) throw new Error("The thread store is disposed.");
    this.#consumers++;
    const release = this.#source.acquire(interest);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.#consumers--;
      release();
    };
  }

  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#source.dispose();
    this.#listeners.clear();
  }

  #publish(next: Partial<ThreadStoreState>) {
    if (this.#disposed) return;
    const changed: ThreadSliceName[] = [];
    let state = this.#state;
    for (const name of Object.keys(next) as ThreadSliceName[]) {
      const value = next[name];
      if (!value || sameSlice(name, state[name], value)) continue;
      state = { ...state, [name]: value };
      changed.push(name);
    }
    if (!changed.length) return;
    this.#state = state;
    for (const name of changed) for (const listener of this.#listeners.get(name) ?? []) listener();
  }
}
