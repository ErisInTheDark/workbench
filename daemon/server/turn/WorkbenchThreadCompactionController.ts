/*
 * Exports:
 * - QueuedThreadMessage: one user message waiting behind a compaction.
 * - CompactionQueueDelivery: admit one merged queued message inside the admission its compaction holds.
 * - CompactionQueueHandoff: queued messages a retiring generation hands to the current one.
 * - heldSteerInput: convert message input to held-steer history input with explicit placeholders.
 * - default WorkbenchThreadCompactionController: own canonical compaction admission (the agent's hidden compaction turn runs inside it),
 *   failure and stop settlement and the compaction queue: opened the moment a compaction is requested, in-admission delivery that opens the
 *   fresh session before any triggering hidden turn, messages kept for a questionnaire still awaiting its answer, adoption of admission
 *   holds, generation handoff, stranded-hold retirement, and waiting for a thread's running compaction to settle.
 */
import { randomUUID } from "node:crypto";
import { heldSteerEntryKey } from "workbench-shared/workbench/thread/thread-held-steer-owners";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import type WorkbenchThreadAdmissionController from "../thread/WorkbenchThreadAdmissionController";
import { WorkbenchAdmissionDrainingError, type WorkbenchThreadAdmissionTicket } from "../thread/WorkbenchThreadAdmissionController";
import type { DaemonTranscriptRegistration } from "../daemon-runtime-objects";
import type { WorkbenchThreadMessage } from "workbench-shared/workbench/thread/thread-actions";
import type { WorkbenchMessageContext } from "workbench-shared/workbench/provider/provider-input";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import { isWorkbenchBareResumeInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import { isWorkbenchCompactionStopped } from "./WorkbenchThreadHandoffController";
import {
  WorkbenchThreadIdSchema, WorkbenchTurnIdSchema, type WorkbenchItemId, type WorkbenchThreadId, type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";

type CompactionProvider = {
  threads: Pick<WorkbenchProvider["threads"], "latestTurn">;
};

export type QueuedThreadMessage = Pick<Extract<WorkbenchThreadMessage, { intent: "continue" | "newTurn" }>,
  "clientMessageId" | "input" | "intent" | "context"> & {
  /** The admission hold this message already shows as; the queue's hold adopts it instead of adding a second bubble. */
  heldItemId?: WorkbenchItemId;
  /**
   * How the message waits when its compaction ends while a questionnaire still awaits its answer: a user message as a virtual
   * steer, an agent message whose sender holds as an agent hold. Unmarked messages are delivered even then.
   */
  heldForAnswer?: "steer" | "agentHold";
};

export type CompactionQueueDelivery = (message: QueuedThreadMessage, ticket: WorkbenchThreadAdmissionTicket) => Promise<unknown>;

export interface CompactionQueueHandoff {
  queueId: string;
  messages: QueuedThreadMessage[];
  /** The retiring generation finished native compaction, so the adopter must not compact again for these messages. */
  compacted: boolean;
}

type HeldEntry = Extract<Parameters<DaemonTranscriptRegistration["record"]>[0][number], { kind: "steer" }>;

interface HeldCopy {
  entry: HeldEntry["entry"];
  publicItemId: WorkbenchItemId | undefined;
}

interface QueuedSlot {
  message: QueuedThreadMessage;
  /** The pending held steer once recorded; null while recording or after recording failed. */
  held: HeldCopy | null;
  recording: Promise<void>;
}

/** Messages held for one thread's compaction; delivered as one message under `id` before its admission ends. */
interface CompactionQueue {
  id: string;
  /** The thread's latest turn when the queue opened, read after stranded holds retire; holds wait at it. */
  turnId: Promise<WorkbenchTurnId>;
  slots: QueuedSlot[];
  deliver: CompactionQueueDelivery | null;
  closed: boolean;
  /** Run compaction first; false only for a handed-off queue whose compaction already finished. */
  native: boolean;
}

type CompactionOutcome = "completed" | "failed" | "stopped" | "aborted";

interface HeldMessage {
  message: QueuedThreadMessage;
  copy: HeldCopy;
}

interface QueueRun<T> {
  /** The agent compacts inside its live turn instead of a hidden one; settles when that compaction ends. */
  live?: Promise<void>;
  signal?: AbortSignal;
  /** Runs inside the open compaction's admission before compacting, such as holding a questionnaire; failure fails the compaction. */
  prepare?: () => Promise<void>;
  /**
   * The Workbench admission that triggered compaction (a hidden turn). It runs after the queue opened the fresh session, so a
   * continuation sees that newer input and stands down; senders that must open the session join the queue instead.
   */
  then?: () => Promise<T>;
  adopted?: { handoff: CompactionQueueHandoff; deliver: CompactionQueueDelivery };
}

/** Held steer history stores text elements with explicit placeholders. */
export function heldSteerInput(input: QueuedThreadMessage["input"]): UserInput[] {
  return input.map(part => part.type === "text" ? {
    ...part,
    text_elements: part.text_elements.map(element => ({ byteRange: element.byteRange, placeholder: element.placeholder ?? null })),
  } : part);
}

/** Admission activates the skills the merged input names, so only instruction choices merge here. */
function mergeContexts(messages: readonly QueuedThreadMessage[]): WorkbenchMessageContext | undefined {
  const first = messages[0]?.context;
  const instructionInjections = Object.assign({}, ...messages.map(message => message.context?.instructionInjections ?? {}));
  if (!first && !Object.keys(instructionInjections).length) return undefined;
  const { activatedSkillPaths: _named, ...selection } = first ?? {};
  return {
    ...selection,
    ...(Object.keys(instructionInjections).length ? { instructionInjections } : {}),
  };
}

/**
 * The agent receives everything queued as one message, in send order, under the first message's intent. A bare resume queued
 * beside other messages adds nothing they do not already say.
 */
function mergeQueuedMessages(clientMessageId: string, queued: readonly QueuedThreadMessage[]): QueuedThreadMessage {
  const said = queued.filter(message => !isWorkbenchBareResumeInput(message.input));
  const messages = said.length ? said : queued;
  const context = mergeContexts(messages);
  return {
    clientMessageId,
    intent: messages[0]!.intent,
    input: messages.flatMap(message => message.input),
    ...(context ? { context } : {}),
  };
}

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500);
}

