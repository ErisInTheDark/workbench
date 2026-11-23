/*
 * Exports:
 * - WorkbenchAdmissionHold: what one received user message or questionnaire answer shows as until it is routed.
 * - default WorkbenchInputAdmissionController: own admission holds: record each before any routing work, route each thread's
 *   admissions in receipt order, and settle the hold a route leaves admission-owned (delivered, failed or interrupted by a reload).
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import {
  WorkbenchItemIdSchema, type WorkbenchItemId, type WorkbenchThreadId, type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";
import type { UserInput } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { DaemonTranscriptRegistration } from "../daemon-runtime-objects";

export interface WorkbenchAdmissionHold {
  threadId: WorkbenchThreadId;
  /** The thread's latest turn when received; the hold waits at the thread's tail. */
  turnId: WorkbenchTurnId;
  entryKey: string;
  /** What the delivered message carries, so the delivered copy replaces the hold. */
  clientId: string;
  input: UserInput[];
}

type SettledStatus = "dismissed" | "failed" | "interrupted";

function errorText(error: unknown) {
  return (error instanceof Error ? error.message : String(error)).slice(0, 500) || "Delivery failed.";
}

export default class WorkbenchInputAdmissionController {
  private readonly chains = new Map<string, Promise<void>>();

  constructor(private readonly ports: {
    record: DaemonTranscriptRegistration["record"];
    readHeldSteers(threadId: string): Promise<readonly WorkbenchSteerHistoryEntry[]>;
    now(): number;
    log: ProcessLogPort;
  }) {}

  hasPendingWork() { return this.chains.size > 0; }

  /**
   * Record the hold, then route it after every earlier admission on its thread. Resolves with the hold's item id as soon as the
   * hold is durable; `route` receives that id so the owner it reaches can adopt the hold instead of adding another.
   */
  async admit(hold: WorkbenchAdmissionHold, route: (heldItemId: WorkbenchItemId) => Promise<void>) {
    const now = this.ports.now();
    await this.ports.record([{
      kind: "steer",
      entry: {
        threadId: hold.threadId, turnId: hold.turnId, entryKey: hold.entryKey, input: hold.input,
        status: "pending", attemptedAt: now, resolvedAt: null, requestId: null, canonicalItemId: null,
        clientUserMessageId: hold.clientId, dispatchSequence: null, error: null,
      },
      observedAt: now,
    }], { source: "workbench" });
    // The transcript admits the hold's item identity; owners adopt the hold by it.
    const recorded = (await this.ports.readHeldSteers(hold.threadId)).find(entry => entry.entryKey === hold.entryKey)?.itemId;
    if (!recorded) throw new Error("The message could not be held for delivery.");
    const itemId = WorkbenchItemIdSchema.parse(recorded);
    const previous = this.chains.get(hold.threadId) ?? Promise.resolve();
    const run = previous.then(() => this.route(hold, itemId, route));
    this.chains.set(hold.threadId, run);
    void run.then(() => {
      if (this.chains.get(hold.threadId) === run) this.chains.delete(hold.threadId);
    });
    return itemId;
  }

  /** Resolves once every admission the thread received so far has been routed. */
  async settled(threadId: string) {
    await this.chains.get(threadId);
  }

  private async route(hold: WorkbenchAdmissionHold, itemId: WorkbenchItemId, route: (heldItemId: WorkbenchItemId) => Promise<void>) {
    let status: SettledStatus = "dismissed";
    let error: string | null = null;
    try {
      await route(itemId);
    } catch (cause) {
      // A retiring generation refuses new routing by this name; the user resends, or auto resume carries it.
      status = cause instanceof Error && cause.name === "WorkbenchAdmissionDrainingError" ? "interrupted" : "failed";
      error = errorText(cause);
      this.ports.log({ source: "THREAD", subject: `${hold.threadId} admission route`, status: "failed", error: cause });
    }
    try {
      await this.settle(hold, itemId, status, error);
    } catch (cause) {
      this.ports.log({ source: "THREAD", subject: `${hold.threadId} admission settle`, status: "failed", error: cause });
    }
  }

  /** Only a hold still under its admission key is this controller's: an owner that adopted it settles it itself. */
  private async settle(hold: WorkbenchAdmissionHold, itemId: WorkbenchItemId, status: SettledStatus, error: string | null) {
    const current = (await this.ports.readHeldSteers(hold.threadId)).find(entry => entry.itemId === itemId);
    if (!current || current.status !== "pending" || current.entryKey !== hold.entryKey) return;
    const now = this.ports.now();
    await this.ports.record([{
      kind: "steer",
      entry: {
        ...current, threadId: hold.threadId, turnId: hold.turnId, status, resolvedAt: now,
        error: status === "failed" ? error : null,
      },
      publicItemId: itemId,
      observedAt: now,
    }], { source: "workbench" });
  }
}
