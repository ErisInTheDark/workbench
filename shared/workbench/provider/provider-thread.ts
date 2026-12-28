/*
 * Exports:
 * - WORKBENCH_THREAD_HISTORY_PENDING/WorkbenchThreadHistoryPendingError: provider history is not materialised yet.
 * - WorkbenchThreadCreationNotDispatchedError: creation definitely failed before any creation request reached the provider.
 * - WorkbenchProviderThreadCreate: resolved creation context supplied by the daemon.
 * - WorkbenchProviderThreadList: bounded provider discovery request.
 * - WorkbenchAgentMessageAdmission: whether an agent message started a turn or steered the live one.
 * - WorkbenchAgentMessageResult: an agent message's admission, or its hold for the user's next turn.
 * - WorkbenchAgentMessageInput: one attributed agent message as its provider receives it.
 * - WorkbenchProviderSentPrompt: the system prompt, tools and context messages a provider recorded sending for a thread's current prefix.
 * - WorkbenchProviderThreads: WB-valued thread operations implemented at the provider edge.
 * - WorkbenchProviderTranscriptReconcile: demanded window and pre-fetch capture-gap identities.
 */
import type {
  ThreadPayload, WorkbenchComposerProfileTargetSelection,
} from "../../types.ts";
import type {
  WorkbenchThreadMessage, WorkbenchThreadMessageResult,
  WorkbenchThreadReconciliationTarget, WorkbenchThreadReconcileResult,
} from "../thread/thread-actions.ts";
import type { WorkbenchMessageContext } from "./provider-input.ts";
import type { Turn } from "../thread/workbench-thread-turn.ts";
import type { UserInput } from "../thread/workbench-thread-items.ts";
import type { WorkbenchAgentMessage } from "../thread/thread-agent-message.ts";
import type { ProjectId } from "../identity.ts";
import type { WorkbenchTaskSliceStop } from "../thread/thread-task-slice.ts";

export const WORKBENCH_THREAD_HISTORY_PENDING = -32010;
export class WorkbenchThreadHistoryPendingError extends Error {}
export class WorkbenchThreadCreationNotDispatchedError extends Error {}

export interface WorkbenchProviderThreadCreate {
  cwd: string;
  projectLocation?: { id: ProjectId; rootPath: string; launchId?: string };
  profile: WorkbenchComposerProfileTargetSelection;
  context?: WorkbenchMessageContext;
  projectRoots?: string[];
  additionalWritableRoots?: string[];
}
export interface WorkbenchProviderThreadList {
  cwd: string;
  cursor?: string | null;
  limit?: number;
  archived?: boolean;
  background?: boolean;
}
export interface WorkbenchProviderTranscriptReconcile {
  threadId: string;
  target: WorkbenchThreadReconciliationTarget;
  gapIds: string[];
  /** Record the window as an explicit recovery, which may recreate retention-expired turns. */
  explicit?: true;
}
/** How a provider admitted an agent message: as a new turn, or steered into the live one. */
export interface WorkbenchAgentMessageAdmission {
  kind: "started" | "steered";
  turnId: string;
}
/**
 * An agent message's outcome: admitted, held for the thread's next input because its user stopped it, compaction was due, a
 * questionnaire awaits its answer or its provider waits out a usage limit, or queued behind the thread's running compaction.
 */
export type WorkbenchAgentMessageResult = WorkbenchAgentMessageAdmission | { kind: "held" } | { kind: "queued" };
export interface WorkbenchAgentMessageInput {
  threadId: string;
  cwd: string;
  message: WorkbenchAgentMessage;
  context?: WorkbenchMessageContext;
}
export interface WorkbenchProviderSentPrompt {
  /** Where the provider recorded it, such as Codex's rollout path. */
  source: string;
  /** System instructions the provider sent; null when it records none. */
  system: string | null;
  /** Context messages the provider placed before the session's first input, in order. */
  messages: { role: "developer" | "user"; text: string }[];
  /** Every tool the provider sent, with its spec as sent; `workbench` marks tools Workbench serves. */
  tools: { namespace: string; name: string; spec: string; workbench: boolean }[];
}
export interface WorkbenchProviderThreads {
  /** What the provider recorded sending as the thread's current prefix; null when it kept no record. */
  sentPrompt?(threadId: string, signal: AbortSignal): Promise<WorkbenchProviderSentPrompt | null>;
  reconcile(input: WorkbenchProviderTranscriptReconcile, signal: AbortSignal): Promise<WorkbenchThreadReconcileResult>;
  history: {
    materialize(threadId: string, turnId: string | null, signal: AbortSignal): Promise<void>;
  };
  create(input: WorkbenchProviderThreadCreate): Promise<ThreadPayload>;
  /** `partial` pages end a listing that left out older sessions, unchanged since the provider's last finished listing. */
  list(input: WorkbenchProviderThreadList): Promise<{ data: ThreadPayload[]; nextCursor: string | null; partial?: true }>;
  read(threadId: string, options?: { background?: boolean }): Promise<ThreadPayload>;
  readLatest(threadId: string): Promise<ThreadPayload>;
  latestTurn(threadId: string): Promise<Turn | null>;
  /** Why the provider most recently stopped one of the thread's responses; absent where providers report no stops. */
  latestStop?(threadId: string, signal: AbortSignal): Promise<WorkbenchTaskSliceStop | null>;
  admitTurn(threadId: string, turnReference: string): Promise<void>;
  submit(input: WorkbenchThreadMessage): Promise<WorkbenchThreadMessageResult>;
  /** Deliver an attributed agent message; report whether its Workbench turn started or was steered. */
  messageAgent(input: WorkbenchAgentMessageInput): Promise<WorkbenchAgentMessageAdmission>;
  rename(threadId: string, title: string): Promise<void>;
  /**
   * Give the thread a fresh native session, with no history and instructions built at its first launch, as its pending replacement
   * binding; no turn runs. The thread's next admitted input starts there. Idle threads only.
   */
  replaceSession(threadId: string): Promise<void>;
  /**
   * Move the backing native session so later turns run in `location`; idempotent. Workbench identity and history stay.
   * Resolves to the location as the provider now spells it, which its later reports repeat.
   */
  relocate(threadId: string, location: string): Promise<string>;
  /** Delete the backing provider session, retaining WB identity, state and history. */
  delete?(threadId: string): Promise<void>;
  /** Interrupt the thread's current execution without requiring a caller-selected turn. */
  interrupt(threadId: string): Promise<void>;
  /** Runtime truth only: whether this provider still runs the turn. Workbench settles turns nobody runs. */
  isTurnLive(threadId: string, turnId: string): Promise<boolean>;
  materialize(threadId: string, turnIds: string[], signal?: AbortSignal): Promise<void>;
  /**
   * The provider's own in-place compaction command for the thread's current session, run as a hidden turn that keeps the session;
   * null when the session offers none. Absent where providers only compact through a Workbench handoff.
   */
  nativeCompactionInput?(threadId: string): Promise<UserInput[] | null>;
}
