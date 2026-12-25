/*
 * Exports:
 * - ThreadAutoCompactEvidence: the thread's provider, canonical activity and current-context measurement.
 * - ThreadAutoCompactTarget: observed thread identity for status publication.
 * - ThreadAutoCompactRuntime: latest turn, status and liveness a decision weighs.
 * - AutoCompactAdmissionOptions/AutoCompactDueError: a send's compaction policy and expectation, and the bounce when it expected none.
 * - AutoCompactRunOptions: one admission's policy, held lane ticket, pre-admission answer that skips compaction and delivery,
 *   per-cause choice, hold run instead of compacting a due thread, and the queued message a compacting admission becomes instead.
 * - QueuedMessageDelivery: admit one message directly, or inside the admission whose ticket it carries.
 * - default WorkbenchThreadAutoCompactController: own observed eligibility and its cause (singly or from batched facts; size, idle,
 *   stale-prefix or provider-switch due; skipped sends still switch) and
 *   compact-before-message policy, including held questionnaire answers, user and agent messages that head or join a compaction's queue,
 *   queues handed over by a retiring generation, bouncing sends that expected no compaction, and holding messages whose sender holds
 *   rather than compacts; also decides, exactly and publishing it, the cause a badge-less send bounces on, and whether a thread's
 *   provider cache is cold, for compaction's route and auto resume.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import {
  ThreadAutoCompactRules, type ThreadAutoCompactAction, type ThreadAutoCompactAssessment,
  type ThreadAutoCompactCause, type ThreadAutoCompactSettings,
} from "workbench-shared/workbench/settings/thread-auto-compact";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import type { WorkbenchHarness } from "workbench-shared/types";
import type {
  WorkbenchThreadMessageResult, WorkbenchThreadMessageSubmitResult,
} from "workbench-shared/workbench/thread/thread-actions";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import type WorkbenchThreadAdmissionController from "../thread/WorkbenchThreadAdmissionController";
import { WorkbenchAdmissionDrainingError, type WorkbenchThreadAdmissionTicket } from "../thread/WorkbenchThreadAdmissionController";
import type WorkbenchThreadCompactionController from "./WorkbenchThreadCompactionController";
import type { CompactionQueueHandoff, QueuedThreadMessage } from "./WorkbenchThreadCompactionController";
import { hasThreadActiveFlag, isThreadStatusActive } from "workbench-shared/workbench/thread/thread-runtime-state";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";

export interface ThreadAutoCompactEvidence {
  /** Picks the provider's rules; a provider without rules never compacts. */
  harness: WorkbenchHarness;
  /** The provider the thread's next-turn selection runs on; another one than `harness` stages a switch. */
  nextHarness: WorkbenchHarness | null;
  activityAt: number;
  contextTokens: number | null;
}

export interface ThreadAutoCompactTarget {
  harness: WorkbenchHarness;
  threadId: string;
}

export interface ThreadAutoCompactRuntime {
  latestTurn: Pick<Turn, "id"> | null;
  status: string;
  turnLive: boolean;
}

/** Facts a caller already holds, so a decision needs no port reads. */
interface ThreadAutoCompactFacts {
  settings: ThreadAutoCompactSettings;
  evidence: ThreadAutoCompactEvidence | null;
  runtime: ThreadAutoCompactRuntime;
}

interface ThreadAutoCompactDecision {
  /** When this answer next changes without anything else happening. */
  changesAt: number | null;
  /** Why the thread compacts now; null when it does not. */
  cause: ThreadAutoCompactCause | null;
}

interface ObservedThread {
  revision: number;
  target: ThreadAutoCompactTarget;
  timer: unknown;
  /** Undefined until first decided. */
  cause: ThreadAutoCompactCause | null | undefined;
}

export interface AutoCompactAdmissionOptions {
  skipAutoCompact?: boolean;
  /** What the sender showed; false bounces a send that is due to compact. Absent compacts without asking, as agents do. */
  expectAutoCompact?: boolean;
}

