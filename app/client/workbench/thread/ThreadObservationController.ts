/*
 * Exports:
 * - ThreadObservationState: explicit availability of one observed thread family.
 * - ThreadObservationView: which settled subagents a family observation lists, and its focused subagent.
 * - ThreadObservationTransport: workspace-owned acquisition, view retarget and release boundary.
 * - getThreadObservationKey: stable project/root-family key.
 * - default ThreadObservationController: share consumer-owned observations, own their settled-subagent views and fence retired replies.
 */
import { WorkbenchThreadObservationResultSchema, WorkbenchThreadObservationSnapshotSchema, type WorkbenchThreadRouteTarget, type WorkbenchThreadObservationSnapshot } from "workbench-shared/workbench/thread/thread-state";
import reportClientSchemaError from "workbench-shared/workbench/report-client-schema-error";
import { z } from "zod";
import type { WorkbenchSubagentSummary } from "workbench-shared/types";
import { ProjectIdSchema } from "workbench-shared/workbench/identity";

type WorkbenchObservedThreadTarget = Exclude<WorkbenchThreadRouteTarget, { kind: "new" | "draft" }>;

export interface ThreadObservationState {
  status: "idle" | "loading" | "ready" | "absent" | "failed";
  observation: WorkbenchThreadObservationSnapshot | null;
  error: string | null;
}

/** Which settled subagents a family observation lists: those active since `settledSince`, and always the focused one. */
export interface ThreadObservationView {
  settledSince: number;
  focusThreadId?: string;
}

export interface ThreadObservationTransport {
  observe: (request: { projectId: string; target: WorkbenchObservedThreadTarget; subscriptionId: string }, view: ThreadObservationView) => Promise<unknown>;
  /** Changes an open observation's view in place, so its current family stays shown until the new one lands. */
  retarget: (subscriptionId: string, view: ThreadObservationView) => void;
  release: (subscriptionId: string) => Promise<void>;
}

export function getThreadObservationKey(projectId: string, target: WorkbenchObservedThreadTarget) {
  return `${projectId}\0${target.kind === "subagent" ? target.parentThreadId : target.threadId}`;
}

const idle: ThreadObservationState = { status: "idle", observation: null, error: null };
const SubscriptionEnvelopeSchema = z.object({ subscriptionId: z.uuid() }).strip();
interface Observation {
  projectId: string;
  target: WorkbenchObservedThreadTarget;
  consumers: Set<() => void>;
  subscriptionId: string | null;
  state: ThreadObservationState;
  view: ThreadObservationView;
}

export default class ThreadObservationController {
  private readonly observations = new Map<string, Observation>();
  private readonly listeners = new Set<() => void>();
  private disposed = false;

  constructor(private readonly transport: ThreadObservationTransport, private readonly now: () => number = Date.now) {}

  getView(key: string): ThreadObservationView | null {
    return this.observations.get(key)?.view ?? null;
  }

  /** Widens or narrows which settled subagents the family lists, or which subagent is focused. */
  setView(key: string, patch: Partial<ThreadObservationView>) {
    const observation = this.observations.get(key);
    if (!observation) return;
    const view = { ...observation.view, ...patch };
    if (view.settledSince === observation.view.settledSince && view.focusThreadId === observation.view.focusThreadId) return;
    observation.view = view;
    if (observation.subscriptionId) this.transport.retarget(observation.subscriptionId, view);
  }

  acquire(projectId: string, target: WorkbenchObservedThreadTarget, listener: () => void = () => {}) {
    if (this.disposed) throw new Error("Thread observations are disposed.");
    const key = getThreadObservationKey(projectId, target);
    let observation = this.observations.get(key);
    const consumer = () => listener();
    if (!observation) {
      observation = {
        projectId,
        target,
        consumers: new Set([consumer]),
        subscriptionId: null,
        state: { status: "loading", observation: null, error: null },
        // Settled subagents stay out until a tab strip reveals them; an opened subagent tab is always listed.
        view: { settledSince: this.now(), ...(target.kind === "subagent" ? { focusThreadId: target.threadId } : {}) },
      };
      this.observations.set(key, observation);
      void this.open(observation);
    } else {
      observation.consumers.add(consumer);
      // The latest opened subagent tab is the one the family must keep listing.
      if (target.kind === "subagent") this.setView(key, { focusThreadId: target.threadId });
    }
    const record = observation;
    return { key, release: () => {
      if (!record.consumers.delete(consumer) || record.consumers.size || this.observations.get(key) !== record) return;
      const subscriptionId = record.subscriptionId;
      record.subscriptionId = null;
      this.observations.delete(key);
      if (subscriptionId) this.releaseRemote(subscriptionId);
      this.emit(record);
    } };
  }

  getSnapshot(key: string): ThreadObservationState {
    return this.observations.get(key)?.state ?? idle;
  }

