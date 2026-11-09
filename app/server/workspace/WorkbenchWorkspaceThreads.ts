/*
 * Exports:
 * - default WorkbenchWorkspaceThreads: resolve demanded thread ownership from independently arriving daemon facts, re-resolving only the lookups a change touches and keeping released lookups briefly for back-to-back commands.
 */
import { ThreadReferenceSchema, type DaemonId } from "workbench-shared/workbench/identity";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkspaceThreadOwner } from "workbench-shared/workbench/workspace/workspace-observation";
import type { PresentationSnapshot } from "workbench-shared/state/workbench-presentation-state";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type WorkbenchPresentationController from "../state/WorkbenchPresentationController";
import type WorkbenchDaemonSource from "./WorkbenchDaemonSource";
import type WorkbenchDaemonSources from "./WorkbenchDaemonSources";
import { WorkbenchRpcRequestInterruptedError } from "workbench-shared/workbench/WorkbenchRpcSocketClient";

interface Interest {
  sources: Map<DaemonId, ReturnType<WorkbenchDaemonSource["observe"]>>;
  listeners: Map<object, () => void>;
  value: WorkspaceThreadOwner;
  /** Cancels the pending idle retirement while the interest has no holders. */
  cancelRetire: (() => void) | null;
}

/**
 * Every thread-scoped command resolves its owner here. Opening one thread issues several in a row, so a released
 * lookup stays live briefly instead of costing a daemon observe/release pair per command.
 */
const IDLE_RETIRE_MS = 60_000;

function defaultSchedule(run: () => void, delayMs: number) {
  const timer = setTimeout(run, delayMs);
  timer.unref?.();
  return () => clearTimeout(timer);
}

export default class WorkbenchWorkspaceThreads {
  private readonly interests = new Map<string, Interest>();
  private readonly unsubscribe: Array<() => void> = [];
  private refreshing = false;
  /** Lookups awaiting re-resolution; `dirtyAll` covers every lookup. */
  private readonly dirty = new Set<string>();
  private dirtyAll = false;

  constructor(private readonly options: {
    sources: WorkbenchDaemonSources;
    presentation: WorkbenchPresentationController;
    log: ProcessLogPort;
    canProject?(): boolean;
    schedule?: (run: () => void, delayMs: number) => () => void;
  }) {}

  start() {
    if (this.unsubscribe.length) return;
    this.unsubscribe.push(
      this.options.sources.subscribe(() => this.refresh()),
      this.options.presentation.subscribe(() => this.refresh()),
    );
  }

  observe(threadId: string, listener: () => void) {
    ThreadReferenceSchema.parse(threadId);
    let interest = this.interests.get(threadId);
    const created = !interest;
    if (!interest) {
      interest = { sources: new Map(), listeners: new Map(), value: { phase: "pending", failure: null }, cancelRetire: null };
      this.interests.set(threadId, interest);
    }
    interest.cancelRetire?.();
    interest.cancelRetire = null;
    const token = {};
    interest.listeners.set(token, listener);
    const retained = interest;
    // A held lookup is already current; only a new one needs resolving.
    if (created) this.refresh(threadId);
    return {
      getSnapshot: () => retained.value,
      release: () => {
        if (!retained.listeners.delete(token) || retained.listeners.size) return;
        retained.cancelRetire?.();
        retained.cancelRetire = (this.options.schedule ?? defaultSchedule)(() => this.retire(threadId, retained), IDLE_RETIRE_MS);
      },
    };
  }

  private retire(threadId: string, interest: Interest) {
    interest.cancelRetire = null;
    if (interest.listeners.size || this.interests.get(threadId) !== interest) return;
    this.interests.delete(threadId);
    for (const observation of interest.sources.values()) observation.release();
    interest.sources.clear();
  }

  async withThread<Result>(
    threadId: string,
    action: (source: WorkbenchDaemonSource, owner: Extract<WorkspaceThreadOwner, { phase: "current" }>) => Promise<Result>,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    let changed = () => {};
    const observation = this.observe(threadId, () => changed());
    try {
      if (observation.getSnapshot().phase === "pending") await new Promise<void>((resolve, reject) => {
        const cleanup = () => { signal.removeEventListener("abort", abort); changed = () => {}; };
        const abort = () => { cleanup(); reject(signal.reason); };
        changed = () => {
          if (observation.getSnapshot().phase === "pending") return;
          cleanup();
          resolve();
        };
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        else changed();
      });
      signal.throwIfAborted();
      const owner = observation.getSnapshot();
      if (owner.phase !== "current") throw new Error(owner.failure ?? "Thread ownership is still loading.");
      const source = this.options.sources.get(owner.location.daemonId);
      if (!source?.available) throw new WorkbenchRpcRequestInterruptedError("The thread's daemon is unavailable; request was not sent.", false);
      return await action(source, owner);
    } finally { observation.release(); }
  }

