/*
 * Exports:
 * - adoptedChildName: the name a moving child takes under its new parent: its own, or "Little " before it until no unsettled
 *   sibling holds it.
 * - adoptionRefusal: a parent agent's take-back refusal until it confirms adopting the child's own subagents.
 * - WorkbenchSubagentAdoptionPorts: relationship storage, entries, sealed slice runs, family calls, relationship installs,
 *   sibling rosters and quiet notices adoption needs.
 * - default WorkbenchSubagentAdoption: move a forwarded subagent's own unsettled subagents (not its task slice runs) to its parent
 *   before it is taken back, in any folder or on any daemon: the parent's daemon reserves each a free name and tab slot, the
 *   child's daemon rewrites who its parent is, the parent's daemon records a child elsewhere, and the old parent drops its record.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchSubagentRelationship } from "workbench-shared/types";
import type { DaemonId, ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import {
  RemoteAdoptionReservationSchema, type RemoteAdoptedChild, type RemoteAdoptionReservation, type RemoteAdoptionStep, type RemoteCall,
  type RemoteCaller, type SiblingRosterEntry,
} from "workbench-shared/workbench/network/network-remote-calls";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import type WorkbenchSubagentStore from "./WorkbenchSubagentStore";

type SubagentEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>;
type Located = { projectId: ProjectId; entry: Exclude<WorkbenchThreadSidebarEntry, { entryKind: "draft" }> };
type ChildFacts = Omit<RemoteAdoptedChild, "daemonId" | "hostname" | "projectId">;

/** Where a moving child's new parent lives: in its own folder (holding the reserved place there), or elsewhere. */
type NewParent =
  | { threadId: WorkbenchThreadId; reservationId: string }
  | { threadId: WorkbenchThreadId; daemonId: DaemonId; hostname: string };

interface Reparent {
  threadId: WorkbenchThreadId;
  name: string;
  directSubagentIndex: number;
  parent: NewParent;
  siblings: readonly SiblingRosterEntry[];
}

const key = (name: string) => name.toLocaleLowerCase();

export function adoptedChildName(name: string, held: ReadonlySet<string>) {
  let candidate = name;
  while (held.has(key(candidate))) candidate = `Little ${candidate}`;
  return candidate;
}

/** Why a parent agent's take-back stops until it confirms adopting the child's own subagents. */
export function adoptionRefusal(childName: string, children: readonly { name: string }[]) {
  return `${childName} has subagents of its own (${children.map(child => child.name).join(", ")}). Taking it back moves them to you; call again with confirm_adopt_children: true.`;
}

export interface WorkbenchSubagentAdoptionPorts {
  store: Pick<WorkbenchSubagentStore, "list" | "reserve" | "replace" | "remove" | "renameChild" | "writeRoster">;
  /** A thread on this daemon, with its project; null for one elsewhere. */
  thread(threadId: WorkbenchThreadId): Promise<Located | null>;
  self(): { daemonId: DaemonId; hostname: string } | null;
  sealedRun(parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId): Promise<boolean>;
  family(caller: { threadId: WorkbenchThreadId; title: string }, daemonId: DaemonId, call: RemoteCall, signal: AbortSignal): Promise<{ data: unknown }>;
  /** Re-projects a child's entry from its relationship, as a new or taken-back child's is. */
  installChild(record: WorkbenchSubagentRelationship): Promise<void>;
  /** Pushes a parent's family to its children elsewhere, so their daemons admit new siblings. */
  pushRosters(parent: { threadId: WorkbenchThreadId; title: string; projectId: ProjectId; cwd: string }): Promise<void>;
  /** Tells a local thread at its next input, without waking it. */
  notice(threadId: WorkbenchThreadId, text: string): void;
  log: ProcessLogPort;
  now?: () => number;
}

const CALL_TIMEOUT_MS = 60_000;

export default class WorkbenchSubagentAdoption {
  constructor(private readonly ports: WorkbenchSubagentAdoptionPorts) {}

