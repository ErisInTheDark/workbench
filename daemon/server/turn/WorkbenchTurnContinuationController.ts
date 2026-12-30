/*
 * Exports:
 * - WorkbenchTurnContinuationTarget: one thread turn a hidden continuation follows.
 * - WorkbenchTurnContinuationOptions: lifecycle reads, interruption, the inbox hidden turns enter by, restart notice and failure ports.
 * - WorkbenchTurnAutoResume: what one auto resume sends, and its outcome callbacks.
 * - default WorkbenchTurnContinuationController: start hidden Workbench turns for every provider, waking agents whose turn ended unfinished (never again after a nudged turn that only talked), refreshing live turns on request (holding the refreshed turn's end until its resume carries the work) and carrying out auto resumes; a stop cancels them. Tells a turn its provider resumed itself after a restart what happened.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { ProjectId, WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import type { WorkbenchProviderThreads } from "workbench-shared/workbench/provider/provider-thread";
import {
  createWorkbenchThreadRecoveryId, createWorkbenchThreadRecoveryInput, createWorkbenchUnfinishedTurnInput, isWorkbenchUnfinishedTurnInput,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { getWorkbenchAutoResumeCause, getWorkbenchLifecycleTurnId, type WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import type WorkbenchTurnRecoveryController from "../WorkbenchTurnRecoveryController";
import type { WorkbenchProviderHiddenTurn } from "../providers/WorkbenchProviderHandle";
import type WorkbenchThreadInbox from "../thread/WorkbenchThreadInbox";
import type { ThreadAutoCompactAction, ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import type WorkbenchHeldTurnEnds from "./WorkbenchHeldTurnEnds";

export interface WorkbenchTurnContinuationTarget {
  threadId: WorkbenchThreadId;
  turnId: WorkbenchTurnId;
}

export interface WorkbenchTurnContinuationOptions {
  coordinator: Pick<WorkbenchTurnRecoveryController, "schedule" | "shouldContinue">;
  /** A refreshed turn's end waits until its resume carries the work, and applies when none does. */
  heldEnds: Pick<WorkbenchHeldTurnEnds, "stopping" | "settle">;
  /** Canonical lifecycle and owning project; null when the thread is unknown. */
  readLifecycle(harness: WorkbenchHarness, threadId: WorkbenchThreadId): Promise<{
    projectId: ProjectId; lifecycle: WorkbenchThreadLifecycle;
  } | null>;
  /** A stored turn's items; throws when the transcript cannot be read. */
  readTurnItems(harness: WorkbenchHarness, threadId: WorkbenchThreadId, turnId: WorkbenchTurnId): Promise<ThreadItem[]>;
  interrupt(harness: WorkbenchHarness, threadId: WorkbenchThreadId): Promise<void>;
  inbox: Pick<WorkbenchThreadInbox, "workbenchTurn">;
  reportFailed(projectId: ProjectId, harness: WorkbenchHarness, threadId: WorkbenchThreadId): Promise<unknown>;
  /** Tell a turn its provider resumed itself after a restart what happened, steering the running turn. */
  tellResumedAfterRestart(harness: WorkbenchHarness, target: WorkbenchTurnContinuationTarget): Promise<void>;
  log: ProcessLogPort;
}

export interface WorkbenchTurnAutoResume {
  /** Undelivered user steers when there are any; the bare resume otherwise. */
  input?: WorkbenchProviderHiddenTurn["input"];
  whenCompactionDue: (cause: ThreadAutoCompactCause) => ThreadAutoCompactAction;
  onStarted: () => Promise<void>;
  /** A due compaction left the thread for its user: nothing compacted, nothing started. */
  onHeld: () => Promise<void>;
  /** The thread stays armed: its lifecycle still says why it stopped, so nothing is reported as failed. */
  onFailed: () => void;
}

const MESSAGE_ITEMS = new Set<ThreadItem["type"]>(["userMessage", "agentMessage", "reasoning", "plan"]);

/**
 * A nudged turn that only talked changed nothing, so nudging it again would loop: a provider answering every turn with the
 * same refusal or error text would otherwise be prompted forever.
 */
function isIdleNudge(items: readonly ThreadItem[]) {
  const input = items.find(item => item.type === "userMessage");
  return input?.type === "userMessage" && isWorkbenchUnfinishedTurnInput(input.content)
    && items.every(item => MESSAGE_ITEMS.has(item.type));
}

