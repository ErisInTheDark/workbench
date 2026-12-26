/*
 * Exports:
 * - default WorkbenchSubagentRelationshipRepository: transactionally own parent allocation and child membership, including reserved
 *   names until they become the child thread's agent name (and an adopted child's new name), the names a parent's children
 *   hold or recently held, which a new child's name must not clash with, each parent's forwarded children, children on other daemons (and which are unsettled), remote-parented children's sibling rosters, and parents' shell policies with the rules each child is capped by.
 */
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "workbench-shared/schema";
import type { WorkbenchSubagentRelationship } from "workbench-shared/types";
import { clashingAgentName, type AgentNameHolder, type AgentNameOrigin } from "workbench-shared/workbench/thread/agent-name";
import type { DaemonId, ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { SiblingRosterEntry } from "workbench-shared/workbench/network/network-remote-calls";
import type { WorkbenchStoredSubagent, WorkbenchSubagentReservation } from "../../subagents/workbench-subagent-record";
import {
  resolveSubagentShellRules, type SubagentShellLimitRule, type SubagentShellRule,
} from "../../lib/workbench/subagent/subagent-shell-policy";
import type { WorkbenchSubagentRelationshipRead, WorkbenchUnsettledRemoteChild } from "./workbench-thread-state-persistence";

type RelationshipRow = {
  id: string;
  parent_thread_id: WorkbenchThreadId;
  relationship_kind: "reserved" | "active";
  project_id: ProjectId;
  direct_subagent_index: number;
  created_at: number;
  updated_at: number;
  cwd: string | null;
  name: string | null;
  title: string | null;
  profile_id: string | null;
  profile_name: string | null;
  thread_id: WorkbenchThreadId | null;
  child_daemon_id: DaemonId | null;
  child_hostname: string | null;
  child_project_id: ProjectId | null;
  child_settled_at: number | null;
};

// A child's name is its reservation's until activation, then its thread's agent name, or the parent's record of a remote child.
const SELECT_RELATIONSHIPS = `
  SELECT relationship.*, metadata.cwd, COALESCE(reserved.name, agent.name, remote.name) AS name, metadata.title,
    metadata.profile_id, metadata.profile_name, COALESCE(active.thread_id, remote.thread_id) AS thread_id,
    remote.child_daemon_id, remote.child_hostname, remote.child_project_id, remote.settled_at AS child_settled_at
  FROM workbench_subagent_relationships relationship
  LEFT JOIN workbench_subagent_relationship_metadata metadata ON metadata.relationship_id = relationship.id
  LEFT JOIN workbench_reserved_subagent_relationships reserved ON reserved.relationship_id = relationship.id
  LEFT JOIN workbench_active_subagent_relationships active ON active.relationship_id = relationship.id
  LEFT JOIN workbench_thread_agent_names agent ON agent.thread_id = active.thread_id
  LEFT JOIN workbench_remote_subagent_relationships remote ON remote.relationship_id = relationship.id
`;

type RosterRow = { sibling_daemon_id: DaemonId; sibling_thread_id: WorkbenchThreadId; name: string };
type ShellRuleRow = { profile_id: string | null; pattern: string | null; limit_ms: number };

function readShellRule(row: ShellRuleRow): SubagentShellRule {
  return { profileId: row.profile_id, pattern: row.pattern, limitMs: row.limit_ms };
}

export default class WorkbenchSubagentRelationshipRepository {
  constructor(private readonly database: Database.Database) {}

  /** A project's relationships; without a parent filter, also its children whose parents live on other daemons. */
  read(query: WorkbenchSubagentRelationshipRead): WorkbenchSubagentRelationship[] {
    const conditions = ["relationship.project_id = ?", "relationship.relationship_kind = 'active'"];
    const values: string[] = [query.projectId];
    if (query.parentThreadId) {
      conditions.push("relationship.parent_thread_id = ?");
      values.push(query.parentThreadId);
    }
    const rows = this.database.prepare(`${SELECT_RELATIONSHIPS}
      WHERE ${conditions.join(" AND ")}
      ORDER BY relationship.created_at ${query.parentThreadId ? "DESC" : "ASC"}, active.thread_id
    `).all(...values) as RelationshipRow[];
    const local = rows.map(row => {
      const record = this.readRow(row);
      if (record.kind !== "active") throw new Error("Subagent read included a reservation.");
      const { kind: _kind, ...relationship } = record;
      return relationship;
    });
    return query.parentThreadId ? local : [...local, ...this.readRemoteParented(query.projectId)];
  }

  /** Local children of parents on other daemons, as relationships seen from the child's side. */
  private readRemoteParented(projectId: ProjectId): WorkbenchSubagentRelationship[] {
    const rows = this.database.prepare(`
      SELECT child.*, agent.name, state.title FROM workbench_remote_subagent_thread_states child
      JOIN workbench_thread_states state ON state.thread_id = child.thread_id
      JOIN workbench_thread_agent_names agent ON agent.thread_id = child.thread_id
      JOIN workbench_threads thread ON thread.id = child.thread_id
      WHERE thread.project_id = ? ORDER BY child.created_at, child.thread_id
    `).all(projectId) as Array<{
      thread_id: WorkbenchThreadId; parent_thread_id: WorkbenchThreadId; parent_daemon_id: DaemonId; parent_hostname: string;
      cwd: string; name: string; profile_id: string; profile_name: string; direct_subagent_index: number;
      created_at: number; updated_at: number; title: string;
    }>;
    return rows.map(row => ({
      threadId: row.thread_id, parentThreadId: row.parent_thread_id, projectId, cwd: row.cwd,
      name: row.name, title: row.title, profileId: row.profile_id, profileName: row.profile_name,
      directSubagentIndex: row.direct_subagent_index, createdAt: row.created_at, updatedAt: row.updated_at,
      parent: { daemonId: row.parent_daemon_id, hostname: row.parent_hostname },
    }));
  }

  getOwnedMany(parentThreadId: WorkbenchThreadId, projectId: ProjectId, threadIds: readonly WorkbenchThreadId[]) {
    return this.database.transaction(() => {
      const records = threadIds.map(threadId => this.getOwned(parentThreadId, projectId, threadId));
      return records.every((record): record is WorkbenchSubagentRelationship => record !== null) ? records : null;
    })();
  }

  /**
   * Every name the parent's children hold, with when each settled: reservations and unsettled children are live; a local
   * child settled at an unrecorded time reads as long settled; a remote child's settlement is known once its daemon reports it.
   */
  nameHolders(parentThreadId: WorkbenchThreadId, exceptThreadId: WorkbenchThreadId | null = null): AgentNameHolder[] {
    return (this.database.prepare(`
      SELECT COALESCE(reserved.name, agent.name, remote.name) AS name,
        CASE WHEN relationship.relationship_kind = 'reserved' THEN NULL
          WHEN remote.relationship_id IS NOT NULL THEN remote.settled_at
          WHEN COALESCE(lifecycle.settled, 0) = 0 THEN NULL
          ELSE COALESCE(retention.settled_at, 0) END AS settled_at
      FROM workbench_subagent_relationships relationship
      LEFT JOIN workbench_reserved_subagent_relationships reserved ON reserved.relationship_id = relationship.id
      LEFT JOIN workbench_active_subagent_relationships active ON active.relationship_id = relationship.id
      LEFT JOIN workbench_thread_agent_names agent ON agent.thread_id = active.thread_id
      LEFT JOIN workbench_thread_lifecycle lifecycle ON lifecycle.thread_id = active.thread_id
      LEFT JOIN workbench_thread_retention retention ON retention.thread_id = active.thread_id
      LEFT JOIN workbench_remote_subagent_relationships remote ON remote.relationship_id = relationship.id
      WHERE relationship.parent_thread_id = ? ${exceptThreadId ? "AND COALESCE(active.thread_id, remote.thread_id) IS NOT ?" : ""}
    `).all(parentThreadId, ...exceptThreadId ? [exceptThreadId] : []) as Array<{ name: string | null; settled_at: number | null }>)
      .flatMap(row => row.name === null ? [] : [{ name: row.name, settledAt: row.settled_at }]);
  }

  reserve(record: Omit<WorkbenchSubagentReservation, "directSubagentIndex">, origin: AgentNameOrigin): WorkbenchSubagentReservation {
    z.uuid().parse(record.reservationId);
    return this.database.transaction(() => {
      const clash = clashingAgentName(record.name, this.nameHolders(record.parentThreadId), origin);
      if (clash !== undefined) {
        throw new Error(origin.kind === "chosen"
          ? `Subagent name ${record.name} is too close to ${clash}, which one of your subagents holds or settled within a week.`
          : `Subagent name is already in use by this parent: ${record.name}`);
      }
      this.database.prepare(`
        INSERT INTO workbench_subagent_parents(parent_thread_id, next_direct_subagent_index)
        VALUES (?, 0) ON CONFLICT(parent_thread_id) DO NOTHING
      `).run(record.parentThreadId);
      const { next_direct_subagent_index: directSubagentIndex } = this.database.prepare(`
        SELECT next_direct_subagent_index FROM workbench_subagent_parents WHERE parent_thread_id = ?
      `).get(record.parentThreadId) as { next_direct_subagent_index: number };
      if (!Number.isSafeInteger(directSubagentIndex + 1)) throw new Error("Subagent allocation index is exhausted.");
      const reserved = { ...record, directSubagentIndex };
      this.insert({ ...reserved, kind: "reserved" }, record.reservationId);
      this.database.prepare(`
        UPDATE workbench_subagent_parents SET next_direct_subagent_index = ? WHERE parent_thread_id = ?
      `).run(directSubagentIndex + 1, record.parentThreadId);
      return reserved;
    })();
  }

  activate(parentThreadId: WorkbenchThreadId, reservationId: string, record: WorkbenchSubagentRelationship) {
    this.database.transaction(() => {
      const reserved = this.database.prepare(`
        SELECT parent_thread_id, project_id, relationship_kind, direct_subagent_index
        FROM workbench_subagent_relationships WHERE id = ?
      `).get(reservationId) as Pick<RelationshipRow, "parent_thread_id" | "project_id" | "relationship_kind" | "direct_subagent_index"> | undefined;
      if (!reserved || reserved.relationship_kind !== "reserved"
        || reserved.parent_thread_id !== parentThreadId || record.parentThreadId !== parentThreadId
        || reserved.project_id !== record.projectId || reserved.direct_subagent_index !== record.directSubagentIndex) {
        throw new Error("Subagent activation does not match its reservation.");
      }
      this.database.prepare("DELETE FROM workbench_reserved_subagent_relationships WHERE relationship_id = ?").run(reservationId);
      this.database.prepare(`
        UPDATE workbench_subagent_relationships SET relationship_kind = 'active', name_key = ?, created_at = ?, updated_at = ?
        WHERE id = ?
      `).run(record.name.toLocaleLowerCase(), record.createdAt, record.updatedAt, reservationId);
      this.writeMetadata(reservationId, record);
      this.writeMembership(reservationId, record);
    })();
  }

  /** Records what a remote child's daemon last reported about its settlement. */
  setRemoteSettled(parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId, settledAt: number | null) {
    return this.database.prepare(`
      UPDATE workbench_remote_subagent_relationships SET settled_at = ?
      WHERE thread_id = ? AND relationship_id IN (SELECT id FROM workbench_subagent_relationships WHERE parent_thread_id = ?)
    `).run(settledAt, threadId, parentThreadId).changes > 0;
  }

  /** Local parents of one child living on another daemon (or in another folder of this one). */
  parentsOfRemoteChild(daemonId: DaemonId, threadId: WorkbenchThreadId): WorkbenchThreadId[] {
    return (this.database.prepare(`
      SELECT relationship.parent_thread_id FROM workbench_remote_subagent_relationships remote
      JOIN workbench_subagent_relationships relationship ON relationship.id = remote.relationship_id
      WHERE remote.child_daemon_id = ? AND remote.thread_id = ?
    `).all(daemonId, threadId) as Array<{ parent_thread_id: WorkbenchThreadId }>).map(row => row.parent_thread_id);
  }

  /** Local parents' children in other folders or on other daemons not yet known settled; one parent's alone with `parentThreadId`. */
  unsettledRemoteChildren(parentThreadId?: WorkbenchThreadId): WorkbenchUnsettledRemoteChild[] {
    const rows = this.database.prepare(`
      SELECT relationship.parent_thread_id, remote.thread_id, remote.child_daemon_id FROM workbench_remote_subagent_relationships remote
      JOIN workbench_subagent_relationships relationship ON relationship.id = remote.relationship_id
      WHERE remote.settled_at IS NULL ${parentThreadId ? "AND relationship.parent_thread_id = ?" : ""}
      ORDER BY relationship.parent_thread_id, relationship.direct_subagent_index
    `).all(...parentThreadId ? [parentThreadId] : []) as Array<{
      parent_thread_id: WorkbenchThreadId; thread_id: WorkbenchThreadId; child_daemon_id: DaemonId;
    }>;
    return rows.map(row => ({ parentThreadId: row.parent_thread_id, threadId: row.thread_id, daemonId: row.child_daemon_id }));
  }

  /** `unsettledRemoteChildren`' ids by parent. */
  remoteChildIds(parentThreadId?: WorkbenchThreadId): Record<string, WorkbenchThreadId[]> {
    const byParent: Record<string, WorkbenchThreadId[]> = {};
    for (const child of this.unsettledRemoteChildren(parentThreadId)) (byParent[child.parentThreadId] ??= []).push(child.threadId);
    return byParent;
  }

  /** The parent daemon of every local child whose parent lives elsewhere. */
  /** Each local parent's unsettled forwarded children in its own folder, oldest first. */
  forwardedChildIds(): Record<string, WorkbenchThreadId[]> {
    const rows = this.database.prepare(`
      SELECT child.parent_thread_id, child.thread_id FROM workbench_subagent_thread_states child
      LEFT JOIN workbench_thread_lifecycle lifecycle ON lifecycle.thread_id = child.thread_id
      WHERE child.pinned = 1 AND COALESCE(lifecycle.settled, 0) = 0 ORDER BY child.created_at, child.thread_id
    `).all() as Array<{ parent_thread_id: WorkbenchThreadId; thread_id: WorkbenchThreadId }>;
    const children: Record<string, WorkbenchThreadId[]> = {};
    for (const row of rows) (children[row.parent_thread_id] ??= []).push(row.thread_id);
    return children;
  }

  remoteParentDaemonIds(): Record<string, DaemonId> {
    const rows = this.database.prepare("SELECT thread_id, parent_daemon_id FROM workbench_remote_subagent_thread_states")
      .all() as Array<{ thread_id: string; parent_daemon_id: DaemonId }>;
    return Object.fromEntries(rows.map(row => [row.thread_id, row.parent_daemon_id]));
  }

  /** Replaces a remote-parented child's sibling roster with the parent's latest snapshot. */
  writeRoster(threadId: WorkbenchThreadId, siblings: readonly SiblingRosterEntry[]) {
    this.database.transaction(() => {
      if (!this.database.prepare("SELECT 1 FROM workbench_remote_subagent_thread_states WHERE thread_id = ?").get(threadId)) {
        throw new Error("That thread is not a subagent of a remote parent.");
      }
      this.database.prepare("DELETE FROM workbench_remote_subagent_siblings WHERE thread_id = ?").run(threadId);
      const insert = this.database.prepare(`INSERT OR IGNORE INTO workbench_remote_subagent_siblings
        (thread_id, sibling_daemon_id, sibling_thread_id, name, name_key) VALUES (?, ?, ?, ?, ?)`);
      for (const sibling of siblings) {
        if (sibling.threadId !== threadId) insert.run(threadId, sibling.daemonId, sibling.threadId, sibling.name, sibling.name.toLocaleLowerCase());
      }
    })();
  }

  readRoster(threadId: WorkbenchThreadId): SiblingRosterEntry[] {
    return (this.database.prepare(`SELECT sibling_daemon_id, sibling_thread_id, name FROM workbench_remote_subagent_siblings
      WHERE thread_id = ? ORDER BY name_key`).all(threadId) as RosterRow[])
      .map(row => ({ daemonId: row.sibling_daemon_id, threadId: row.sibling_thread_id, name: row.name }));
  }

  /** Replaces a parent's whole shell policy; a parent with no children yet gets its parent row now. */
  writeShellPolicy(parentThreadId: WorkbenchThreadId, rules: readonly SubagentShellRule[]) {
    this.database.transaction(() => {
      this.database.prepare(`
        INSERT INTO workbench_subagent_parents(parent_thread_id, next_direct_subagent_index)
        VALUES (?, 0) ON CONFLICT(parent_thread_id) DO NOTHING
      `).run(parentThreadId);
      this.database.prepare("DELETE FROM workbench_subagent_shell_rules WHERE parent_thread_id = ?").run(parentThreadId);
      const insert = this.database.prepare(`INSERT INTO workbench_subagent_shell_rules
        (parent_thread_id, position, profile_id, pattern, limit_ms) VALUES (?, ?, ?, ?, ?)`);
      rules.forEach((rule, position) => insert.run(parentThreadId, position, rule.profileId, rule.pattern, rule.limitMs));
    })();
  }

  readShellPolicy(parentThreadId: WorkbenchThreadId): SubagentShellRule[] {
    return (this.database.prepare(`SELECT profile_id, pattern, limit_ms FROM workbench_subagent_shell_rules
      WHERE parent_thread_id = ? ORDER BY position`).all(parentThreadId) as ShellRuleRow[]).map(readShellRule);
  }

  /** Replaces the rules a remote parent resolved for one of this daemon's children. */
  writePushedShellRules(threadId: WorkbenchThreadId, rules: readonly SubagentShellLimitRule[]) {
    this.database.transaction(() => {
      if (!this.database.prepare("SELECT 1 FROM workbench_remote_subagent_thread_states WHERE thread_id = ?").get(threadId)) {
        throw new Error("That thread is not a subagent of a remote parent.");
      }
      this.database.prepare("DELETE FROM workbench_remote_subagent_shell_rules WHERE thread_id = ?").run(threadId);
      const insert = this.database.prepare(`INSERT INTO workbench_remote_subagent_shell_rules
        (thread_id, position, pattern, limit_ms, label) VALUES (?, ?, ?, ?, ?)`);
      rules.forEach((rule, position) => insert.run(threadId, position, rule.pattern, rule.limitMs, rule.label));
    })();
  }

  /** The rules capping a subagent's commands in match order: its local parent's for its profile, or what its remote parent pushed. */
  readShellLimitRules(threadId: WorkbenchThreadId): SubagentShellLimitRule[] {
    const local = this.database.prepare(`
      SELECT relationship.parent_thread_id, metadata.profile_id FROM workbench_active_subagent_relationships active
      JOIN workbench_subagent_relationships relationship ON relationship.id = active.relationship_id
      JOIN workbench_subagent_relationship_metadata metadata ON metadata.relationship_id = relationship.id
      WHERE active.thread_id = ?
    `).get(threadId) as { parent_thread_id: WorkbenchThreadId; profile_id: string } | undefined;
    if (local) return resolveSubagentShellRules(this.readShellPolicy(local.parent_thread_id), local.profile_id);
    return (this.database.prepare(`SELECT pattern, limit_ms, label FROM workbench_remote_subagent_shell_rules
      WHERE thread_id = ? ORDER BY position`).all(threadId) as Array<{ pattern: string | null; limit_ms: number; label: string }>)
      .map(row => ({ pattern: row.pattern, limitMs: row.limit_ms, label: row.label }));
  }

  /** An adopted child takes the name its new parent gave it, and a task slice's run the name it chose. */
  renameChild(threadId: WorkbenchThreadId, name: string, at: number) {
    this.database.prepare(`
      INSERT INTO workbench_thread_agent_names(thread_id, name, named_at) VALUES (?, ?, ?)
      ON CONFLICT(thread_id) DO UPDATE SET name = excluded.name, named_at = excluded.named_at
    `).run(threadId, name, at);
    this.database.prepare(`
      UPDATE workbench_subagent_relationships SET name_key = ?
      WHERE id IN (SELECT relationship_id FROM workbench_active_subagent_relationships WHERE thread_id = ?)
    `).run(name.toLocaleLowerCase(), threadId);
  }

  remove(parentThreadId: WorkbenchThreadId, identifier: string) {
    return this.database.prepare(`
      DELETE FROM workbench_subagent_relationships WHERE parent_thread_id = ? AND (
        (relationship_kind = 'reserved' AND id = ?) OR id IN (
          SELECT relationship_id FROM workbench_active_subagent_relationships WHERE thread_id = ?
          UNION SELECT relationship_id FROM workbench_remote_subagent_relationships WHERE thread_id = ?
        )
      )
    `).run(parentThreadId, identifier, identifier, identifier).changes > 0;
  }

  getOwned(parentThreadId: WorkbenchThreadId, projectId: ProjectId, threadId: WorkbenchThreadId): WorkbenchSubagentRelationship | null {
    const row = this.database.prepare(`${SELECT_RELATIONSHIPS}
      WHERE relationship.parent_thread_id = ? AND relationship.project_id = ? AND COALESCE(active.thread_id, remote.thread_id) = ?
    `).get(parentThreadId, projectId, threadId) as RelationshipRow | undefined;
    if (!row) return null;
    const record = this.readRow(row);
    if (record.kind !== "active") throw new Error("Subagent membership is incomplete.");
    const { kind: _kind, ...relationship } = record;
    return relationship;
  }

  readParent(parentThreadId: WorkbenchThreadId) {
    const parent = this.database.prepare(`
      SELECT next_direct_subagent_index FROM workbench_subagent_parents WHERE parent_thread_id = ?
    `).get(parentThreadId) as { next_direct_subagent_index: number } | undefined;
    if (!parent) return null;
    const rows = this.database.prepare(`${SELECT_RELATIONSHIPS}
      WHERE relationship.parent_thread_id = ? ORDER BY relationship.direct_subagent_index
    `).all(parentThreadId) as RelationshipRow[];
    return {
      parentThreadId, nextDirectSubagentIndex: parent.next_direct_subagent_index,
      relationships: rows.map((row) => this.readRow(row)),
    };
  }

  importParent(input: {
    parentThreadId: WorkbenchThreadId;
    nextDirectSubagentIndex: number;
    relationships: readonly WorkbenchStoredSubagent[];
  }) {
    const { parentThreadId, nextDirectSubagentIndex, relationships } = input;
    if (!Number.isSafeInteger(nextDirectSubagentIndex) || nextDirectSubagentIndex < 0
      || relationships.some((record) => record.parentThreadId !== parentThreadId
        || !Number.isSafeInteger(record.directSubagentIndex) || record.directSubagentIndex < 0
        || record.directSubagentIndex >= nextDirectSubagentIndex)) {
      throw new Error("Subagent import has inconsistent parent allocation.");
    }
    this.database.transaction(() => {
      this.database.prepare(`
        INSERT INTO workbench_subagent_parents(parent_thread_id, next_direct_subagent_index) VALUES (?, ?)
      `).run(parentThreadId, nextDirectSubagentIndex);
      for (const record of relationships) {
        this.insert(record, record.kind === "reserved" ? z.uuid().parse(record.reservationId) : randomUUID());
      }
    })();
  }

  private insert(record: WorkbenchStoredSubagent, id: string) {
    this.database.prepare(`
      INSERT INTO workbench_subagent_relationships(
        id, parent_thread_id, relationship_kind, project_id, name_key, direct_subagent_index, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, record.parentThreadId, record.kind, record.projectId, record.name.toLocaleLowerCase(),
      record.directSubagentIndex, record.createdAt, record.updatedAt,
    );
    this.writeMetadata(id, record);
    if (record.kind === "active") this.writeMembership(id, record);
    else {
      this.database.prepare(`
        INSERT INTO workbench_reserved_subagent_relationships(relationship_id, relationship_kind, name) VALUES (?, 'reserved', ?)
      `).run(id, record.name);
    }
  }

  /** A local child references its thread, whose agent name is permanent once set; a remote child is named by its daemon. */
  private writeMembership(id: string, record: WorkbenchSubagentRelationship) {
    if (!record.location) {
      this.database.prepare(`
        INSERT INTO workbench_active_subagent_relationships(relationship_id, relationship_kind, thread_id)
        VALUES (?, 'active', ?)
      `).run(id, record.threadId);
      this.database.prepare(`
        INSERT OR IGNORE INTO workbench_thread_agent_names(thread_id, name, named_at) VALUES (?, ?, ?)
      `).run(record.threadId, record.name, record.updatedAt);
      return;
    }
    this.database.prepare(`
      INSERT INTO workbench_remote_subagent_relationships(
        relationship_id, relationship_kind, child_daemon_id, child_hostname, child_project_id, thread_id, settled_at, name
      ) VALUES (?, 'active', ?, ?, ?, ?, ?, ?)
    `).run(
      id, record.location.daemonId, record.location.hostname, record.location.projectId, record.threadId,
      record.location.settledAt, record.name,
    );
  }

  private writeMetadata(id: string, record: Omit<WorkbenchSubagentRelationship, "threadId" | "location">) {
    this.database.prepare(`
      INSERT INTO workbench_subagent_relationship_metadata(relationship_id, cwd, title, profile_id, profile_name)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT(relationship_id) DO UPDATE SET
        cwd = excluded.cwd, title = excluded.title, profile_id = excluded.profile_id, profile_name = excluded.profile_name
    `).run(id, record.cwd, record.title, record.profileId, record.profileName);
  }

  private readRow(row: RelationshipRow): WorkbenchStoredSubagent {
    if (row.cwd === null || row.name === null || row.title === null
      || row.profile_id === null || row.profile_name === null
      || (row.relationship_kind === "active") !== (row.thread_id !== null)) {
      throw new Error("Subagent relationship has incomplete metadata or membership.");
    }
    const metadata = {
      parentThreadId: row.parent_thread_id, projectId: row.project_id, directSubagentIndex: row.direct_subagent_index,
      createdAt: row.created_at, updatedAt: row.updated_at,
      cwd: row.cwd, name: row.name, title: row.title, profileId: row.profile_id, profileName: row.profile_name,
    };
    const location = row.child_daemon_id && row.child_hostname !== null && row.child_project_id
      ? { daemonId: row.child_daemon_id, hostname: row.child_hostname, projectId: row.child_project_id, settledAt: row.child_settled_at }
      : null;
    return row.relationship_kind === "reserved"
      ? { ...metadata, kind: "reserved", reservationId: row.id }
      : { ...metadata, kind: "active", threadId: row.thread_id!, ...(location ? { location } : {}) };
  }
}