/**
 * One admission's options: its compaction policy, the lane ticket it already holds, `whenDue` choosing by cause, and `hold`,
 * which a held thread runs inside the admission instead of compacting, returning what it returns. Without `whenDue`, `hold` holds every cause.
 * `queueWhenDue` makes a compacting admission join the compaction's queue as its first message, so it opens the fresh session together
 * with everything queued after it; the sender gets `queued` at once. `beforeAdmission` runs inside the lane before compaction is
 * decided; a non-null result answers the sender and skips compaction, delivery and refresh.
 */
export type AutoCompactRunOptions<T> = AutoCompactAdmissionOptions & {
  admission?: WorkbenchThreadAdmissionTicket;
  beforeAdmission?: () => Promise<T | null>;
  whenDue?: (cause: ThreadAutoCompactCause) => ThreadAutoCompactAction;
  hold?: () => Promise<T>;
  queueWhenDue?: {
    message: QueuedThreadMessage;
    deliver: QueuedMessageDelivery;
    queued: T;
    /** Asked inside the admission: true when the admission itself will hold the message, so it compacts and admits instead. */
    heldInstead?: () => Promise<boolean>;
  };
  mark?: (phase: string) => void;
};

/** A send expected no compaction but one is due; nothing was delivered, and the thread now reports it will compact. */
export class AutoCompactDueError extends Error {
  constructor() {
    super("Context compaction is due before this message; nothing was sent.");
    this.name = "AutoCompactDueError";
  }
}

export type QueuedMessageDelivery = (
  message: QueuedThreadMessage,
  options: { skipAutoCompact?: boolean; admission?: WorkbenchThreadAdmissionTicket },
) => Promise<WorkbenchThreadMessageResult>;

type AdmissionProvider = { threads: Pick<WorkbenchProvider["threads"], "read" | "latestTurn" | "isTurnLive"> };

export default class WorkbenchThreadAutoCompactController {
  private readonly lifetime = new AbortController();
  private readonly observed = new Map<string, ObservedThread>();
  private readonly refreshes = new Set<Promise<ThreadAutoCompactCause | null>>();
  private readonly schedule: (callback: () => void, delayMs: number) => unknown;
  private readonly cancel: (timer: unknown) => void;
  hasPendingWork() { return this.refreshes.size > 0; }
  constructor(
    private readonly admission: Pick<WorkbenchThreadAdmissionController, "run" | "admits">,
    private readonly compaction: Pick<WorkbenchThreadCompactionController, "compactInsideAdmission" | "enqueue" | "adopt" | "retireStranded">,
    private readonly ports: {
    readSettings(): Promise<ThreadAutoCompactSettings>;
    readEvidence(threadId: string): Promise<ThreadAutoCompactEvidence | null>;
    readRuntime(target: ThreadAutoCompactTarget): Promise<ThreadAutoCompactRuntime>;
    publish(target: ThreadAutoCompactTarget, cause: ThreadAutoCompactCause | null): void;
    /** Exact: rebuilds when needed. Only sends pay for it. Absent: prefixes are never stale. */
    prefixStale?(threadId: string): Promise<boolean>;
    /** What the last exact check found; observation reads only this. */
    knownPrefixStale?(threadId: string): boolean;
    schedule?: (callback: () => void, delayMs: number) => unknown;
    cancel?: (timer: unknown) => void;
    now(): number;
    log: ProcessLogPort;
  }) {
    this.schedule = ports.schedule ?? ((callback, delayMs) => setTimeout(callback, delayMs));
    this.cancel = ports.cancel ?? (timer => clearTimeout(timer as ReturnType<typeof setTimeout>));
  }

  async observe(target: ThreadAutoCompactTarget) {
    return await this.observeWith(target);
  }