type ProviderTurnFacts = Pick<WorkbenchProviderThreads, "latestTurn" | "isTurnLive">;

interface HiddenTurnTask {
  abort: () => void;
  /** Set once the in-lane check passed and the provider is admitting the turn; settles with the task. */
  admitting: Promise<void> | null;
}

export default class WorkbenchTurnContinuationController {
  private readonly generation = new AbortController();
  private readonly tasks = new Map<WorkbenchThreadId, Set<HiddenTurnTask>>();

  constructor(private readonly options: WorkbenchTurnContinuationOptions) {}

  /**
   * A stop wins against hidden turns: pending ones never pass their in-lane check, and one the provider is
   * already admitting is awaited so the caller's interruption reaches the turn it starts.
   */
  async cancel(threadId: WorkbenchThreadId) {
    const admitting: Promise<void>[] = [];
    for (const task of this.tasks.get(threadId) ?? []) {
      task.abort();
      if (task.admitting) admitting.push(task.admitting);
    }
    await Promise.allSettled(admitting);
  }

  /** React to a settled lifecycle observation; continuation itself runs later on the recovery coordinator. */
  observe(harness: WorkbenchHarness, facts: WorkbenchProviderObservation, lifecycle: WorkbenchThreadLifecycle | null) {
    const resumed = facts.resumedAfterRestart;
    if (resumed && !this.generation.signal.aborted) {
      void this.options.tellResumedAfterRestart(harness, resumed).catch((error: unknown) => {
        this.options.log({ source: "THREAD", subject: `${resumed.threadId} provider restart notice`, status: "failed", detail: harness, error });
      });
    }
    const event = facts.lifecycle?.event;
    if (!facts.lifecycle || event?.kind !== "turnCompleted" || event.status !== "completed") return;
    if (this.generation.signal.aborted || !this.options.coordinator.shouldContinue(lifecycle)) return;
    const target = { threadId: facts.lifecycle.threadId, turnId: event.turnId };
    try {
      this.schedule("unfinished-turn continuation", harness, target, async (signal, threads) => {
        const current = await this.options.readLifecycle(harness, target.threadId);
        // A newer user message, stop or completion moved the thread on while this waited.
        if (signal.aborted || !current || !this.options.coordinator.shouldContinue(current.lifecycle)) return false;
        // Runtime liveness can lag the completion that scheduled this; the stored turn reopening or a newer turn cannot.
        const latest = await threads.latestTurn(target.threadId);
        if (latest?.status !== "completed" || latest.id !== target.turnId) return false;
        return !isIdleNudge(await this.options.readTurnItems(harness, target.threadId, target.turnId));
      }, { id: `unfinished:${target.turnId}`, input: createWorkbenchUnfinishedTurnInput() });
    } catch (error) {
      // Draining for reload: the thread stays in needs attention, where manual recovery remains available.
      this.options.log({ source: "THREAD", subject: `${target.threadId} unfinished-turn continuation`, status: "skipped", detail: harness, error });
    }
  }

  /** Interrupt the live turn, then resume it in a fresh turn carrying current instructions and tools. Throws only when not scheduled. */
  refresh(harness: WorkbenchHarness, target: WorkbenchTurnContinuationTarget) {
    let resumedByNewerTurn = false;
    this.schedule("thread refresh", harness, target, async (signal, threads) => {
      const current = await this.options.readLifecycle(harness, target.threadId);
      if (signal.aborted || !current || current.lifecycle.kind === "stopped") return false;
      const latest = await threads.latestTurn(target.threadId);
      // A message admitted after the interruption already resumed the agent.
      resumedByNewerTurn = latest?.id !== target.turnId;
      if (resumedByNewerTurn) return false;
      if (await threads.isTurnLive(target.threadId, target.turnId)) throw new Error(`Interrupted turn ${target.turnId} did not stop.`);
      return true;
    }, { id: `refresh:${target.turnId}`, input: createWorkbenchThreadRecoveryInput() }, () => resumedByNewerTurn);
  }