/** A message a failed compaction held names why, and the send that skips compaction. */
function compactionFailedText(failure: unknown) {
  const cause = failure === null ? "" : errorText(failure);
  return `Context compaction failed${cause ? ` (${cause})` : ""}, so this message was not sent. Resend, or send without compacting.`;
}

export default class WorkbenchThreadCompactionController {
  /** Each compacting thread's whole run, from its request until its queue settled. */
  private readonly active = new Map<string, Promise<unknown>>();
  /** Queues this generation owns, from compaction start until their messages are delivered, failed or handed off. */
  private readonly queues = new Map<string, CompactionQueue>();
  private retiring = false;

  constructor(
    private readonly admission: Pick<WorkbenchThreadAdmissionController, "run">,
    private readonly ports: {
      /** Run the agent's hidden compaction turn inside this admission; resolves once the thread moved to a fresh session. */
      compactInTurn(threadId: WorkbenchThreadId, admission: WorkbenchThreadAdmissionTicket): Promise<void>;
      record: DaemonTranscriptRegistration["record"];
      setCompacting?(threadId: string, compacting: boolean): void;
      now(): number;
      log?: ProcessLogPort;
      /** Give queued messages to the current generation's admission; rejects when none can take them. */
      handoff?(threadId: string, handoff: CompactionQueueHandoff): Promise<void>;
      /** Threads holding pending compaction-queue holds attempted before `before`. */
      readStrandedThreadIds?(before: number): Promise<readonly string[]>;
      /**
       * Keep messages marked `heldForAnswer` for a questionnaire that still awaits its answer instead of delivering them; false when
       * none awaits, so they are delivered.
       */
      holdForAnswer?(threadId: string, messages: readonly QueuedThreadMessage[]): Promise<boolean>;
    },
  ) {}

  hasPendingWork() { return this.active.size > 0 || this.queues.size > 0; }

  /** A retiring generation hands its queues to the current one instead of delivering into its own drained admission. */
  beginRuntimeDrain() { this.retiring = true; }

  /** Resolves once the thread's running compaction, if any, has settled its queue, however it ended. */
  async settled(threadId: string) {
    await this.active.get(threadId)?.catch(() => {});
  }

  /**
   * Compaction opens the moment it is requested: from then on the thread shows compacting and messages join its queue, while it
   * waits for admission and runs `prepare` there before compacting.
   */
  compact(threadId: string, provider: CompactionProvider, options: Pick<QueueRun<void>, "prepare"> = {}) {
    return this.exclusive(threadId, () => {
      const queue = this.open(threadId, provider, { native: true });
      return this.inAdmission(threadId, queue, ticket => this.runQueue(threadId, ticket, queue, options));
    });
  }