  /** Observe many threads from facts the caller already read: one settings read, no per-thread port reads. */
  async observeMany(entries: ReadonlyArray<{ target: ThreadAutoCompactTarget; evidence: ThreadAutoCompactEvidence | null; runtime: ThreadAutoCompactRuntime }>) {
    this.lifetime.signal.throwIfAborted();
    if (!entries.length) return new Map<string, ThreadAutoCompactCause | null>();
    const settings = await this.ports.readSettings();
    return new Map(await Promise.all(entries.map(async ({ evidence, runtime, target }) => (
      [target.threadId, await this.observeWith(target, { evidence, runtime, settings })] as const
    ))));
  }

  private async observeWith(target: ThreadAutoCompactTarget, facts?: ThreadAutoCompactFacts) {
    this.lifetime.signal.throwIfAborted();
    const current = this.observed.get(target.threadId);
    const observed = current ?? {
      revision: 0,
      target,
      timer: null,
      cause: undefined,
    };
    observed.target = target;
    this.observed.set(target.threadId, observed);
    try {
      return await this.trackRefresh(observed, undefined, facts);
    } catch (error) {
      if (this.lifetime.signal.aborted) throw error;
      this.warn(target.threadId, error);
      return null;
    }
  }

  /** Whether this thread's cache will have expired by `at`, going by its size and activity now. */
  async cacheExpiredBy(threadId: string, at: number) {
    const [settings, evidence] = await Promise.all([this.ports.readSettings(), this.ports.readEvidence(threadId)]);
    if (!evidence) return false;
    const providerKey = installedProviderKeys.find(key => key === evidence.harness);
    return ThreadAutoCompactRules.assess(providerKey ? settings[providerKey] : undefined, evidence, at)?.cause === "noCache";
  }

  /** Whether replaying this thread now would miss the provider's cache; pays for an exact prefix check. */
  async cacheCold(threadId: string) {
    const [settings, evidence] = await Promise.all([this.ports.readSettings(), this.ports.readEvidence(threadId)]);
    if (!evidence) return false;
    const providerKey = installedProviderKeys.find(key => key === evidence.harness);
    const rules = providerKey ? settings[providerKey] : undefined;
    const now = this.ports.now();
    if (ThreadAutoCompactRules.cacheCold(rules, evidence.activityAt, now)) return true;
    return ThreadAutoCompactRules.cacheCold(rules, evidence.activityAt, now, await this.ports.prefixStale?.(threadId) ?? false);
  }

  async refreshObserved(threadIds?: readonly string[]) {
    const selected = threadIds
      ? [...new Set(threadIds)].flatMap(threadId => {
          const observed = this.observed.get(threadId);
          return observed ? [observed] : [];
        })
      : [...this.observed.values()];
    await Promise.all(selected.map(async observed => {
      try {
        await this.trackRefresh(observed);
      } catch (error) {
        if (!this.lifetime.signal.aborted) this.warn(observed.target.threadId, error);
      }
    }));
  }