  /** The unsettled children a forwarded subagent would hand its parent; task slice runs stay. */
  async adoptable(projectId: ProjectId, threadId: WorkbenchThreadId) {
    const { subagents } = await this.ports.store.list({ parentThreadId: threadId, projectId });
    const kept = await Promise.all(subagents.map(async record => !await this.settled(record)
      && !await this.ports.sealedRun(threadId, record.threadId)));
    return subagents.filter((_record, index) => kept[index]);
  }

  /**
   * Moves every adoptable child of `threadId`, a forwarded subagent here, to its parent; throws naming the children that
   * could not move, which stay its own.
   */
  async adoptChildren(projectId: ProjectId, threadId: WorkbenchThreadId) {
    const from = (await this.ports.thread(threadId))?.entry;
    if (from?.entryKind !== "subagent") return;
    const moved: string[] = [];
    const failed: string[] = [];
    for (const record of await this.adoptable(projectId, threadId)) {
      try {
        moved.push(await this.moveOne(from, record));
      } catch (error) {
        this.ports.log({ source: "SUBAGENT", subject: `adopt ${record.name}`, status: "failed", error });
        failed.push(`${record.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    if (moved.length) this.ports.notice(threadId, `Notice: your subagents ${moved.join(", ")} moved to your parent, which took you back.`);
    if (failed.length) throw new Error(`These subagents could not move to the parent, so ${from.name} stays forwarded: ${failed.join("; ")}`);
  }

  private async moveOne(from: SubagentEntry, record: WorkbenchSubagentRelationship) {
    const facts: ChildFacts = {
      threadId: record.threadId, cwd: record.cwd, title: record.title, profileId: record.profileId, profileName: record.profileName,
      createdAt: record.createdAt,
    };
    // A child in its parent's folder, whose own parent shares that folder, moves without networking.
    if (!from.parentDaemonId && !record.location) {
      const reserved = await this.reserve(from.parentThreadId, record.name, facts, true);
      try {
        await this.reparent(from, {
          threadId: record.threadId, name: reserved.name, directSubagentIndex: reserved.directSubagentIndex, siblings: [],
          parent: { threadId: from.parentThreadId, reservationId: reserved.reservationId },
        });
      } catch (error) {
        await this.cancel(from.parentThreadId, reserved.reservationId, record.name);
        throw error;
      }
      return this.label(record.name, reserved.name);
    }
    const self = this.ports.self();
    if (!self) throw new Error("Agent networking is unavailable on this daemon.");
    const child: RemoteAdoptedChild = record.location
      ? { ...facts, daemonId: record.location.daemonId, hostname: record.location.hostname, projectId: record.location.projectId }
      : { ...facts, daemonId: self.daemonId, hostname: self.hostname, projectId: record.projectId };
    const toParent = (step: RemoteAdoptionStep) => from.parentDaemonId
      ? this.call(from, from.parentDaemonId, { kind: "childAdopt", parentThreadId: from.parentThreadId, step })
      : this.step(from.parentThreadId, step);
    const reserved = RemoteAdoptionReservationSchema.parse(await toParent({ phase: "reserve", name: record.name, child }));
    const parent: NewParent = reserved.local
      ? { threadId: from.parentThreadId, reservationId: reserved.reservationId }
      : { threadId: from.parentThreadId, daemonId: from.parentDaemonId ?? self.daemonId, hostname: from.parentHostname ?? self.hostname };
    const move: Reparent = { threadId: record.threadId, name: reserved.name, directSubagentIndex: reserved.directSubagentIndex, parent, siblings: [] };
    try {
      if (record.location) {
        await this.call(from, record.location.daemonId, {
          kind: "childReparent", threadId: move.threadId, name: move.name, directSubagentIndex: move.directSubagentIndex, siblings: [],
          // A parent in the child's folder lives on the child's daemon.
          parent: "reservationId" in parent
            ? { threadId: parent.threadId, daemonId: child.daemonId, hostname: child.hostname }
            : { threadId: parent.threadId, daemonId: parent.daemonId, hostname: parent.hostname },
          ...("reservationId" in parent ? { reservationId: parent.reservationId } : {}),
        });
      } else await this.reparent(from, move);
    } catch (error) {
      await toParent({ phase: "cancel", reservationId: reserved.reservationId }).catch(cancel => this.ports.log({
        source: "SUBAGENT", subject: `adoption reservation for ${record.name}`, status: "failed", error: cancel,
      }));
      throw error;
    }
    if (!reserved.local) {
      await toParent({
        phase: "commit", reservationId: reserved.reservationId, name: reserved.name, directSubagentIndex: reserved.directSubagentIndex, child,
      });
    }
    if (record.location) await this.ports.store.remove(from.threadId, record.threadId);
    return this.label(record.name, reserved.name);
  }

  /** Parent side: one step of adopting a child under local `parentThreadId`. */
  async step(parentThreadId: WorkbenchThreadId, step: RemoteAdoptionStep): Promise<RemoteAdoptionReservation | null> {
    if (step.phase === "cancel") {
      await this.ports.store.remove(parentThreadId, step.reservationId);
      return null;
    }
    const parent = await this.ports.thread(parentThreadId);
    if (!parent) throw new Error(`Thread ${parentThreadId} is not on this daemon.`);
    const { child } = step;
    if (step.phase === "reserve") {
      const local = child.daemonId === this.ports.self()?.daemonId && child.projectId === parent.projectId;
      return await this.reserve(parentThreadId, step.name, child, local);
    }
    await this.ports.store.replace(parentThreadId, step.reservationId, {
      createdAt: child.createdAt, cwd: child.cwd, directSubagentIndex: step.directSubagentIndex, name: step.name, parentThreadId,
      profileId: child.profileId, profileName: child.profileName, projectId: parent.projectId, threadId: child.threadId, title: child.title,
      updatedAt: this.now(), location: { daemonId: child.daemonId, hostname: child.hostname, projectId: child.projectId, settledAt: null },
    });
    await this.adopted(parent, step.name, child.threadId);
    return null;
  }

  /** Reserves a free name and tab slot under local `parentThreadId`. */
  private async reserve(parentThreadId: WorkbenchThreadId, name: string, child: ChildFacts, local: boolean): Promise<RemoteAdoptionReservation> {
    const parent = await this.ports.thread(parentThreadId);
    if (!parent) throw new Error(`Thread ${parentThreadId} is not on this daemon.`);
    const { subagents } = await this.ports.store.list({ parentThreadId, projectId: parent.projectId });
    const held = new Set<string>();
    for (const sibling of subagents) if (!await this.settled(sibling)) held.add(key(sibling.name));
    const chosen = adoptedChildName(name, held);
    const reservationId = crypto.randomUUID();
    const reserved = await this.ports.store.reserve({
      createdAt: child.createdAt, cwd: child.cwd, name: chosen, parentThreadId, profileId: child.profileId,
      profileName: child.profileName, projectId: parent.projectId, reservationId, title: child.title, updatedAt: this.now(),
    }, { kind: "given" });
    return { reservationId, name: chosen, directSubagentIndex: reserved.directSubagentIndex, local };
  }

  /** Child side: `from`, this child's parent, hands it to its own parent. */
  async reparent(from: Pick<SubagentEntry, "threadId" | "name">, move: Reparent) {
    const located = await this.ports.thread(move.threadId);
    const entry = located?.entry;
    if (!located || entry?.entryKind !== "subagent" || entry.parentThreadId !== from.threadId) {
      throw new Error(`Subagent ${move.threadId} is not ${from.name}'s here.`);
    }
    const now = this.now();
    if (!entry.parentDaemonId) await this.ports.store.remove(from.threadId, entry.threadId);
    await this.ports.store.renameChild(entry.threadId, move.name, now);
    const inFolder = "reservationId" in move.parent;
    const record: WorkbenchSubagentRelationship = {
      createdAt: entry.createdAt, cwd: entry.cwd, directSubagentIndex: move.directSubagentIndex, name: move.name,
      parentThreadId: move.parent.threadId, profileId: entry.profileId, profileName: entry.profileName, projectId: located.projectId,
      threadId: entry.threadId, title: entry.title, updatedAt: now,
      ...("daemonId" in move.parent ? { parent: { daemonId: move.parent.daemonId, hostname: move.parent.hostname } } : {}),
    };
    if ("reservationId" in move.parent) await this.ports.store.replace(move.parent.threadId, move.parent.reservationId, record);
    await this.ports.installChild(record);
    if (!inFolder) await this.ports.store.writeRoster(entry.threadId, move.siblings);
    const renamed = move.name === entry.name ? "" : `, and your name is now ${move.name}`;
    this.ports.notice(entry.threadId, `Notice: your parent ${from.name} was taken back by its own parent, so that parent is yours now${renamed}. Reach it with message_agent parent, as before.`);
    if (inFolder) {
      const parent = await this.ports.thread(move.parent.threadId);
      if (parent) await this.adopted(parent, move.name, entry.threadId);
    }
  }

  /** Remote entry: one adoption step `caller`, a child elsewhere, asks of its local parent. */
  childAdopt(_caller: RemoteCaller, parentThreadId: WorkbenchThreadId, step: RemoteAdoptionStep) {
    return this.step(parentThreadId, step);
  }

  /** Remote entry: `caller`, the local child's parent elsewhere, hands it on. */
  childReparent(caller: RemoteCaller, call: Extract<RemoteCall, { kind: "childReparent" }>) {
    return this.reparent({ threadId: caller.threadId, name: caller.title || "agent" }, {
      threadId: call.threadId, name: call.name, directSubagentIndex: call.directSubagentIndex, siblings: call.siblings,
      parent: call.reservationId
        ? { threadId: call.parent.threadId, reservationId: call.reservationId }
        : { threadId: call.parent.threadId, daemonId: call.parent.daemonId, hostname: call.parent.hostname },
    });
  }

  private async adopted(parent: Located, name: string, threadId: WorkbenchThreadId) {
    this.ports.notice(parent.entry.threadId, `Notice: you took back a forwarded subagent, and its subagent ${name} (${threadId}) is yours now.`);
    await this.ports.pushRosters({
      threadId: parent.entry.threadId, title: parent.entry.title, projectId: parent.projectId,
      cwd: parent.entry.entryKind === "subagent" ? parent.entry.cwd : "",
    }).catch(error => this.ports.log({ source: "SUBAGENT", subject: "adopted sibling rosters", status: "failed", error }));
  }

  private async cancel(parentThreadId: WorkbenchThreadId, reservationId: string, name: string) {
    await this.ports.store.remove(parentThreadId, reservationId).catch(error => this.ports.log({
      source: "SUBAGENT", subject: `adoption reservation for ${name}`, status: "failed", error,
    }));
  }

  private label(name: string, chosen: string) {
    return chosen === name ? name : `${name} (now ${chosen})`;
  }

  private async settled(record: WorkbenchSubagentRelationship) {
    if (record.location) return record.location.settledAt !== null;
    const entry = (await this.ports.thread(record.threadId))?.entry;
    return entry?.entryKind !== "subagent" || entry.lifecycle.settled;
  }

  private async call(from: SubagentEntry, daemonId: DaemonId, call: RemoteCall) {
    return (await this.ports.family({ threadId: from.threadId, title: from.name }, daemonId, call, AbortSignal.timeout(CALL_TIMEOUT_MS))).data;
  }

  private now() {
    return this.ports.now?.() ?? Date.now();
  }
}