  /**
   * Queue messages behind a compaction the agent runs inside its live turn, from now until `done` settles, then deliver them to
   * the fresh session; messages wait as held steers like any compaction's.
   */
  compactLive(threadId: string, provider: CompactionProvider, done: Promise<void>) {
    return this.exclusive(threadId, () => {
      const queue = this.open(threadId, provider, { native: true });
      return this.inAdmission(threadId, queue, ticket => this.runQueue(threadId, ticket, queue, { live: done }));
    });
  }

  /** Compact inside the caller's admission, run `then`, and deliver what queued before the admission ends. */
  compactInsideAdmission<T = void>(
    threadId: string,
    provider: CompactionProvider,
    ticket: WorkbenchThreadAdmissionTicket,
    options: QueueRun<T> = {},
  ) {
    return this.exclusive(threadId, () => this.runQueue(
      threadId, ticket, this.open(threadId, provider, { native: true, adopted: options.adopted }), options,
    ));
  }

  /** Deliver a handed-off queue whose compaction already finished, inside the caller's admission. */
  async adopt(
    threadId: string,
    provider: CompactionProvider,
    ticket: WorkbenchThreadAdmissionTicket,
    handoff: CompactionQueueHandoff,
    deliver: CompactionQueueDelivery,
  ) {
    const adopted = { handoff, deliver };
    await this.runQueue(threadId, ticket, this.open(threadId, provider, { native: false, adopted }), { adopted });
  }

  /**
   * Hold a message behind the thread's running compaction as a pending held steer; false when nothing compacts.
   * `deliver` admits the merged queue inside that compaction's admission.
   */
  async enqueue(threadId: string, message: QueuedThreadMessage, deliver: CompactionQueueDelivery) {
    const queue = this.queues.get(threadId);
    if (!queue || queue.closed) return false;
    await this.hold(threadId, queue, message, deliver);
    return true;
  }

  /** Compaction holds nobody in this generation owns become undelivered, so none waits forever. */
  async retireStranded(threadId: string) {
    if (this.queues.has(threadId)) return;
    await this.retireBefore(threadId, this.ports.now());
  }

  /** A starting generation owns no earlier queue, so every compaction hold from before `before` it does not own is stranded. */
  async retireStrandedBefore(before: number) {
    let threadIds: readonly string[];
    try {
      threadIds = await this.ports.readStrandedThreadIds?.(before) ?? [];
    } catch (error) {
      this.ports.log?.({ source: "THREAD", subject: "stranded compaction hold sweep", status: "failed", detail: "thread list", error });
      return;
    }
    for (const threadId of threadIds) {
      if (!this.queues.has(threadId)) await this.retireBefore(threadId, before);
    }
  }

  /** A safety net: failing to write it never blocks the admission that runs it. */
  private async retireBefore(threadId: string, before: number) {
    try {
      await this.ports.record([{
        kind: "abandonedHolds", scope: "compactionQueue",
        threadId: WorkbenchThreadIdSchema.parse(threadId), before, endedAt: before,
      }], { source: "workbench" });
    } catch (error) {
      this.fail(threadId, "stranded hold retirement", error);
    }
  }

  private hold(threadId: string, queue: CompactionQueue, message: QueuedThreadMessage, deliver: CompactionQueueDelivery) {
    queue.deliver ??= deliver;
    const dispatchSequence = queue.slots.length;
    const slot: QueuedSlot = { message, held: null, recording: Promise.resolve() };
    const recording = (async () => {
      const entry: HeldEntry["entry"] = {
        threadId: WorkbenchThreadIdSchema.parse(threadId),
        turnId: await queue.turnId,
        entryKey: heldSteerEntryKey("compaction", message.clientMessageId),
        input: heldSteerInput(message.input),
        status: "pending",
        attemptedAt: this.ports.now(),
        resolvedAt: null,
        requestId: null,
        canonicalItemId: null,
        // Delivery carries the queue's id, so every held copy hides once the merged message lands.
        clientUserMessageId: queue.id,
        dispatchSequence,
        error: null,
      };
      const publicItemId = message.heldItemId;
      await this.ports.record([{ kind: "steer", entry, ...(publicItemId ? { publicItemId } : {}), observedAt: this.ports.now() }], { source: "workbench" });
      slot.held = { entry, publicItemId };
    })();
    slot.recording = recording.catch(() => {});
    queue.slots.push(slot);
    return recording;
  }

