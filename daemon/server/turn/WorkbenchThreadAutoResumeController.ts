/*
 * Exports:
 * - AutoResumeThread: the saved facts one auto resume decision reads.
 * - countEndedAlike: how many of a thread's latest turns in a row ended this way.
 * - default WorkbenchThreadAutoResumeController: own when threads auto resume: attribute failed turns to usage limits by the provider's
 *   word or the cap of the quota the thread's model spends (reporting each such failure, so its subagents stop), wait for that quota, spread resumes out, re-gate that quota's threads when
 *   one fails on the limit again; record each provider-stated usage-limit reset durably for its provider, independent of whether auto resume stays armed,
 *   clearing a provider's on account change and a thread's once a current quota read shows its quota open again (`limitedProvider`);
 *   resume failures the provider calls transient once it is reachable again; and apply the user's
 *   settings, except to attended-only providers' threads, which resume themselves only past a usage limit, and threads listening for MCP events,
 *   which otherwise always resume and compact. The thread's lifecycle is the durable arm,
 *   so this only holds timing, rebuilt each generation.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchHarness } from "workbench-shared/types";
import { WorkbenchThreadIdSchema, type WorkbenchThreadId, type WorkbenchTurnId } from "workbench-shared/workbench/identity";
import { WorkbenchAccountLimits, WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import type { WorkbenchProviderObservation } from "workbench-shared/workbench/provider/provider-observation";
import { attendedOnlyProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import type { ThreadAutoCompactAction, ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import { ThreadAutoResumeRules, type ThreadAutoResumeSettings } from "workbench-shared/workbench/settings/thread-auto-resume";
import {
  getWorkbenchAutoResumeCause, getWorkbenchLifecycleTurnId, type WorkbenchAutoResumeArm, type WorkbenchLifecycleEvent,
  type WorkbenchThreadLifecycle,
} from "workbench-shared/workbench/thread/thread-state";

export interface AutoResumeThread {
  harness: WorkbenchHarness;
  threadId: WorkbenchThreadId;
  lifecycle: WorkbenchThreadLifecycle;
}

type Cause = NonNullable<ReturnType<typeof getWorkbenchAutoResumeCause>>;
type TurnCompleted = Extract<WorkbenchLifecycleEvent, { kind: "turnCompleted" }>;

/**
 * The quota a thread's turns spend: its provider, narrowed by the model's provider where one provider fronts several,
 * and by the model allowances its model spends.
 */
interface QuotaSource {
  model: string | null;
  key: string;
}

interface Tracked {
  harness: WorkbenchHarness;
  threadId: WorkbenchThreadId;
  source: QuotaSource;
  dueAt: number;
}

/** Outlasts the split-second interrupted lifecycle inside a stop or refresh. */
const INTERRUPTED_GRACE_MS = 15_000;
/** Provider reset times are window boundaries; give them a moment to take effect. */
const RESET_GRACE_MS = 30_000;
const RESUME_SPACING_MS = 15_000;
const RETRY_BASE_MS = 300_000;
const RETRY_MAX_MS = 3_600_000;
/** Providers already retried inside a transiently failed turn, so the first look follows shortly. */
const TRANSIENT_GRACE_MS = 15_000;
/** Asking whether a provider is reachable spends no turn, so an unreachable one is asked often. */
const REACHABILITY_INTERVAL_MS = 30_000;
/** A reachable provider failing again is likely a real outage: later resumes back off. */
const TRANSIENT_RETRY_BASE_MS = 60_000;
const TRANSIENT_RETRY_MAX_MS = 480_000;
/** Timers run late across OS sleep, so a wait never trusts one long timer. */
const MAX_TIMER_MS = 300_000;
/** How many latest turns in a row may end this way, the original turn included, before auto resume stops trying. */
const GIVE_UP_AFTER: Record<Cause, number> = { usageLimit: 7, interrupted: 4, transient: 6 };
const LISTENING_SETTINGS: ThreadAutoResumeSettings = Object.freeze({ enabled: true, expiredCache: "compact" });

/** The first look follows the failure shortly; each later failure in a row waits twice as long, up to a cap. */
function transientDelay(attempts: number) {
  return attempts <= 1 ? TRANSIENT_GRACE_MS : Math.min(TRANSIENT_RETRY_BASE_MS * 2 ** (attempts - 2), TRANSIENT_RETRY_MAX_MS);
}

