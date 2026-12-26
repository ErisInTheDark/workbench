/*
 * Exports:
 * - WorkbenchThreadAgentNameClaim: what a self-naming thread's naming attempt found.
 * - default WorkbenchThreadAgentNameStore: name a top-level thread or a task slice's run from its candidates, or rename it when
 *   the caller names its current name.
 */
import type Database from "better-sqlite3";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import {
  clashingAgentName, isChoosableAgentName, SETTLED_AGENT_NAME_HOLD_MS, type AgentNameHolder,
} from "workbench-shared/workbench/thread/agent-name";
import WorkbenchSubagentRelationshipRepository from "./WorkbenchSubagentRelationshipRepository";

export type WorkbenchThreadAgentNameClaim =
  /** The first candidate clashing with no name its scope holds is now the thread's name. */
  | { kind: "named"; name: string }
  /** Already named, and the candidates include that name. */
  | { kind: "kept"; name: string }
  /** Already named otherwise, and the call did not name that current name, so nothing changed. */
  | { kind: "locked"; name: string }
  | { kind: "taken" }
  /** Subagents other than task slice runs take their parent's name. */
  | { kind: "subagent" }
  | { kind: "missing" };

const key = (name: string) => name.toLocaleLowerCase();

/** Who a self-naming thread's name must not clash with, and how its name is written. */
interface NamingScope {
  holders: AgentNameHolder[];
  /** A run's Workbench-given provisional name is no name yet. */
  stored: string | undefined;
  write(name: string): void;
}

export default class WorkbenchThreadAgentNameStore {
  constructor(private readonly database: Database.Database) {}

  /** `currentName` renames: it must match the stored name, ignoring case, or the stored name stays. */
  claim(threadId: WorkbenchThreadId, candidates: readonly string[], at: number, currentName: string | null): WorkbenchThreadAgentNameClaim {
    // Settlement frees a name, so availability is read and taken in one transaction rather than held by a unique index.
    return this.database.transaction((): WorkbenchThreadAgentNameClaim => {
      const state = this.database.prepare("SELECT thread_kind FROM workbench_thread_states WHERE thread_id = ?")
        .get(threadId) as { thread_kind: "topLevel" | "subagent" } | undefined;
      if (!state) return { kind: "missing" };
      const scope = state.thread_kind === "topLevel" ? this.topLevelScope(threadId, at) : this.runScope(threadId, at);
      if (!scope) return { kind: "subagent" };
      const { stored } = scope;
      const renaming = stored !== undefined && currentName !== null && key(currentName) === key(stored);
      if (stored !== undefined && !renaming) {
        return { kind: candidates.some(candidate => key(candidate) === key(stored)) ? "kept" : "locked", name: stored };
      }
      const name = candidates.find(candidate => clashingAgentName(candidate, scope.holders, { kind: "chosen", at }) === undefined);
      if (name === undefined) return { kind: "taken" };
      if (name === stored) return { kind: "kept", name };
      scope.write(name);
      return { kind: "named", name };
    })();
  }

  private storedName(threadId: WorkbenchThreadId) {
    return (this.database.prepare("SELECT name FROM workbench_thread_agent_names WHERE thread_id = ?")
      .get(threadId) as { name: string } | undefined)?.name;
  }

  private topLevelScope(threadId: WorkbenchThreadId, at: number): NamingScope {
    const holders = (this.database.prepare(`
      SELECT agent.name, CASE WHEN COALESCE(lifecycle.settled, 0) = 0 THEN NULL ELSE retention.settled_at END AS settled_at
      FROM workbench_thread_agent_names agent
      JOIN workbench_thread_states state ON state.thread_id = agent.thread_id
      LEFT JOIN workbench_thread_lifecycle lifecycle ON lifecycle.thread_id = agent.thread_id
      LEFT JOIN workbench_thread_retention retention ON retention.thread_id = agent.thread_id
      WHERE state.thread_kind = 'topLevel' AND agent.thread_id <> ?
        AND (COALESCE(lifecycle.settled, 0) = 0 OR retention.settled_at > ?)
    `).all(threadId, at - SETTLED_AGENT_NAME_HOLD_MS) as Array<{ name: string; settled_at: number | null }>)
      .map(row => ({ name: row.name, settledAt: row.settled_at }));
    return {
      holders, stored: this.storedName(threadId),
      write: name => this.database.prepare(`
        INSERT INTO workbench_thread_agent_names(thread_id, name, named_at) VALUES (?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET name = excluded.name, named_at = excluded.named_at
      `).run(threadId, name, at),
    };
  }

  /** A pending task slice's run names itself among its parent's other children; other subagents have no scope. */
  private runScope(threadId: WorkbenchThreadId, at: number): NamingScope | null {
    const run = this.database.prepare(`
      SELECT slice.thread_id AS parent_thread_id FROM workbench_task_slices slice
      WHERE slice.state = 'pending' AND slice.run_thread_id = ?
    `).get(threadId) as { parent_thread_id: WorkbenchThreadId } | undefined;
    if (!run) return null;
    const relationships = new WorkbenchSubagentRelationshipRepository(this.database);
    const stored = this.storedName(threadId);
    return {
      holders: relationships.nameHolders(run.parent_thread_id, threadId),
      stored: stored !== undefined && isChoosableAgentName(stored) ? stored : undefined,
      write: name => relationships.renameChild(threadId, name, at),
    };
  }
}
