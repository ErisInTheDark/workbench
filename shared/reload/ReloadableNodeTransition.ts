/*
 * Exports:
 * - ReloadableNodeTransitionDeadline: cancellable process-owned old-work grace deadline.
 * - default ReloadableNodeTransition: own one grace budget, generation-fenced phase diagnostics and the reload's timeline line.
 */
import { formatLogDuration, type ProcessLogPort } from "../process/process-log";

export interface ReloadableNodeTransitionDeadline {
  cancel(): void;
  expired: Promise<void>;
}

interface TimelineStep {
  label: string;
  startedAt: number;
  endedAt: number | null;
  forced: boolean;
  phases: { label: string; startedAt: number }[];
}

/** Steps faster than this are left out of the timeline; their reported sub-phases are listed down to the smaller bound. */
const TIMELINE_STEP_MS = 1_000;
const TIMELINE_PHASE_MS = 100;
const TIMELINE_PHASE_LABEL_LIMIT = 60;

const cleanLabel = (value: string, limit: number) => value.replace(/\s+/gu, " ").trim().slice(0, limit);

export default class ReloadableNodeTransition {
  private expired = false;
  private phase = "load graph";
  private phaseOwner: symbol | null = null;
  private finished = false;
  private readonly startedAt: number;
  private readonly timeline: TimelineStep[] = [];

  constructor(
    private readonly deadline: ReloadableNodeTransitionDeadline,
    timeoutMs: number,
    describePending: () => string,
    private readonly log: ProcessLogPort,
    private readonly now: () => number = Date.now,
  ) {
    this.startedAt = now();
    void deadline.expired.then(() => {
      if (this.finished) return;
      this.expired = true;
      let details: string;
      try {
        details = describePending().slice(0, 2_000);
      } catch {
        details = "Old-work diagnostics failed.";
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
    const step = this.begin(phase);
    const waiting = this.timed(step, wait);
    const completed = await Promise.race([
      waiting.then(() => true),
      this.deadline.expired.then(() => false),
    ]);
    if (completed) return;
    step.endedAt ??= this.now();
    step.forced = true;
    this.phaseOwner = null;
    expire();
    void waiting.catch((error: unknown) => {
      this.log({ source: "RELOAD", subject: phase.slice(0, 200), status: "failed", detail: "retired work, after its grace expired", error });
    });
  }

  async step<T>(phase: string, operation: (reportPhase: (phase: string) => void) => Promise<T> | T): Promise<T> {
    return await this.timed(this.begin(phase), operation);
  }

  /** Ends the transition and logs its timeline once: total time, then each slow step with its slow sub-phases. */
  finish({ failed = false }: { failed?: boolean } = {}) {
    if (this.finished) return;
    this.finished = true;
    this.phaseOwner = null;
    this.deadline.cancel();
    const finishedAt = this.now();
    const slow = this.timeline.flatMap((step) => {
      const endedAt = step.endedAt ?? finishedAt;
      if (endedAt - step.startedAt < TIMELINE_STEP_MS) return [];
      const phases = step.phases.flatMap(({ label, startedAt }, index) => {
        const duration = (step.phases[index + 1]?.startedAt ?? endedAt) - startedAt;
        return duration < TIMELINE_PHASE_MS ? [] : [`${label} ${formatLogDuration(duration)}`];
      });
      return [[
        `${step.label} ${formatLogDuration(endedAt - step.startedAt)}`,
        ...step.forced ? ["forced"] : [],
        ...phases.length ? [`[${phases.join(", ")}]`] : [],
      ].join(" ")];
    });
    this.log({
      source: "RELOAD", subject: "timeline", status: failed ? "failed" : "ok", elapsedMs: finishedAt - this.startedAt,
      detail: slow.join("; ") || null,
    });
  }

  private begin(phase: string): TimelineStep {
    const step: TimelineStep = { label: cleanLabel(phase, 200), startedAt: this.now(), endedAt: null, forced: false, phases: [] };
    this.timeline.push(step);
    return step;
  }

  private async timed<T>(step: TimelineStep, operation: (reportPhase: (phase: string) => void) => Promise<T> | T): Promise<T> {
    const owner = Symbol("reload phase");
    this.phase = step.label;
    this.phaseOwner = owner;
    try {
      return await operation((detail) => {
        if (this.finished || this.phaseOwner !== owner) return;
        const label = cleanLabel(detail, 200);
        this.phase = `${step.label}: ${label}`;
        step.phases.push({ label: label.slice(0, TIMELINE_PHASE_LABEL_LIMIT), startedAt: this.now() });
      });
    } catch (error) {
      this.log({ source: "RELOAD", subject: step.label, status: "failed", error });
      throw error;
    } finally {
      step.endedAt ??= this.now();
      if (this.phaseOwner === owner) this.phaseOwner = null;
    }
  }
}
