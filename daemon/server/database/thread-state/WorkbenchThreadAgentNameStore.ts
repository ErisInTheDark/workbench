/*
 * Exports:
 * - WorkbenchThreadAgentNameClaim: what a top-level thread's naming attempt found.
 * - default WorkbenchThreadAgentNameStore: name a top-level thread from its candidates, or rename it when the caller names its
 *   current name.
 */
import type Database from "better-sqlite3";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";

export type WorkbenchThreadAgentNameClaim =
  /** The first candidate no other unsettled top-level thread holds is now the thread's name. */
  | { kind: "named"; name: string }
  /** Already named, and the candidates include that name. */
  | { kind: "kept"; name: string }
  /** Already named otherwise, and the call did not name that current name, so nothing changed. */
  | { kind: "locked"; name: string }
  | { kind: "taken" }
  /** Subagents take their parent's name. */
  | { kind: "subagent" }
  | { kind: "missing" };

const key = (name: string) => name.toLocaleLowerCase();

export default class WorkbenchThreadAgentNameStore {
  constructor(private readonly database: Database.Database) {}

  /** `currentName` renames: it must match the stored name, ignoring case, or the stored name stays. */
  claim(threadId: WorkbenchThreadId, candidates: readonly string[], at: number, currentName: string | null): WorkbenchThreadAgentNameClaim {
    // Settlement frees a name, so availability is read and taken in one transaction rather than held by a unique index.
    return this.database.transaction((): WorkbenchThreadAgentNameClaim => {
      const state = this.database.prepare("SELECT thread_kind FROM workbench_thread_states WHERE thread_id = ?")
        .get(threadId) as { thread_kind: "topLevel" | "subagent" } | undefined;
      if (!state) return { kind: "missing" };
      if (state.thread_kind === "subagent") return { kind: "subagent" };
      const stored = this.database.prepare("SELECT name FROM workbench_thread_agent_names WHERE thread_id = ?")
        .get(threadId) as { name: string } | undefined;
      const renaming = stored !== undefined && currentName !== null && key(currentName) === key(stored.name);
      if (stored && !renaming) {
        return { kind: candidates.some(candidate => key(candidate) === key(stored.name)) ? "kept" : "locked", name: stored.name };
      }
      const held = new Set((this.database.prepare(`
        SELECT agent.name FROM workbench_thread_agent_names agent
        JOIN workbench_thread_states state ON state.thread_id = agent.thread_id
        LEFT JOIN workbench_thread_lifecycle lifecycle ON lifecycle.thread_id = agent.thread_id
        WHERE state.thread_kind = 'topLevel' AND COALESCE(lifecycle.settled, 0) = 0 AND agent.thread_id <> ?
      `).all(threadId) as Array<{ name: string }>).map(row => key(row.name)));
      const name = candidates.find(candidate => !held.has(key(candidate)));
      if (name === undefined) return { kind: "taken" };
      if (stored && name === stored.name) return { kind: "kept", name };
      this.database.prepare(`
        INSERT INTO workbench_thread_agent_names(thread_id, name, named_at) VALUES (?, ?, ?)
        ON CONFLICT(thread_id) DO UPDATE SET name = excluded.name, named_at = excluded.named_at
      `).run(threadId, name, at);
      return { kind: "named", name };
    })();
  }
}