  /** One compaction per thread; the operation starts synchronously, so a compaction it opens is open when this returns. */
  private async exclusive<T>(threadId: string, operation: () => Promise<T>) {
    if (this.active.has(threadId)) throw new Error("This thread is already compacting.");
    const run = operation();
    this.active.set(threadId, run);
    try {
      return await run;
    } finally {
      if (this.active.get(threadId) === run) this.active.delete(threadId);
    }
  }

  /**
   * Register the thread's queue at once. Holds wait at the latest turn, read only after stranded holds retire: a handed-off queue's
   * own holds are older than this run, and everything else left pending has no owner.
   */
  private open(
    threadId: string,
    provider: CompactionProvider,
    { native, adopted }: { native: boolean; adopted?: QueueRun<unknown>["adopted"] },
  ): CompactionQueue {
    const before = this.ports.now();
    const turnId = (async () => {
      if (!adopted) await this.retireBefore(threadId, before);
      const turn = await provider.threads.latestTurn(threadId);
      if (!turn) throw new Error("Compaction requires an existing turn.");
      return WorkbenchTurnIdSchema.parse(turn.id);
    })();
    turnId.catch(() => {});
    const queue: CompactionQueue = {
      id: adopted?.handoff.queueId ?? randomUUID(), turnId, slots: [], deliver: null, closed: false, native,
    };
    this.queues.set(threadId, queue);
    for (const message of adopted?.handoff.messages ?? []) void this.hold(threadId, queue, message, adopted!.deliver).catch(() => {});
    if (native) this.ports.setCompacting?.(threadId, true);
    return queue;
  }

  /** Run an open queue in the thread's admission; an admission that never ran still settles the queue. */
  private async inAdmission<T>(
    threadId: string,
    queue: CompactionQueue,
    run: (ticket: WorkbenchThreadAdmissionTicket) => Promise<T>,
  ) {
    try {
      return await this.admission.run(threadId, run);
    } catch (error) {
      if (!queue.closed) await this.close(threadId, queue, this.outcomeOf(error), null, error);
      throw error;
    }
  }

  private async runQueue<T>(
    threadId: string,
    ticket: WorkbenchThreadAdmissionTicket,
    queue: CompactionQueue,
    options: QueueRun<T>,
  ): Promise<T | undefined> {
    const { signal } = options;
    let outcome: CompactionOutcome = "failed";
    let failure: unknown = null;
    try {
      signal?.throwIfAborted();
      await queue.turnId;
      signal?.throwIfAborted();
      await options.prepare?.();
      signal?.throwIfAborted();
      if (options.live) await options.live;
      else if (queue.native) await this.ports.compactInTurn(WorkbenchThreadIdSchema.parse(threadId), ticket);
      signal?.throwIfAborted();
      outcome = "completed";
    } catch (error) {
      failure = error;
      outcome = this.outcomeOf(error, signal);
    }
    await this.close(threadId, queue, outcome, ticket, failure);
    if (failure) throw failure;
    return options.then ? await options.then() : undefined;
  }

  private outcomeOf(error: unknown, signal?: AbortSignal): CompactionOutcome {
    if (isWorkbenchCompactionStopped(error)) return "stopped";
    return signal?.aborted || this.retiring || error instanceof WorkbenchAdmissionDrainingError ? "aborted" : "failed";
  }

  private async close(
    threadId: string,
    queue: CompactionQueue,
    outcome: CompactionOutcome,
    ticket: WorkbenchThreadAdmissionTicket | null,
    failure: unknown = null,
  ) {
    queue.closed = true;
    if (queue.native) this.ports.setCompacting?.(threadId, false);
    try {
      await this.settle(threadId, queue, outcome, ticket, failure);
    } finally {
      if (this.queues.get(threadId) === queue) this.queues.delete(threadId);
    }
  }

