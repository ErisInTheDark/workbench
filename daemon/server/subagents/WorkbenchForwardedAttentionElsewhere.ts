/*
 * Exports:
 * - WorkbenchForwardedAttentionElsewherePorts: this daemon's unsettled children elsewhere, one parent's asking children on one
 *   daemon, which daemons apps reach, and child change notices.
 * - default WorkbenchForwardedAttentionElsewhere: own which local parents have a forwarded child (or descendant) in another folder
 *   or on another reachable daemon needing the user, so their sidebar rows stay out of the Working tuck and their own parents
 *   elsewhere can hear; a daemon out of reach holds none.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { DaemonId, ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { WorkbenchUnsettledRemoteChild } from "../database/thread-state/workbench-thread-state-persistence";

/** One child daemon's answer can take a wake-up; a pair still unanswered past this reads as not asking. */
const READ_TIMEOUT_MS = 60_000;

export interface WorkbenchForwardedAttentionElsewherePorts {
  children(): Promise<readonly WorkbenchUnsettledRemoteChild[]>;
  /** The parent's project and its children on `daemonId` that are forwarded, unsettled and need the user; null for an unknown parent. */
  readAsking(parentThreadId: WorkbenchThreadId, daemonId: DaemonId, signal: AbortSignal)
    : Promise<{ projectId: ProjectId; asking: readonly WorkbenchThreadId[] } | null>;
  reachable(): ReadonlySet<DaemonId>;
  subscribeReachable(listener: () => void): () => void;
  subscribeChildChanges(listener: (parentThreadIds: readonly WorkbenchThreadId[]) => void): () => void;
  /** Whether `parentThreadId` has a child elsewhere asking changed, so its own parent elsewhere can hear. */
  parentChanged?(parentThreadId: WorkbenchThreadId): void;
  log: ProcessLogPort;
}

type Pair = { parentThreadId: WorkbenchThreadId; daemonId: DaemonId };
const pairKey = ({ parentThreadId, daemonId }: Pair) => `${parentThreadId}\n${daemonId}`;

export default class WorkbenchForwardedAttentionElsewhere {
  /** Asking pairs, with the parent's project their change republishes. */
  readonly #asking = new Map<string, Pair & { projectId: ProjectId }>();
  /** Each pair's latest read; an older read landing later is dropped. */
  readonly #reads = new Map<string, number>();
  readonly #listeners = new Set<(projectIds: readonly ProjectId[]) => void>();
  readonly #stops: Array<() => void>;
  readonly #lifetime = new AbortController();
  #reachable: ReadonlySet<DaemonId> = new Set();
  #nextRead = 0;

  constructor(private readonly ports: WorkbenchForwardedAttentionElsewherePorts) {
    this.#stops = [
      ports.subscribeReachable(() => this.#reachabilityChanged()),
      ports.subscribeChildChanges(parents => void this.#refresh(new Set(parents), null)),
    ];
    this.#reachabilityChanged();
  }

  parentsAsking(): ReadonlySet<WorkbenchThreadId> {
    return new Set([...this.#asking.values()].map(pair => pair.parentThreadId));
  }

  /** Told the parents' projects whenever which parents ask changes. */
  subscribe(listener: (projectIds: readonly ProjectId[]) => void) {
    this.#listeners.add(listener);
    return () => { this.#listeners.delete(listener); };
  }

  dispose() {
    this.#lifetime.abort();
    for (const stop of this.#stops.splice(0)) stop();
    this.#listeners.clear();
  }

  #reachabilityChanged() {
    const previous = this.#reachable;
    const next = this.#reachable = new Set(this.ports.reachable());
    const dropped: ProjectId[] = [];
    for (const [key, pair] of this.#asking) {
      if (next.has(pair.daemonId)) continue;
      this.#asking.delete(key);
      this.#reads.delete(key);
      dropped.push(pair.projectId);
    }
    this.#announce(dropped);
    const gained = new Set([...next].filter(daemonId => !previous.has(daemonId)));
    if (gained.size) void this.#refresh(null, gained);
  }

  /** Re-reads pairs of `parents` (all when null) on `daemons` (every reachable one when null), plus those parents' asking pairs. */
  async #refresh(parents: ReadonlySet<string> | null, daemons: ReadonlySet<DaemonId> | null) {
    let children: readonly WorkbenchUnsettledRemoteChild[];
    try { children = await this.ports.children(); }
    catch (error) {
      if (!this.#lifetime.signal.aborted) this.ports.log({ source: "SUBAGENT", subject: "children elsewhere read", status: "failed", error });
      return;
    }
    const pairs = new Map<string, Pair>();
    for (const pair of [...children, ...this.#asking.values()]) {
      if (parents && !parents.has(pair.parentThreadId)) continue;
      if (!this.#reachable.has(pair.daemonId) || (daemons && !daemons.has(pair.daemonId))) continue;
      pairs.set(pairKey(pair), { parentThreadId: pair.parentThreadId, daemonId: pair.daemonId });
    }
    await Promise.all([...pairs.values()].map(pair => this.#read(pair)));
  }

  async #read(pair: Pair) {
    const key = pairKey(pair);
    const read = ++this.#nextRead;
    this.#reads.set(key, read);
    let answer: Awaited<ReturnType<WorkbenchForwardedAttentionElsewherePorts["readAsking"]>> = null;
    try {
      answer = await this.ports.readAsking(pair.parentThreadId, pair.daemonId,
        AbortSignal.any([this.#lifetime.signal, AbortSignal.timeout(READ_TIMEOUT_MS)]));
    } catch (error) {
      if (this.#lifetime.signal.aborted) return;
      this.ports.log({ source: "SUBAGENT", subject: "forwarded attention elsewhere read", status: "failed", error });
    }
    if (this.#lifetime.signal.aborted || this.#reads.get(key) !== read) return;
    this.#reads.delete(key);
    const held = this.#asking.get(key);
    if (answer?.asking.length && this.#reachable.has(pair.daemonId)) {
      if (held) return;
      this.#asking.set(key, { ...pair, projectId: answer.projectId });
      this.#announce([answer.projectId]);
    } else if (held) {
      this.#asking.delete(key);
      this.#announce([held.projectId]);
    } else return;
    this.ports.parentChanged?.(pair.parentThreadId);
  }

  #announce(projectIds: readonly ProjectId[]) {
    if (!projectIds.length) return;
    const unique = [...new Set(projectIds)];
    for (const listener of [...this.#listeners]) {
      try { listener(unique); }
      catch (error) { this.ports.log({ source: "SUBAGENT", subject: "forwarded attention elsewhere listener", status: "failed", error }); }
    }
  }
}
