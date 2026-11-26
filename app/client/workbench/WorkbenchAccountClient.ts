/*
 * Exports:
 * - WorkbenchAccountSnapshot: immutable provider model and rate-limit cache projection.
 * - WorkbenchRateLimitObservation: one provider's daemon-owned limits observation.
 * - WorkbenchAccountClientOptions: provider account transport and diagnostic ports.
 * - WorkbenchModelReadSupersededError: expected retirement of an obsolete model read.
 * - default WorkbenchAccountClient: own model caches and watched providers' daemon-pushed limits by harness, every named
 *   source kept so each view selects the one its model spends.
 */
import type {
  WorkbenchHarness,
  WorkbenchListModelsOptions,
  WorkbenchModelOption,
} from "workbench-shared/types";
import type {
  WorkbenchAccountLimits,
  WorkbenchRateLimitSnapshot,
  WorkbenchRateLimitWindow,
} from "workbench-shared/workbench/provider/provider-account";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";

export interface WorkbenchAccountSnapshot {
  modelsByHarness: ReadonlyMap<WorkbenchHarness, readonly WorkbenchModelOption[]>;
  rateLimitsByHarness: ReadonlyMap<WorkbenchHarness, WorkbenchAccountLimits | null>;
}

/** One provider's daemon-owned limits observation; `changed` fires on every new fact. */
export type WorkbenchRateLimitObservation = {
  getSnapshot(): { failure: string | null; limits: WorkbenchAccountLimits | null };
  release(): void;
};

type RateLimitWatch = { observation: WorkbenchRateLimitObservation | null; failure: string | null };

export interface WorkbenchAccountClientOptions {
  listModels: (harness: WorkbenchHarness, options: WorkbenchListModelsOptions) => Promise<WorkbenchModelOption[]>;
  now?: () => number;
  reportError?: (message: string) => void;
  observeRateLimits: (harness: WorkbenchHarness, changed: () => void) => WorkbenchRateLimitObservation;
}

export class WorkbenchModelReadSupersededError extends Error {
  constructor() {
    super("Model read was superseded by a newer source state.");
    this.name = "WorkbenchModelReadSupersededError";
  }
}

/**
 * More is left than before only after quota returned: the shown reset (a refilling window's next refill) passed, or a
 * nearly spent window moved on to a later reset.
 */
function windowRolledOver(previous: WorkbenchRateLimitWindow, next: WorkbenchRateLimitWindow, now: number) {
  if (previous.resetsAt !== null && previous.resetsAt <= now) return true;
  return previous.resetsAt !== null && next.resetsAt !== null && next.resetsAt > previous.resetsAt && previous.usedPercent >= 99;
}

/** Whether any window shows more left than the shown snapshot without its quota having returned. */
function isRegressive(previous: WorkbenchRateLimitSnapshot, next: WorkbenchRateLimitSnapshot, now: number) {
  return next.windows.some((window) => {
    const shown = previous.windows.find(({ key }) => key === window.key);
    return shown !== undefined && shown.durationMins === window.durationMins
      && window.usedPercent < shown.usedPercent && !windowRolledOver(shown, window, now);
  });
}

/**
 * A read can land after a newer one and show more quota than is left. Each source keeps its shown snapshot against
 * such a read; another account, or quota that returned, always replaces it.
 */
function acceptLimits(previous: WorkbenchAccountLimits | null, next: WorkbenchAccountLimits, now: number): WorkbenchAccountLimits {
  if (!previous) return next;
  return {
    ...next,
    sources: next.sources.map((source) => {
      const shown = previous.sources.find(({ rateLimits }) => rateLimits.limitId === source.rateLimits.limitId);
      return shown && shown.identity?.fingerprint === source.identity?.fingerprint && isRegressive(shown.rateLimits, source.rateLimits, now)
        ? { ...source, rateLimits: shown.rateLimits } : source;
    }),
  };
}