  subscribe(listener: () => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  getObservations(): WorkbenchThreadObservationSnapshot[] {
    return [...this.observations.values()].flatMap(({ state }) => state.observation ? [state.observation] : []);
  }

  /** The observed root's direct subagents; children living on other daemons carry their daemon as `location`. */
  getSubagents(key: string): WorkbenchSubagentSummary[] {
    const observation = this.getSnapshot(key).observation;
    const remote = new Map((observation?.remoteSubagents ?? []).map(child => [child.threadId, child.daemonId]));
    return observation?.entries.flatMap(entry => entry.entryKind === "subagent" ? [{
      ...(remote.has(entry.identity.threadId) ? { location: {
        daemonId: remote.get(entry.identity.threadId)!, hostname: "", projectId: ProjectIdSchema.parse(entry.projectId), settledAt: null,
      } } : {}),
      activityStatus: entry.lifecycle.kind === "working" ? "active" as const : "inactive" as const,
      createdAt: entry.createdAt, cwd: entry.cwd, directSubagentIndex: entry.directSubagentIndex,
      harness: entry.identity.harness, lastActivityAt: entry.activityAt, lifecycle: entry.lifecycle,
      name: entry.name, parentThreadId: entry.parentThreadId, pinned: entry.pinned, profileId: entry.profileId,
      profileName: entry.profileName, projectId: entry.projectId, threadId: entry.identity.threadId,
      title: entry.title, updatedAt: entry.updatedAt,
    }] : []) ?? [];
  }

  accept(input: unknown) {
    const parsed = WorkbenchThreadObservationSnapshotSchema.safeParse(input);
    if (!parsed.success) {
      reportClientSchemaError("Invalid live thread observation", parsed.error);
      const envelope = SubscriptionEnvelopeSchema.safeParse(input);
      const observation = envelope.success
        ? [...this.observations.values()].find(record => record.subscriptionId === envelope.data.subscriptionId)
        : null;
      if (observation) this.fail(observation, "The server returned invalid live thread state.");
      return;
    }
    const next = parsed.data;
    const observation = [...this.observations.values()].find(record => record.subscriptionId === next.subscriptionId);
    if (observation) this.install(observation, next);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    for (const observation of this.observations.values()) {
      const subscriptionId = observation.subscriptionId;
      observation.subscriptionId = null;
      if (subscriptionId) this.releaseRemote(subscriptionId);
    }
    this.observations.clear();
    this.listeners.clear();
  }

  private async open(observation: Observation) {
    if (observation.subscriptionId) this.releaseRemote(observation.subscriptionId);
    const subscriptionId = crypto.randomUUID();
    observation.subscriptionId = subscriptionId;
    observation.state = { ...observation.state, status: "loading", error: null };
    this.emit(observation);
    try {
      const response = await this.transport.observe({
        projectId: observation.projectId, target: observation.target, subscriptionId,
      }, observation.view);
      if (!this.isCurrent(observation, subscriptionId)) return;
      const parsed = WorkbenchThreadObservationResultSchema.safeParse(response);
      if (!parsed.success) {
        reportClientSchemaError("Invalid thread observation response", parsed.error);
        throw new Error("The server returned invalid thread state.");
      }
      this.install(observation, parsed.data.observation);
    } catch (error) {
      if (this.isCurrent(observation, subscriptionId)) this.fail(observation, error instanceof Error ? error.message : "Thread observation failed.");
    }
  }

  private install(observation: Observation, next: WorkbenchThreadObservationSnapshot) {
    if (next.subscriptionId !== observation.subscriptionId
      || next.projectId !== observation.projectId
      || getThreadObservationKey(next.projectId, next.target) !== getThreadObservationKey(observation.projectId, observation.target)) {
      this.fail(observation, "The server returned thread state for a different observation.");
      return;
    }
    if (observation.state.observation?.subscriptionId === next.subscriptionId
      && next.revision <= observation.state.observation.revision) return;
    if (next.target.kind === "provider" && next.entries.length) observation.target = next.target;
    // The observation owns its failure: report each new one once, whoever is (still) looking.
    if (next.error && next.error !== observation.state.error) {
      console.warn(`Thread observation failed: ${next.error.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "?").slice(0, 500)}`);
    }
    observation.state = {
      status: next.freshness === "loading" ? "loading" : next.error ? "failed" : next.entries.length ? "ready" : "absent",
      observation: next,
      error: next.error,
    };
    this.emit(observation);
  }

  private fail(observation: Observation, message: string) {
    const subscriptionId = observation.subscriptionId;
    observation.subscriptionId = null;
    const error = message.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "?").slice(0, 500);
    console.warn(`Thread observation unavailable: ${error}`);
    observation.state = { ...observation.state, status: "failed", error };
    if (subscriptionId) this.releaseRemote(subscriptionId);
    this.emit(observation);
  }

  private releaseRemote(subscriptionId: string) {
    void this.transport.release(subscriptionId).catch(error => {
      console.warn("Thread observation release failed.",
        error instanceof Error ? error.message.slice(0, 500) : "Workspace release failed.");
    });
  }

  private isCurrent(observation: Observation, subscriptionId: string) {
    return !this.disposed && observation.subscriptionId === subscriptionId
      && this.observations.get(getThreadObservationKey(observation.projectId, observation.target)) === observation;
  }

  private emit(observation: Observation) {
    for (const consumer of observation.consumers) consumer();
    for (const listener of this.listeners) listener();
  }
}