  /**
   * Continue a thread auto resume armed. Re-checked in the lane: the lifecycle is the arm, so a held question, stop
   * or newer user turn ends it; a newer ended turn that left it armed is the resume's own due compaction. Throws only when not scheduled.
   */
  autoResume(harness: WorkbenchHarness, target: WorkbenchTurnContinuationTarget, resume: WorkbenchTurnAutoResume) {
    this.schedule("auto resume", harness, target, async (signal, threads) => {
      const current = await this.options.readLifecycle(harness, target.threadId);
      if (signal.aborted || !current || !getWorkbenchAutoResumeCause(current.lifecycle)
        || getWorkbenchLifecycleTurnId(current.lifecycle) !== target.turnId) return false;
      // A turn admitted before its lifecycle publish landed is still live.
      const latest = await threads.latestTurn(target.threadId);
      return latest !== null && !await threads.isTurnLive(target.threadId, latest.id);
    }, {
      id: `auto-resume:${target.turnId}`, input: resume.input ?? createWorkbenchThreadRecoveryInput(),
      // Held user messages are the user's own input, which even an attended-only provider takes.
      ...resume.input ? { userInput: true as const } : {},
      whenCompactionDue: resume.whenCompactionDue, onStarted: resume.onStarted, onHeld: resume.onHeld, onFailed: resume.onFailed,
    });
  }

  dispose() {
    this.generation.abort(new Error("Turn continuation generation was retired."));
  }

  private schedule(
    label: string,
    harness: WorkbenchHarness,
    target: WorkbenchTurnContinuationTarget,
    isCurrent: (signal: AbortSignal, threads: ProviderTurnFacts) => Promise<boolean>,
    turn: { id: string; input: WorkbenchProviderHiddenTurn["input"]; userInput?: true } & Partial<Omit<WorkbenchTurnAutoResume, "input">>,
    /** Interrupt the turn first, holding its end; true from this once a newer turn carries the work instead. */
    interruptFirst: (() => boolean) | null = null,
  ) {
    const abort = new AbortController();
    const signal = AbortSignal.any([this.generation.signal, abort.signal]);
    const settled = Promise.withResolvers<void>();
    const task: HiddenTurnTask = { abort: () => abort.abort(), admitting: null };
    const tasks = this.tasks.get(target.threadId) ?? new Set();
    tasks.add(task);
    this.tasks.set(target.threadId, tasks);
    const release = () => {
      tasks.delete(task);
      if (!tasks.size && this.tasks.get(target.threadId) === tasks) this.tasks.delete(target.threadId);
      settled.resolve();
    };
    // A task aborted before admitting may never run, so nothing else would release it.
    signal.addEventListener("abort", () => { if (!task.admitting) release(); }, { once: true });
    try {
      this.options.coordinator.schedule(`${label} ${harness}:${target.threadId}`, signal, task.abort, async () => {
        let carried = false;
        try {
          if (interruptFirst) {
            this.options.heldEnds.stopping(target.threadId, target.turnId);
            await this.options.interrupt(harness, target.threadId);
          }
          if (signal.aborted) return;
          const admitted = await this.options.inbox.workbenchTurn(target.threadId, {
            clientMessageId: createWorkbenchThreadRecoveryId(turn.id), input: turn.input,
            isCurrent: async threads => {
              const current = !signal.aborted && await isCurrent(signal, threads) && !signal.aborted;
              if (current) task.admitting = settled.promise;
              return current;
            },
          }, {
            ...turn.whenCompactionDue ? { whenDue: turn.whenCompactionDue } : {},
            ...turn.userInput ? { userInput: true as const } : {},
          });
          carried = admitted === "started" || (admitted === "superseded" && interruptFirst?.() === true);
          if (admitted === "started") await turn.onStarted?.();
          if (admitted === "held") await turn.onHeld?.();
        } catch (error) {
          if (signal.aborted) return;
          this.options.log({ source: "THREAD", subject: `${target.threadId} ${label}`, status: "failed", detail: harness, error });
          if (turn.onFailed) { turn.onFailed(); return; }
          const current = await this.options.readLifecycle(harness, target.threadId);
          if (current) await this.options.reportFailed(current.projectId, harness, target.threadId);
        } finally {
          if (interruptFirst) this.options.heldEnds.settle(target.threadId, target.turnId, carried);
          release();
        }
      });
    } catch (error) {
      release();
      throw error;
    }
  }
}