export default class WorkbenchAccountClient {
  private contextGeneration = 0;
  private readonly listeners = new Set<() => void>();
  private readonly models = new Map<WorkbenchHarness, WorkbenchModelOption[]>();
  private readonly modelReads = new Map<WorkbenchHarness, Promise<WorkbenchModelOption[]>>();
  private readonly now: () => number;
  private readonly options: WorkbenchAccountClientOptions;
  private readonly rateLimits = new Map<WorkbenchHarness, WorkbenchAccountLimits | null>();
  /** Watched providers' daemon observations; the daemon decides when limits are reread. */
  private readonly rateLimitObservations = new Map<WorkbenchHarness, RateLimitWatch>();
  private snapshot: WorkbenchAccountSnapshot = {
    modelsByHarness: new Map(),
    rateLimitsByHarness: new Map(),
  };
  private disposed = false;

  constructor(options: WorkbenchAccountClientOptions) {
    this.options = options;
    this.now = options.now ?? Date.now;
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  getModels(harness: WorkbenchHarness) {
    return this.models.get(harness) ?? [];
  }

  getRateLimits(harness: WorkbenchHarness | null | undefined) {
    return harness ? this.rateLimits.get(harness) ?? null : null;
  }

  async listModels(harness: WorkbenchHarness, options: WorkbenchListModelsOptions = {}) {
    if (!installedProviderKeys.some(key => key === harness)) {
      throw new Error(`Provider ${harness} is not installed.`);
    }
    const cached = this.models.get(harness);
    if (cached && !options.forceRefresh) return cached;
    const pending = this.modelReads.get(harness);
    if (pending && !options.forceRefresh) return pending;
    const generation = this.contextGeneration;
    const read = this.options.listModels(harness, options).then(models => {
      if (this.disposed || generation !== this.contextGeneration || this.modelReads.get(harness) !== read) {
        const current = this.models.get(harness);
        if (current && !this.disposed) return current;
        throw new WorkbenchModelReadSupersededError();
      }
      this.models.set(harness, models);
      this.publish();
      return models;
    }).finally(() => {
      if (this.modelReads.get(harness) === read) this.modelReads.delete(harness);
    });
    this.modelReads.set(harness, read);
    return read;
  }

  invalidateModels(harness: WorkbenchHarness) {
    this.models.delete(harness);
    this.modelReads.delete(harness);
    this.publish();
  }

  /**
   * Show a provider's limits: holds its daemon observation until reset or disposal. The daemon rereads on demand,
   * while the provider is active and slowly when idle, so watching again is free.
   */
  watchRateLimits(harness: WorkbenchHarness) {
    if (this.disposed || this.rateLimitObservations.has(harness)) return;
    // Opening may answer synchronously, so the entry exists before its observation does.
    const entry: RateLimitWatch = { observation: null, failure: null };
    const accept = () => {
      const current = this.rateLimitObservations.get(harness);
      if (this.disposed || !current || current !== entry) return;
      const fact = current.observation?.getSnapshot();
      if (!fact) return;
      if (fact.failure && fact.failure !== current.failure) {
        this.options.reportError?.(`Unable to refresh ${harness} account limits: ${fact.failure.slice(0, 500)}`);
      }
      current.failure = fact.failure;
      if (!fact.limits) return;
      const previous = this.rateLimits.get(harness) ?? null;
      this.rateLimits.set(harness, acceptLimits(previous, fact.limits, this.now()));
      this.publish();
    };
    this.rateLimitObservations.set(harness, entry);
    entry.observation = this.options.observeRateLimits(harness, accept);
    accept();
  }

  reset() {
    this.contextGeneration += 1;
    this.releaseRateLimitObservations();
    this.models.clear();
    this.modelReads.clear();
    this.rateLimits.clear();
    this.publish();
  }

  dispose() {
    this.disposed = true;
    this.contextGeneration += 1;
    this.releaseRateLimitObservations();
    this.modelReads.clear();
    this.listeners.clear();
  }

  private releaseRateLimitObservations() {
    for (const { observation } of this.rateLimitObservations.values()) observation?.release();
    this.rateLimitObservations.clear();
  }

  private publish() {
    this.snapshot = {
      modelsByHarness: new Map(this.models),
      rateLimitsByHarness: new Map(this.rateLimits),
    };
    for (const listener of this.listeners) listener();
  }
}
