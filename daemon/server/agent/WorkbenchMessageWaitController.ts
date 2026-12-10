/*
 * Exports:
 * - WorkbenchMessageWaitHandoff: data retained while message waits and undelivered mail re-enter replacement generations.
 * - WorkbenchMessageWaitOutcome: a selected sender's message, or an interruption naming the other sender whose message caused it.
 * - WorkbenchAgentMessageAdmission: an agent message still inside provider admission, and whether its model already saw it.
 * - default WorkbenchMessageWaitController: own sender-filtered readiness, observable pending dependencies, undelivered mail (from admission
 *   start, so early deliveries count) and its senders, cancellation, and reload handoff.
 */
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { isSameWorkbenchAgentMessage, type WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import {
  createWorkbenchAgentMcpRuntimeReloadInterruption,
  isWorkbenchAgentMcpRuntimeReloadInterruption,
} from "../lib/workbench/commands/workbench-agent-command-definition";

interface MessageWaitState {
  callerThreadId: WorkbenchThreadId;
  senderThreadIds: readonly WorkbenchThreadId[];
  received: WorkbenchAgentMessage | null;
  cancellation?: { signal: AbortSignal; listener: () => void };
  /** Another sender's message arrived; absent on states from older generations. */
  interrupted?: true;
  /** Who interrupted; absent on states from older generations. */
  interruptedBy?: WorkbenchMessageWaitInterrupter;
}

type WorkbenchMessageWaitInterrupter = Pick<WorkbenchAgentMessage, "senderName" | "senderThreadId">;

/** An agent message whose provider admission has not returned yet; its model may see it before then. */
export interface WorkbenchAgentMessageAdmission {
  readonly threadId: string;
  readonly message: WorkbenchAgentMessage;
  delivered?: true;
}

export interface WorkbenchMessageWaitHandoff {
  readonly waits: Map<string, MessageWaitState>;
  /** Admitted messages the recipient's model has not seen yet, keyed by recipient thread; absent on older generations. */
  inbox?: Map<string, WorkbenchAgentMessage[]>;
  /** Messages still inside provider admission; absent on older generations. */
  admitting?: Set<WorkbenchAgentMessageAdmission>;
}

export type WorkbenchMessageWaitOutcome =
  | { kind: "message"; message: WorkbenchAgentMessage }
  | { kind: "interrupted"; by?: WorkbenchMessageWaitInterrupter };

function outcome(state: MessageWaitState): WorkbenchMessageWaitOutcome | null {
  if (state.received) return { kind: "message", message: state.received };
  if (!state.interrupted) return null;
  return state.interruptedBy ? { kind: "interrupted", by: state.interruptedBy } : { kind: "interrupted" };
}

function interrupt(state: MessageWaitState, { senderName, senderThreadId }: WorkbenchAgentMessage) {
  state.interrupted = true;
  state.interruptedBy = { senderName, senderThreadId };
}

export default class WorkbenchMessageWaitController {
  private readonly handoff: WorkbenchMessageWaitHandoff;
  private readonly inbox: Map<string, WorkbenchAgentMessage[]>;
  private readonly inFlight: Set<WorkbenchAgentMessageAdmission>;
  private readonly lifetime = new AbortController();
  private readonly listeners = new Map<string, () => void>();
  private readonly pendingListeners = new Set<() => void>();

  constructor(handoff?: WorkbenchMessageWaitHandoff) {
    this.handoff = handoff ?? { waits: new Map() };
    this.inbox = this.handoff.inbox ??= new Map();
    this.inFlight = this.handoff.admitting ??= new Set();
  }

  captureReloadState() { return this.handoff; }

  hasWait(waitId: string) { return this.handoff.waits.has(waitId); }

  isWaitingFor(callerThreadId: WorkbenchThreadId, senderThreadId: WorkbenchThreadId) {
    return [...this.handoff.waits.values()].some(state => state.callerThreadId === callerThreadId
      && !outcome(state) && !state.cancellation?.signal.aborted && state.senderThreadIds.includes(senderThreadId));
  }

  subscribePending(listener: () => void) {
    this.pendingListeners.add(listener);
    return () => { this.pendingListeners.delete(listener); };
  }

  /**
   * An admitted message wakes every unsettled wait that selects its sender. Otherwise it stays undelivered
   * mail and interrupts the recipient's other waits, because providers hold it until the waiting tool returns.
   */
  receive(threadId: string, message: WorkbenchAgentMessage) {
    const recipientWaits = [...this.handoff.waits].filter(([, state]) => (
      state.callerThreadId === threadId && !outcome(state)
    ));
    const selecting = recipientWaits.filter(([, state]) => state.senderThreadIds.some(id => id === message.senderThreadId));
    if (!selecting.length) {
      this.inbox.set(threadId, [...this.inbox.get(threadId) ?? [], { ...message }]);
    }
    for (const [waitId, state] of selecting.length ? selecting : recipientWaits) {
      if (selecting.length) state.received = { ...message };
      else interrupt(state, message);
      this.listeners.get(waitId)?.();
    }
  }

  /** Track a message entering provider admission, so a delivery observed before admission returns still counts. */
  admitting(threadId: string, message: WorkbenchAgentMessage): WorkbenchAgentMessageAdmission {
    const admission = { threadId, message: { ...message } };
    this.inFlight.add(admission);
    return admission;
  }

  /** A steer its model has not seen yet becomes undelivered mail; a message that started a turn is that turn's prompt. */
  admitted(admission: WorkbenchAgentMessageAdmission, steered: boolean) {
    if (!this.inFlight.delete(admission) || !steered || admission.delivered) return;
    this.receive(admission.threadId, admission.message);
  }

  /** The recipient's model has seen the message, so no later wait may return it. */
  delivered(threadId: string, message: WorkbenchAgentMessage) {
    const pending = this.inbox.get(threadId);
    const index = pending?.findIndex(candidate => isSameWorkbenchAgentMessage(candidate, message)) ?? -1;
    if (!pending || index < 0) {
      const admission = [...this.inFlight].find(candidate => (
        !candidate.delivered && candidate.threadId === threadId && isSameWorkbenchAgentMessage(candidate.message, message)
      ));
      if (admission) admission.delivered = true;
      return;
    }
    const remaining = pending.filter((_, candidate) => candidate !== index);
    if (remaining.length) this.inbox.set(threadId, remaining);
    else this.inbox.delete(threadId);
  }

  /** Threads holding mail their model has not seen yet. */
  undeliveredThreadIds() {
    return [...this.inbox.keys()];
  }

  /** Senders of mail admitted for `threadId` that its model has not seen yet. */
  undeliveredSenders(threadId: string): Pick<WorkbenchAgentMessage, "senderThreadId" | "senderServer">[] {
    return (this.inbox.get(threadId) ?? []).map(({ senderThreadId, senderServer }) => ({
      senderThreadId, ...(senderServer ? { senderServer } : {}),
    }));
  }

  /** A selected sender's mail answers the wait; any other mail the caller has not seen interrupts it. */
  private takeUndelivered(state: MessageWaitState) {
    const pending = this.inbox.get(state.callerThreadId);
    const index = pending?.findIndex(candidate => state.senderThreadIds.some(id => id === candidate.senderThreadId)) ?? -1;
    if (!pending) return;
    if (index < 0) {
      interrupt(state, pending[0]!);
      return;
    }
    state.received = pending[index]!;
    const remaining = pending.filter((_, candidate) => candidate !== index);
    if (remaining.length) this.inbox.set(state.callerThreadId, remaining);
    else this.inbox.delete(state.callerThreadId);
  }

  async wait(
    input: { waitId: string; callerThreadId: WorkbenchThreadId; senderThreadIds: readonly WorkbenchThreadId[] },
    signal: AbortSignal,
    invocationSignal = signal,
  ): Promise<WorkbenchMessageWaitOutcome> {
    invocationSignal.throwIfAborted();
    signal.throwIfAborted();
    this.lifetime.signal.throwIfAborted();
    if (this.listeners.has(input.waitId)) throw new Error("That message wait is already attached.");
    const waits = this.handoff.waits;
    const state: MessageWaitState = waits.get(input.waitId) ?? {
      callerThreadId: input.callerThreadId, senderThreadIds: input.senderThreadIds, received: null,
    };
    if (state.callerThreadId !== input.callerThreadId) throw new Error("That message wait belongs to another caller.");
    if (!outcome(state)) this.takeUndelivered(state);
    waits.set(input.waitId, state);
    const waitId = input.waitId;
    if (state.cancellation?.signal !== invocationSignal) {
      const previous = state.cancellation;
      if (previous) previous.signal.removeEventListener("abort", previous.listener);
      // A JavaScript closure retains its module context even when it captures only shared data.
      const listener = Map.prototype.delete.bind(waits, waitId);
      invocationSignal.addEventListener("abort", listener, { once: true });
      state.cancellation = { signal: invocationSignal, listener };
    }
    const generationSignal = AbortSignal.any([signal, this.lifetime.signal, invocationSignal]);
    let cancel: (() => void) | undefined;
    try {
      const ready = outcome(state);
      if (ready) return ready;
      return await new Promise<WorkbenchMessageWaitOutcome>((resolve, reject) => {
        cancel = () => { reject(generationSignal.reason); };
        this.listeners.set(waitId, () => {
          const settled = outcome(state);
          if (settled) resolve(settled);
        });
        generationSignal.addEventListener("abort", cancel, { once: true });
        // No await between installing listeners and checking readiness.
        if (generationSignal.aborted) cancel();
        else for (const listener of this.pendingListeners) listener();
      });
    } finally {
      if (cancel) generationSignal.removeEventListener("abort", cancel);
      this.listeners.delete(waitId);
      const reloading = generationSignal.aborted
        && isWorkbenchAgentMcpRuntimeReloadInterruption(generationSignal.reason)
        && !invocationSignal.aborted;
      if (!reloading) {
        state.cancellation.signal.removeEventListener("abort", state.cancellation.listener);
        delete state.cancellation;
        waits.delete(waitId);
      }
    }
  }

  dispose() {
    this.lifetime.abort(createWorkbenchAgentMcpRuntimeReloadInterruption());
    this.listeners.clear();
    this.pendingListeners.clear();
  }
}