  dispose() {
    for (const stop of this.unsubscribe.splice(0)) stop();
    for (const interest of this.interests.values()) {
      interest.cancelRetire?.();
      interest.cancelRetire = null;
      for (const observation of interest.sources.values()) observation.release();
      interest.listeners.clear();
    }
    this.interests.clear();
  }

  resumeProjection() {
    this.refresh();
  }

  /**
   * Re-resolves one lookup, or every lookup when `threadId` is omitted (daemon set, presentation or resume changes).
   * Each pass reads presentation at most once, and only when a daemon actually claims a thread.
   */
  private refresh(threadId?: string) {
    if (this.options.canProject?.() === false) return;
    if (threadId === undefined) this.dirtyAll = true;
    else this.dirty.add(threadId);
    if (this.refreshing) return;
    this.refreshing = true;
    try {
      while (this.dirtyAll || this.dirty.size) {
        const threadIds = this.dirtyAll ? [...this.interests.keys()] : [...this.dirty];
        this.dirtyAll = false;
        this.dirty.clear();
        let presentation: PresentationSnapshot | undefined;
        const readPresentation = () => presentation ??= this.options.presentation.read();
        for (const id of threadIds) {
          const interest = this.interests.get(id);
          if (interest) this.project(id, interest, readPresentation);
        }
      }
    } finally {
      this.refreshing = false;
      this.dirtyAll = false;
      this.dirty.clear();
    }
  }

  private project(threadId: string, interest: Interest, readPresentation: () => PresentationSnapshot) {
    for (const source of this.options.sources.all()) {
      if (interest.sources.has(source.id)) continue;
      interest.sources.set(source.id, source.observe({
        kind: "threadIdentity", threadId: ThreadReferenceSchema.parse(threadId),
      }, () => this.refresh(threadId)));
    }
    const next = this.resolve(threadId, interest, readPresentation);
    if (areDeeplyEqual(next, interest.value)) return;
    interest.value = next;
    for (const listener of [...interest.listeners.values()]) {
      try { listener(); }
      catch (error) {
        this.options.log({ source: "WS", subject: "thread owner subscriber", status: "failed", error });
      }
    }
  }

  private resolve(threadId: string, interest: Interest, readPresentation: () => PresentationSnapshot): WorkspaceThreadOwner {
    const matches: Array<Extract<WorkspaceThreadOwner, { phase: "current" }>> = [];
    let pending = !interest.sources.size;
    let failure: string | null = null;
    for (const [daemonId, observation] of interest.sources) {
      const fact = observation.getSnapshot();
      if (!fact.failure && (fact.phase === "pending" || fact.phase === "stale")) pending = true;
      failure ??= fact.failure;
      if (fact.failure) continue;
      if (fact.value?.kind !== "threadIdentity" || !fact.value.identity) continue;
      const identity = fact.value.identity;
      if (identity.threadId !== threadId) {
        return { phase: "conflict", failure: "Thread identity lookup returned a different UUID." };
      }
      const location = { daemonId, projectId: identity.projectId };
      matches.push({
        phase: "current", identity, location,
        logicalProjectId: readPresentation().locations.find(item =>
          item.target.daemonId === daemonId && item.target.projectId === identity.projectId)?.logicalProjectId ?? null,
      });
    }
    if (matches.length > 1) return { phase: "conflict", failure: "Thread UUID has conflicting daemon owners." };
    const match = matches[0];
    if (match) {
      const presentation = readPresentation();
      const conflictingSaved = presentation.members.some(member =>
        member.kind === "thread" && member.thread?.threadId === threadId
        && (member.thread.location.daemonId !== match.location.daemonId
          || member.thread.location.projectId !== match.location.projectId));
      const conflictingDraft = presentation.drafts.some(draft =>
        draft.id === threadId && (draft.phase === "unsent" || draft.phase === "submitting"));
      if (conflictingSaved || conflictingDraft) {
        return { phase: "conflict", failure: "Thread UUID conflicts with its saved ownership." };
      }
      return match;
    }
    return pending ? { phase: "pending", failure }
      : { phase: "unavailable", failure: failure ?? "Thread UUID is unavailable on connected daemons." };
  }
}