  /**
   * The thread's message admission. A ticket admits inside the lane its holder already owns: a compaction queue's
   * delivery would otherwise wait on its own compaction.
   */
  async run<T>(
    threadId: string,
    provider: AdmissionProvider,
    admit: (ticket: WorkbenchThreadAdmissionTicket) => Promise<T>,
    options: AutoCompactRunOptions<T> = {},
  ): Promise<T> {
    this.lifetime.signal.throwIfAborted();
    if (options.admission) {
      if (!this.admission.admits(threadId, options.admission)) {
        throw new Error("This admission ticket no longer holds the thread's message admission.");
      }
      return await admit(options.admission);
    }
    const mark = options.mark ?? (() => {});
    // A queued sender is answered while its compaction still holds the lane.
    const answered = Promise.withResolvers<T>();
    const lane = this.admission.run(threadId, async ticket => {
      mark("admission");
      const signal = this.lifetime.signal;
      signal.throwIfAborted();
      await this.compaction.retireStranded(threadId);
      const preempted = await options.beforeAdmission?.() ?? null;
      if (preempted !== null) {
        answered.resolve(preempted);
        return;
      }
      // Choosing by cause needs the exact answer even when the thread is already due for size; a skipping send only asks about switches.
      const cause = (await this.decide(threadId, provider, undefined, options.whenDue ? "always" : "unlessDue", options.skipAutoCompact)).cause;
      mark("decision");
      const action = !cause ? "admit" : options.whenDue?.(cause) ?? (options.hold ? "hold" : "compact");
      if (action === "hold" || (action === "compact" && options.expectAutoCompact === false)) {
        await this.refreshAfterAdmission(threadId, provider);
        if (options.hold) {
          answered.resolve(await options.hold());
          return;
        }
        throw new AutoCompactDueError();
      }
      if (action === "compact" && options.queueWhenDue && !await options.queueWhenDue.heldInstead?.()) {
        const { message, deliver, queued } = options.queueWhenDue;
        const compacting = this.compaction.compactInsideAdmission(threadId, provider, ticket, { signal });
        if (!await this.compaction.enqueue(threadId, message, (merged, queueTicket) => deliver(merged, { admission: queueTicket }))) {
          throw new Error("The compaction queue closed before the message could join it.");
        }
        answered.resolve(queued);
        await compacting;
      } else {
        answered.resolve(action === "compact"
          ? await this.compaction.compactInsideAdmission(threadId, provider, ticket, {
            signal, then: async () => { signal.throwIfAborted(); return await admit(ticket); },
          }) as T
          : await admit(ticket));
      }
      await this.refreshAfterAdmission(threadId, provider);
    });
    // After a queued answer, the queue settles its own messages: delivered by another generation, or left undelivered.
    void lane.catch(error => {
      answered.reject(error);
      if (!this.lifetime.signal.aborted && !(error instanceof WorkbenchAdmissionDrainingError)) this.warn(threadId, error, "admission");
    });
    return await answered.promise;
  }

  /** Join the thread's running compaction queue, releasing the sender at once; false when nothing compacts. */
  async queueBehindCompaction(threadId: string, message: QueuedThreadMessage, deliver: QueuedMessageDelivery) {
    this.lifetime.signal.throwIfAborted();
    return await this.compaction.enqueue(threadId, message, (merged, ticket) => deliver(merged, { admission: ticket }));
  }

  /**
   * A user message joins a running compaction's queue, or starts a due compaction as that queue's first message;
   * either way the sender is released at once while compaction keeps admission. Otherwise the admission that decided delivers it.
   */
  async submit(
    threadId: string,
    provider: AdmissionProvider,
    message: QueuedThreadMessage,
    deliver: QueuedMessageDelivery,
    options: AutoCompactAdmissionOptions & { mark?: (phase: string) => void; beforeAdmission?: () => Promise<WorkbenchThreadMessageSubmitResult | null> } = {},
  ): Promise<WorkbenchThreadMessageSubmitResult> {
    this.lifetime.signal.throwIfAborted();
    const joinedQueue = await this.queueBehindCompaction(threadId, message, deliver);
    options.mark?.("compaction-queue");
    if (joinedQueue) return { kind: "queued" };
    try {
      return await this.run<WorkbenchThreadMessageSubmitResult>(threadId, provider, ticket => deliver(message, { admission: ticket }), {
        ...(options.skipAutoCompact ? { skipAutoCompact: true } : {}),
        ...(options.expectAutoCompact !== undefined ? { expectAutoCompact: options.expectAutoCompact } : {}),
        ...(options.mark ? { mark: options.mark } : {}),
        ...(options.beforeAdmission ? { beforeAdmission: options.beforeAdmission } : {}),
        queueWhenDue: { message, deliver, queued: { kind: "queued" } },
      });
    } catch (error) {
      if (error instanceof AutoCompactDueError) return { kind: "autoCompactDue" };
      throw error;
    }
  }

  /**
   * The cause a send that showed no compaction bounces on: decided exactly now, as its admission would, and published so the
   * thread shows it; null when none is due.
   */
  async bounceCause(threadId: string) {
    this.lifetime.signal.throwIfAborted();
    const { cause } = await this.decide(threadId, undefined, undefined, "unlessDue");
    const observed = this.observed.get(threadId);
    if (cause && observed && observed.cause !== cause) {
      await this.trackRefresh(observed).catch(error => {
        if (!this.lifetime.signal.aborted) this.warn(threadId, error);
      });
    }
    return cause;
  }