export function countEndedAlike(statuses: readonly string[], status: "failed" | "interrupted") {
  const last = statuses.findLastIndex(candidate => candidate !== status);
  return statuses.length - 1 - last;
}

export default class WorkbenchThreadAutoResumeController {
  private readonly tracked = new Map<WorkbenchThreadId, Tracked>();
  /** No resume on this quota source before `at`: one failed on the limit, so its peers would too. `known` when a provider stated it. */
  private readonly gates = new Map<string, { at: number; known: boolean }>();
  private readonly lastResumeAt = new Map<WorkbenchHarness, number>();
  private readonly schedule: (callback: () => void, delayMs: number) => unknown;
  private readonly cancel: (timer: unknown) => void;
  private timer: unknown = null;
  private passing = false;
  private passAgain = false;
  private retired = false;

  constructor(private readonly ports: {
    readSettings(): Promise<ThreadAutoResumeSettings>;
    /** Whether the thread holds MCP event subscriptions, which makes it unattended by design. */
    listening(threadId: WorkbenchThreadId): boolean;
    listThreads(): Promise<AutoResumeThread[]>;
    readThread(threadId: WorkbenchThreadId): Promise<AutoResumeThread | null>;
    /** Null when the provider cannot say right now. */
    readLimits(harness: WorkbenchHarness): Promise<WorkbenchAccountLimits | null>;
    /** The model the thread's applied settings run, which a resume keeps; null when unknown. */
    readModel(thread: AutoResumeThread): Promise<string | null>;
    /** Whether the provider can reach its service now; null when it cannot tell. */
    reachable(harness: WorkbenchHarness): Promise<boolean | null>;
    /** Every turn's status, oldest first. */
    readTurnStatuses(threadId: WorkbenchThreadId): Promise<readonly string[]>;
    /** The thread's turn failed on a usage limit, whether or not it will resume; its subagents stop with it. */
    outOfUsage(thread: AutoResumeThread): void;
    /** Saves what this failed turn's resume waits for, or null to leave it a plain thread error. */
    setResume(thread: AutoResumeThread, turnId: WorkbenchTurnId, resume: WorkbenchAutoResumeArm | null): Promise<void>;
    /** Records a reset time the provider stated for the thread's provider, independently of whether auto resume stays armed. */
    recordUsageLimit(thread: AutoResumeThread, limitedUntil: number): Promise<void>;
    /** A different account on this provider may have quota: no thread stays limited on it. */
    clearUsageLimits(harness: WorkbenchHarness): Promise<void>;
    /** The provider whose recorded reset the thread still waits out, or null. */
    readUsageLimit(threadId: string): Promise<WorkbenchHarness | null>;
    /** The thread's quota on this provider is open again: it no longer waits on it. */
    clearThreadUsageLimit(threadId: string, harness: WorkbenchHarness): Promise<void>;
    /** Whether this thread's cache will have expired by then, going by its size and activity now. */
    cacheExpiredBy(threadId: WorkbenchThreadId, at: number): Promise<boolean>;
    /** Starts the resume; `onFailed` means it never ran, `onHeld` that a due compaction left it for the user. Throws only when not scheduled. */
    resume(thread: AutoResumeThread, turnId: WorkbenchTurnId, outcome: {
      whenCompactionDue: (cause: ThreadAutoCompactCause) => ThreadAutoCompactAction;
      onHeld: () => Promise<void>;
      onFailed: () => void;
    }): Promise<void>;
    schedule?: (callback: () => void, delayMs: number) => unknown;
    cancel?: (timer: unknown) => void;
    now(): number;
    log: ProcessLogPort;
  }) {
    this.schedule = ports.schedule ?? ((callback, delayMs) => {
      const timer = setTimeout(callback, delayMs);
      timer.unref?.();
      return timer;
    });
    this.cancel = ports.cancel ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  /** Armed threads keep an unattended daemon awake, because nothing else would wake it to resume them. */
  hasPendingWork() { return this.tracked.size > 0; }

  /** Pick up threads armed before this generation, including overdue ones. */
  async start() {
    const now = this.ports.now();
    for (const thread of await this.ports.listThreads()) {
      if (this.retired) return;
      const cause = getWorkbenchAutoResumeCause(thread.lifecycle);
      if (!cause || this.tracked.has(thread.threadId)) continue;
      const source = await this.source(thread);
      if (this.retired || this.tracked.has(thread.threadId)) continue;
      const dueAt = cause === "interrupted" ? now + INTERRUPTED_GRACE_MS
        : cause === "transient" ? now + TRANSIENT_GRACE_MS
        : (this.resumeAt(thread) ?? now) + RESET_GRACE_MS;
      this.track(thread, source, dueAt);
    }
    this.kick();
  }

  /** A provider's turn ended: arm the thread if it ended in a way auto resume continues. */
  observe(facts: WorkbenchProviderObservation) {
    const event = facts.lifecycle?.event;
    if (!facts.lifecycle || event?.kind !== "turnCompleted" || event.status === "completed" || this.retired) return;
    const { threadId } = facts.lifecycle;
    void this.arm(threadId, event).catch(error => this.warn(threadId, error));
  }

  /** A different account may have quota: whatever waits on this provider looks again now. */
  accountChanged(harness: WorkbenchHarness) {
    for (const key of [...this.gates.keys()]) if (key.startsWith(`${harness}\0`)) this.gates.delete(key);
    const now = this.ports.now();
    for (const tracked of this.tracked.values()) if (tracked.harness === harness) tracked.dueAt = now;
    void this.ports.clearUsageLimits(harness).catch(error => {
      this.ports.log({ source: "THREAD", subject: `${harness} usage limits clear`, status: "failed", error });
    });
    this.kick();
  }

  /**
   * The provider the thread waits out a recorded reset on. Quota opening early, such as extra usage turned on, ends the
   * wait for this thread once a current read shows it; a read that cannot say keeps it.
   */
  async limitedProvider(threadId: string): Promise<WorkbenchHarness | null> {
    const harness = await this.ports.readUsageLimit(threadId);
    if (!harness) return null;
    const thread = await this.ports.readThread(WorkbenchThreadIdSchema.parse(threadId)).catch(() => null);
    if (!thread) return harness;
    const model = await this.ports.readModel({ ...thread, harness }).catch(() => null);
    const selected = await this.selected(harness, model).catch(() => null);
    if (!selected || WorkbenchAccountLimits.usageCap(selected, { model })) return harness;
    await this.ports.clearThreadUsageLimit(threadId, harness);
    return null;
  }

  dispose() {
    this.retired = true;
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    this.tracked.clear();
  }

  /**
   * An attended-only provider's turns start only for someone present: its threads resume themselves only past a usage limit, by
   * the user's settings, and the inbox starts that resume only when it carries the user's held messages. A listening thread
   * otherwise waits on events, not on its user, so it always resumes and compacts whatever the user's settings say.
   */
  private settingsFor(
    { threadId, harness }: Pick<AutoResumeThread, "threadId" | "harness">, settings: ThreadAutoResumeSettings, cause: Cause,
  ): ThreadAutoResumeSettings {
    if (attendedOnlyProviderKeys.has(harness)) return cause === "usageLimit" ? settings : { ...settings, enabled: false };
    return this.ports.listening(threadId) ? LISTENING_SETTINGS : settings;
  }

  private resumeAt({ lifecycle }: AutoResumeThread) {
    return "resumeAt" in lifecycle ? lifecycle.resumeAt ?? null : null;
  }

  private track(thread: AutoResumeThread, source: QuotaSource, dueAt: number) {
    this.tracked.set(thread.threadId, { harness: thread.harness, threadId: thread.threadId, source, dueAt });
  }

  private async selected(harness: WorkbenchHarness, model: string | null) {
    const limits = await this.ports.readLimits(harness);
    return limits && WorkbenchAccountLimits.select(limits, { model });
  }

  private async source(thread: AutoResumeThread): Promise<QuotaSource> {
    const model = await this.ports.readModel(thread).catch(() => null);
    const windows = (await this.selected(thread.harness, model).catch(() => null))?.rateLimits.windows ?? [];
    const allowances = windows.flatMap(window => window.models && WorkbenchRateLimitWindow.spentBy(window, model) ? [window.models] : []);
    return { model, key: [thread.harness, WorkbenchAccountLimits.modelProvider(model) ?? "", ...allowances.sort()].join("\0") };
  }

  /** The cap of the quota this source spends, if its provider can say. */
  private async usageCap(harness: WorkbenchHarness, source: QuotaSource) {
    const selected = await this.selected(harness, source.model);
    return selected ? WorkbenchAccountLimits.usageCap(selected, { model: source.model }) : null;
  }

  /** Attributes the ended turn, reports a usage limit whatever the settings say, then arms the thread if they let it resume. */
  private async arm(threadId: WorkbenchThreadId, event: TurnCompleted) {
    const { turnId, usageLimit: signal } = event;
    const thread = await this.ports.readThread(threadId);
    // A held question keeps its lifecycle through a turn's end, so that thread never reads as armed or failed here.
    if (!thread || getWorkbenchLifecycleTurnId(thread.lifecycle) !== turnId) return;
    const readSettings = async (cause: Cause) => this.settingsFor(thread, await this.ports.readSettings(), cause);
    const source = await this.source(thread);
    if (event.status === "interrupted") {
      if (!(await readSettings("interrupted")).enabled || getWorkbenchAutoResumeCause(thread.lifecycle) !== "interrupted") return;
      this.track(thread, source, this.ports.now() + INTERRUPTED_GRACE_MS);
      this.kick();
      return;
    }
    if (thread.lifecycle.kind !== "needsAttention" || thread.lifecycle.reason !== "providerFailed") return;
    if (!signal && event.transient) {
      if (!(await readSettings("transient")).enabled) return;
      const attempts = await this.attempts(threadId, "failed");
      if (attempts >= GIVE_UP_AFTER.transient) return;
      await this.ports.setResume(thread, turnId, "whenReachable");
      if (this.retired) return;
      this.track(thread, source, this.ports.now() + transientDelay(attempts));
      this.kick();
      return;
    }
    const cap = signal?.resumeAt ? null : await this.usageCap(thread.harness, source);
    if (!signal && !cap) return;
    this.ports.outOfUsage(thread);
    const settings = await readSettings("usageLimit");
    const attempts = await this.attempts(threadId, "failed");
    const now = this.ports.now();
    const stated = signal?.resumeAt ?? cap?.resumeAt ?? null;
    const resumeAt = stated ?? now + Math.min(RETRY_BASE_MS * 2 ** Math.max(0, attempts - 1), RETRY_MAX_MS);
    if (stated !== null) await this.ports.recordUsageLimit(thread, stated);
    if (!settings.enabled || attempts >= GIVE_UP_AFTER.usageLimit) return;
    this.gate(source, resumeAt, stated !== null);
    // Waiting for its user after the reset, this thread must never promise a time it will not keep.
    if (settings.expiredCache === "wait" && await this.ports.cacheExpiredBy(threadId, resumeAt + RESET_GRACE_MS)) return;
    await this.ports.setResume(thread, turnId, resumeAt);
    if (this.retired) return;
    this.track(thread, source, resumeAt + RESET_GRACE_MS);
    this.kick();
  }

  private async attempts(threadId: WorkbenchThreadId, status: "failed" | "interrupted") {
    return countEndedAlike(await this.ports.readTurnStatuses(threadId), status);
  }

  private gate(source: QuotaSource, at: number, known: boolean) {
    const current = this.gates.get(source.key);
    if (!current || at > current.at) this.gates.set(source.key, { at, known });
    else if (at === current.at && known) current.known = true;
  }

  /** Run a pass now, or straight after the running one; one timer and one pass ever run. */
  private kick() {
    if (this.retired) return;
    if (this.passing) { this.passAgain = true; return; }
    if (this.timer !== null) this.cancel(this.timer);
    this.timer = null;
    this.passing = true;
    let failed = false;
    void this.pass().catch(error => {
      failed = true;
      this.ports.log({ source: "THREAD", subject: "auto resume pass", status: "failed", error });
    }).finally(() => {
      this.passing = false;
      if (this.passAgain) { this.passAgain = false; this.kick(); } else this.scheduleNext(failed ? RESUME_SPACING_MS : 0);
    });
  }

  private earliest(tracked: Tracked) {
    return Math.max(tracked.dueAt, (this.gates.get(tracked.source.key)?.at ?? -Infinity) + RESET_GRACE_MS, (this.lastResumeAt.get(tracked.harness) ?? -Infinity) + RESUME_SPACING_MS);
  }

  private scheduleNext(minimumDelayMs: number) {
    if (this.retired || !this.tracked.size) return;
    const next = Math.min(...[...this.tracked.values()].map(tracked => this.earliest(tracked)));
    this.timer = this.schedule(() => { this.timer = null; this.kick(); }, Math.max(minimumDelayMs, Math.min(next - this.ports.now(), MAX_TIMER_MS)));
  }

  private async pass() {
    const shared = await this.ports.readSettings();
    const reachability = new Map<WorkbenchHarness, Promise<boolean | null>>();
    for (const tracked of [...this.tracked.values()].sort((left, right) => left.dueAt - right.dueAt)) {
      if (this.retired) return;
      const thread = await this.ports.readThread(tracked.threadId);
      const cause = thread && getWorkbenchAutoResumeCause(thread.lifecycle);
      const turnId = thread && getWorkbenchLifecycleTurnId(thread.lifecycle);
      if (!thread || !cause || !turnId) { this.tracked.delete(tracked.threadId); continue; }
      const settings = this.settingsFor(tracked, shared, cause);
      // A peer failed on the limit after this was scheduled, so this thread's saved time was too early.
      const resumeAt = this.resumeAt(thread);
      const gate = this.gates.get(tracked.source.key);
      if (cause === "usageLimit" && gate !== undefined && resumeAt !== null && resumeAt < gate.at) {
        if (gate.known) await this.ports.recordUsageLimit(thread, gate.at);
        await this.ports.setResume(thread, turnId, gate.at);
      }
      if (!settings.enabled) {
        this.tracked.delete(tracked.threadId);
        if (cause !== "interrupted") await this.ports.setResume(thread, turnId, null);
        continue;
      }
      if (this.earliest(tracked) > this.ports.now()) continue;
      if (cause === "interrupted" && await this.attempts(tracked.threadId, "interrupted") >= GIVE_UP_AFTER.interrupted) {
        this.tracked.delete(tracked.threadId);
        continue;
      }
      if (cause === "usageLimit" && await this.moveToLaterReset(thread, turnId, tracked)) continue;
      if (cause === "transient" && await this.stillUnreachable(tracked, reachability)) continue;
      this.tracked.delete(tracked.threadId);
      this.lastResumeAt.set(tracked.harness, this.ports.now());
      await this.ports.resume(thread, turnId, {
        whenCompactionDue: dueCause => ThreadAutoResumeRules.whenCompactionDue(settings, dueCause),
        // Its promise can no longer hold; an interrupted thread promised nothing and is asked again next generation.
        onHeld: async () => { if (cause !== "interrupted") await this.ports.setResume(thread, turnId, null); },
        onFailed: () => {
          // A compaction or admission failure: the lifecycle still arms this thread, so only the timing moves.
          if (this.retired) return;
          this.track(thread, tracked.source, this.ports.now() + RETRY_BASE_MS);
          this.kick();
        },
      });
    }
  }

  /** Quota is the last word before spending a turn: still capped with a later reset means keep waiting. */
  private async moveToLaterReset(thread: AutoResumeThread, turnId: WorkbenchTurnId, tracked: Tracked) {
    const reset = (await this.usageCap(thread.harness, tracked.source))?.resumeAt;
    if (!reset || reset <= this.ports.now()) return false;
    await this.ports.recordUsageLimit(thread, reset);
    await this.ports.setResume(thread, turnId, reset);
    tracked.dueAt = reset + RESET_GRACE_MS;
    this.gate(tracked.source, reset, true);
    return true;
  }

  /** Spending a turn on an unreachable provider would only fail it again, so look again later; one look per provider per pass. */
  private async stillUnreachable(tracked: Tracked, reachability: Map<WorkbenchHarness, Promise<boolean | null>>) {
    let probe = reachability.get(tracked.harness);
    if (!probe) {
      probe = this.ports.reachable(tracked.harness).catch((error: unknown) => {
        this.ports.log({ source: "THREAD", subject: `${tracked.harness} auto resume reachability`, status: "failed", error });
        return null;
      });
      reachability.set(tracked.harness, probe);
    }
    if (await probe !== false) return false;
    tracked.dueAt = this.ports.now() + REACHABILITY_INTERVAL_MS;
    return true;
  }

  private warn(threadId: string, error: unknown) {
    this.ports.log({ source: "THREAD", subject: `${threadId} auto resume`, status: "failed", error });
  }
}