  /**
   * Completed compaction delivers the queue in its own admission, except what a questionnaire still awaiting its answer keeps;
   * failure leaves it undelivered, naming why; a stop leaves it undelivered without error, so agent messages resend later; retirement
   * hands it off.
   */
  private async settle(
    threadId: string,
    queue: CompactionQueue,
    outcome: CompactionOutcome,
    ticket: WorkbenchThreadAdmissionTicket | null,
    compactionFailure: unknown,
  ) {
    await Promise.all(queue.slots.map(slot => slot.recording));
    const lost = queue.slots.filter(slot => !slot.held).length;
    if (lost) {
      this.ports.log?.({
        source: "THREAD", subject: `${threadId} compaction queue`, status: "refused", detail: `${lost} queued message(s) could not be held`,
      });
    }
    let held: HeldMessage[] = queue.slots.flatMap(slot => slot.held ? [{ message: slot.message, copy: slot.held }] : []);
    if (!held.length) return;
    if (outcome === "failed") {
      await this.resolveHeld(threadId, held.map(({ copy }) => copy), "failed", compactionFailedText(compactionFailure));
      return;
    }
    if (outcome === "stopped") {
      await this.resolveHeld(threadId, held.map(({ copy }) => copy), "interrupted", null);
      return;
    }
    if (outcome === "completed" && ticket && !this.retiring) {
      held = await this.keepForAnswer(threadId, held);
      if (!held.length) return;
      const entries = held.map(({ copy }) => copy);
      let failure: unknown = null;
      try {
        if (!queue.deliver) throw new Error("Queued message delivery is unavailable.");
        await queue.deliver(mergeQueuedMessages(queue.id, held.map(({ message }) => message)), ticket);
      } catch (error) {
        failure = error;
      }
      if (!failure) {
        await this.resolveHeld(threadId, entries, "dismissed", null);
        return;
      }
      if (!(failure instanceof WorkbenchAdmissionDrainingError) && !this.retiring) {
        await this.resolveHeld(threadId, entries, "failed", errorText(failure) || "Message delivery failed.");
        return;
      }
    }
    this.handOff(threadId, held.map(({ copy }) => copy), {
      queueId: queue.id, messages: held.map(({ message }) => message), compacted: outcome === "completed",
    });
  }

  /**
   * Only its answer may continue a thread whose questionnaire still waits, so marked messages wait for it instead of starting a
   * turn that would drop it. A kept message showing as its own bubble moved to its new owner; the other copies hide. Returns what
   * is still to be delivered.
   */
  private async keepForAnswer(threadId: string, held: HeldMessage[]) {
    const marked = held.filter(({ message }) => message.heldForAnswer);
    if (!marked.length || !this.ports.holdForAnswer) return held;
    try {
      if (!await this.ports.holdForAnswer(threadId, marked.map(({ message }) => message))) return held;
    } catch (error) {
      await this.resolveHeld(threadId, marked.map(({ copy }) => copy), "failed", errorText(error) || "Message delivery failed.");
      return held.filter(({ message }) => !message.heldForAnswer);
    }
    await this.resolveHeld(threadId, marked.flatMap(({ copy }) => copy.publicItemId ? [] : [copy]), "dismissed", null);
    return held.filter(({ message }) => !message.heldForAnswer);
  }

  /** The current generation adopts the queue; only when nothing can is it left undelivered for resend. */
  private handOff(threadId: string, entries: readonly HeldCopy[], handoff: CompactionQueueHandoff) {
    const adopted = this.ports.handoff?.(threadId, handoff)
      ?? Promise.reject(new Error("No current admission can adopt this compaction queue."));
    void adopted.catch(async (error: unknown) => {
      this.fail(threadId, "queue handoff to current generation", error);
      await this.resolveHeld(threadId, entries, "interrupted", null);
    });
  }

  private async resolveHeld(
    threadId: string,
    entries: readonly HeldCopy[],
    status: "dismissed" | "failed" | "interrupted",
    error: string | null,
  ) {
    if (!entries.length) return;
    const now = this.ports.now();
    try {
      await this.ports.record(entries.map(({ entry, publicItemId }) => ({
        kind: "steer" as const,
        entry: { ...entry, status, resolvedAt: now, error: status === "failed" ? error : null },
        ...(publicItemId ? { publicItemId } : {}),
        observedAt: now,
      })), { source: "workbench" });
    } catch (recordError) {
      // The queue is released after settlement, so the thread's next admission retires holds this left pending.
      this.fail(threadId, `queue ${status} record`, recordError);
    }
  }

  private fail(threadId: string, step: string, error: unknown) {
    this.ports.log?.({ source: "THREAD", subject: `${threadId} compaction ${step}`, status: "failed", error });
  }
}