  /**
   * A retiring generation's queue, always under its original queue id: it joins a running compaction, or in one
   * admission compacts first when still due and then is delivered.
   */
  async adopt(threadId: string, provider: AdmissionProvider, handoff: CompactionQueueHandoff, deliver: QueuedMessageDelivery) {
    this.lifetime.signal.throwIfAborted();
    const deliverQueued = (merged: QueuedThreadMessage, ticket: WorkbenchThreadAdmissionTicket) => deliver(merged, { admission: ticket });
    const waiting = [...handoff.messages];
    while (waiting.length && await this.compaction.enqueue(threadId, waiting[0]!, deliverQueued)) waiting.shift();
    if (!waiting.length) return;
    const remaining = { ...handoff, messages: waiting };
    await this.admission.run(threadId, async ticket => {
      const signal = this.lifetime.signal;
      signal.throwIfAborted();
      if (!remaining.compacted && (await this.decide(threadId, provider, undefined, "unlessDue")).cause) {
        // The adopted queue settles its own holds even when compaction fails, so the handoff itself succeeded.
        await this.compaction.compactInsideAdmission(threadId, provider, ticket, {
          signal, adopted: { handoff: remaining, deliver: deliverQueued },
        }).catch(error => { this.warn(threadId, error, "adopted queue compaction"); });
      } else {
        await this.compaction.adopt(threadId, provider, ticket, remaining, deliverQueued);
      }
      await this.refreshAfterAdmission(threadId, provider);
    });
  }

  beginRuntimeDrain() {
    if (!this.lifetime.signal.aborted) this.lifetime.abort(new WorkbenchAdmissionDrainingError("Auto-compaction admission"));
    for (const observed of this.observed.values()) this.clearTimer(observed);
    this.observed.clear();
  }
  async dispose() {
    this.beginRuntimeDrain();
    await Promise.allSettled(this.refreshes);
  }

  private async decide(
    threadId: string,
    provider?: { threads: Pick<WorkbenchProvider["threads"], "read" | "latestTurn" | "isTurnLive"> },
    facts?: ThreadAutoCompactFacts,
    /** When to pay for an exact prefix check; otherwise only what the last one found counts. */
    exactPrefix: "never" | "unlessDue" | "always" = "never",
    /** The sender skips compaction: only a cause it may not skip counts, and the provider's rules are never read. */
    skipping = false,
  ): Promise<ThreadAutoCompactDecision> {
    const signal = this.lifetime.signal;
    signal.throwIfAborted();
    const evidence = facts ? facts.evidence : await this.ports.readEvidence(threadId);
    signal.throwIfAborted();
    if (!evidence) return { changesAt: null, cause: null };
    const { cause, changesAt } = evidence.nextHarness && evidence.nextHarness !== evidence.harness ? { cause: "providerSwitch" as const, changesAt: null }
      : skipping ? { cause: null, changesAt: null }
        : await this.assess(threadId, facts?.settings ?? await this.ports.readSettings(), evidence, exactPrefix);
    if (!cause) return { changesAt, cause: null };
    // A thread not yet observed reads its runtime on the provider its evidence names.
    const target = this.observed.get(threadId)?.target ?? { harness: evidence.harness, threadId };
    const runtime = facts ? facts.runtime : provider
      ? await this.readProviderRuntime(threadId, provider)
      : await this.ports.readRuntime(target);
    signal.throwIfAborted();
    // A held questionnaire keeps the thread waiting on input after its turn ended; only a live turn blocks compaction.
    const settled = !isThreadStatusActive(runtime.status) || hasThreadActiveFlag(runtime.status, "waitingOnUserInput");
    return { changesAt, cause: runtime.latestTurn && settled && !runtime.turnLive ? cause : null };
  }

