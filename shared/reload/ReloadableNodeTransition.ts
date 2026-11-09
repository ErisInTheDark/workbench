/*
 * Exports:
 * - ReloadableNodeTransitionDeadline: cancellable process-owned old-work grace deadline.
 * - default ReloadableNodeTransition: own one grace budget and generation-fenced phase diagnostics.
 */
import type { ProcessLogPort } from "../process/process-log";

export interface ReloadableNodeTransitionDeadline {
  cancel(): void;
  expired: Promise<void>;
}

export default class ReloadableNodeTransition {
  private expired = false;
  private phase = "load graph";
  private phaseOwner: symbol | null = null;
  private finished = false;

  constructor(
    private readonly deadline: ReloadableNodeTransitionDeadline,
    timeoutMs: number,
    describePending: () => string,
    private readonly log: ProcessLogPort,
  ) {
    void deadline.expired.then(() => {
      if (this.finished) return;
      this.expired = true;
      let details: string;
      try {
        details = describePending().slice(0, 2_000);
      } catch {
        details = "Pending-work diagnostics failed.";
      }
      this.log({
        source: "RELOAD", subject: this.phase, status: "timeout", elapsedMs: timeoutMs,
        detail: `grace expired; forcing old work to retire. ${details}`,
      });
    }).catch((error: unknown) => {
      this.log({ source: "RELOAD", subject: "grace diagnostics", status: "failed", error });
    });
  }

  async drain(phase: string, wait: () => Promise<void>, expire: () => void) {
    if (this.expired) {
      expire();
      return;
    }
    const waiting = this.step(phase, wait);
    const completed = await Promise.race([
      waiting.then(() => true),
      this.deadline.expired.then(() => false),
    ]);
    if (completed) return;
    this.phaseOwner = null;
    expire();
    void waiting.catch((error: unknown) => {
      this.log({ source: "RELOAD", subject: phase.slice(0, 200), status: "failed", detail: "retired work, after its grace expired", error });
    });
  }

  async step<T>(phase: string, operation: (reportPhase: (phase: string) => void) => Promise<T> | T): Promise<T> {
    const owner = Symbol("reload phase");
    const label = phase.replace(/\s+/gu, " ").slice(0, 200);
    this.phase = label;
    this.phaseOwner = owner;
    try {
      return await operation((detail) => {
        if (this.finished || this.phaseOwner !== owner) return;
        this.phase = `${label}: ${detail.replace(/\s+/gu, " ").trim().slice(0, 200)}`;
      });
    } catch (error) {
      this.log({ source: "RELOAD", subject: label, status: "failed", error });
      throw error;
    } finally {
      if (this.phaseOwner === owner) this.phaseOwner = null;
    }
  }

  finish() {
    this.finished = true;
    this.phaseOwner = null;
    this.deadline.cancel();
  }
}
