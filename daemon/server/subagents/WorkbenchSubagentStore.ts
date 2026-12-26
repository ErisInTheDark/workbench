/*
 * Exports:
 * - default WorkbenchSubagentStore: own durable reservations, exhaustive scoped relationship reads, adopted children's new names, remote children's reported
 *   settlement (announcing each parent whose remote children change), remote-parented children's sibling rosters, and parents' shell policies with the rules pushed to remote children.
 */
import { z } from "workbench-shared/schema";
import type { DaemonId, ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { SiblingRosterEntry } from "workbench-shared/workbench/network/network-remote-calls";
import type { AgentNameOrigin } from "workbench-shared/workbench/thread/agent-name";

import type {
  WorkbenchSubagentRelationship,
} from "workbench-shared/types";
import {
  type WorkbenchSubagentReservation,
} from "./workbench-subagent-record";
import type { WorkbenchSubagentPersistence } from "../database/thread-state/workbench-thread-state-persistence";
import type { SubagentShellLimitRule, SubagentShellRule } from "../lib/workbench/subagent/subagent-shell-policy";

export default class WorkbenchSubagentStore {
  constructor(
    private readonly persistence: WorkbenchSubagentPersistence,
    /** A parent's children in other folders or on other daemons may have changed. */
    private readonly remoteChildrenChanged: (parentThreadId: WorkbenchThreadId) => void = () => {},
  ) {}

  /** One parent's children in other folders or on other daemons not yet known settled. */
  readRemoteChildIds(parentThreadId: WorkbenchThreadId) {
    return this.persistence.readRemoteSubagentIds(parentThreadId);
  }

  /** Every local parent's children in other folders or on other daemons not yet known settled, with their daemons. */
  readUnsettledRemoteChildren() {
    return this.persistence.readUnsettledRemoteSubagents();
  }

  async list({ parentThreadId, projectId }: {
    parentThreadId?: WorkbenchThreadId | null;
    projectId: ProjectId;
  }) {
    return {
      subagents: await this.persistence.readSubagents({
        projectId, ...(parentThreadId ? { parentThreadId } : {}),
      }),
    };
  }

  reserve(record: Omit<WorkbenchSubagentReservation, "directSubagentIndex">, origin: AgentNameOrigin) {
    z.uuid().parse(record.reservationId);
    return this.persistence.reserveSubagent(record, origin);
  }

  async replace(parentThreadId: WorkbenchThreadId, reservationId: string, record: WorkbenchSubagentRelationship) {
    await this.persistence.activateSubagent(parentThreadId, reservationId, record);
    if (record.location) this.remoteChildrenChanged(parentThreadId);
  }

  async remove(parentThreadId: WorkbenchThreadId, identifier: string) {
    await this.persistence.removeSubagent(parentThreadId, identifier);
    this.remoteChildrenChanged(parentThreadId);
  }

  renameChild(threadId: WorkbenchThreadId, name: string, at: number) {
    return this.persistence.renameSubagent(threadId, name, at);
  }

  async getOwned(parentThreadId: WorkbenchThreadId, projectId: ProjectId, threadId: WorkbenchThreadId) {
    return (await this.persistence.readOwnedSubagents(parentThreadId, projectId, [threadId]))?.[0] ?? null;
  }

  getOwnedMany(parentThreadId: WorkbenchThreadId, projectId: ProjectId, threadIds: readonly WorkbenchThreadId[]) {
    return this.persistence.readOwnedSubagents(parentThreadId, projectId, threadIds);
  }

  /** Records what a remote child's daemon last reported about its settlement, freeing its name once settled. */
  async setRemoteSettled(parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId, settledAt: number | null) {
    const changed = await this.persistence.setRemoteSubagentSettled(parentThreadId, threadId, settledAt);
    if (changed) this.remoteChildrenChanged(parentThreadId);
    return changed;
  }

  writeRoster(threadId: WorkbenchThreadId, siblings: readonly SiblingRosterEntry[]) {
    return this.persistence.writeSubagentRoster(threadId, siblings);
  }

  readRoster(threadId: WorkbenchThreadId) {
    return this.persistence.readSubagentRoster(threadId);
  }

  /** Local parents of a child that lives on `daemonId`. */
  parentsOfRemoteChild(daemonId: DaemonId, threadId: WorkbenchThreadId) {
    return this.persistence.readRemoteSubagentParents(daemonId, threadId);
  }

  writeShellPolicy(parentThreadId: WorkbenchThreadId, rules: readonly SubagentShellRule[]) {
    return this.persistence.writeSubagentShellPolicy(parentThreadId, rules);
  }

  readShellPolicy(parentThreadId: WorkbenchThreadId) {
    return this.persistence.readSubagentShellPolicy(parentThreadId);
  }

  writePushedShellRules(threadId: WorkbenchThreadId, rules: readonly SubagentShellLimitRule[]) {
    return this.persistence.writePushedSubagentShellRules(threadId, rules);
  }
}