  /** The provider's rules decide; a prefix that changed since the last build misses the cache just like an expired one. */
  private async assess(
    threadId: string,
    settings: ThreadAutoCompactSettings,
    evidence: ThreadAutoCompactEvidence,
    exactPrefix: "never" | "unlessDue" | "always",
  ): Promise<ThreadAutoCompactAssessment> {
    const providerKey = installedProviderKeys.find(key => key === evidence.harness);
    const rules = providerKey ? settings[providerKey] : undefined;
    const assessed = ThreadAutoCompactRules.assess(rules, evidence, this.ports.now());
    if (!assessed) return { cause: null, changesAt: null };
    const stale = assessed.changesAt !== null
      && (exactPrefix === "always" || (exactPrefix === "unlessDue" && !assessed.cause)
        ? await this.ports.prefixStale?.(threadId) ?? false
        : this.ports.knownPrefixStale?.(threadId) ?? false);
    this.lifetime.signal.throwIfAborted();
    return stale ? ThreadAutoCompactRules.assess(rules, evidence, this.ports.now(), true)! : assessed;
  }

  private async refreshAfterAdmission(
    threadId: string,
    provider: { threads: Pick<WorkbenchProvider["threads"], "read" | "latestTurn" | "isTurnLive"> },
  ) {
    const observed = this.observed.get(threadId);
    if (!observed) return;
    try {
      await this.refresh(observed, provider);
    } catch (error) {
      if (!this.lifetime.signal.aborted) this.warn(threadId, error);
    }
  }

  private async readProviderRuntime(
    threadId: string,
    provider: { threads: Pick<WorkbenchProvider["threads"], "read" | "latestTurn" | "isTurnLive"> },
  ): Promise<ThreadAutoCompactRuntime> {
    const thread = await provider.threads.read(threadId);
    const latestTurn = await provider.threads.latestTurn(threadId);
    const turnLive = latestTurn ? await provider.threads.isTurnLive(threadId, latestTurn.id) : false;
    return { latestTurn, status: thread.status, turnLive };
  }

  private async refresh(
    observed: ObservedThread,
    provider?: { threads: Pick<WorkbenchProvider["threads"], "read" | "latestTurn" | "isTurnLive"> },
    facts?: ThreadAutoCompactFacts,
  ) {
    this.clearTimer(observed);
    const revision = ++observed.revision;
    const decision = await this.decide(observed.target.threadId, provider, facts);
    if (this.lifetime.signal.aborted || this.observed.get(observed.target.threadId) !== observed
      || observed.revision !== revision) return observed.cause ?? null;
    const previous = observed.cause;
    observed.cause = decision.cause;
    if (previous !== undefined && previous !== decision.cause) {
      this.ports.publish(observed.target, decision.cause);
    }
    if (decision.changesAt !== null && decision.changesAt > this.ports.now()) {
      let timer: unknown;
      timer = this.schedule(() => {
        if (observed.timer !== timer) return;
        observed.timer = null;
        void this.trackRefresh(observed).catch(error => {
          if (!this.lifetime.signal.aborted) this.warn(observed.target.threadId, error);
        });
      }, decision.changesAt - this.ports.now());
      observed.timer = timer;
    }
    return decision.cause;
  }

  private trackRefresh(
    observed: ObservedThread,
    provider?: { threads: Pick<WorkbenchProvider["threads"], "read" | "latestTurn" | "isTurnLive"> },
    facts?: ThreadAutoCompactFacts,
  ) {
    const refresh = this.refresh(observed, provider, facts);
    this.refreshes.add(refresh);
    void refresh.then(
      () => { this.refreshes.delete(refresh); },
      () => { this.refreshes.delete(refresh); },
    );
    return refresh;
  }

  private clearTimer(observed: ObservedThread) {
    if (observed.timer === null) return;
    this.cancel(observed.timer);
    observed.timer = null;
  }

  private warn(threadId: string, error: unknown, action: "status refresh" | "admission" | "adopted queue compaction" = "status refresh") {
    this.ports.log({ source: "THREAD", subject: `${threadId} auto-compact ${action}`, status: "failed", error });
  }
}
