/*
 * Exports:
 * - ThreadGrantCommand: atomic reads and edits of the standing grants the user's Always answers gave this daemon's threads.
 * - default WorkbenchThreadGrantStore: own each thread's grants in SQLite; re-granting a subject reactivates its row.
 */
import type Database from "better-sqlite3";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import {
  ThreadGrant, ThreadGrantSchema, ThreadGrantSubjectSchema, type ThreadGrantSubject,
} from "workbench-shared/workbench/thread/thread-grants";

export type ThreadGrantCommand =
  | { kind: "read"; threadId: string }
  | { kind: "record"; threadId: string; id: string; grantedAt: number; subject: ThreadGrantSubject }
  | { kind: "revoke"; threadId: string; grantId: string; revokedAt: number };

interface GrantRow {
  id: string;
  thread_id: string;
  subject: string;
  granted_at: number;
  revoked_at: number | null;
}

export default class WorkbenchThreadGrantStore {
  constructor(private readonly database: Database.Database) {}

  execute(command: ThreadGrantCommand): ThreadGrant[] {
    return this.database.transaction(() => {
      if (command.kind === "record") {
        this.database.prepare(`INSERT INTO workbench_thread_grants (id, thread_id, subject_key, subject, granted_at, revoked_at)
          VALUES (?, ?, ?, ?, ?, NULL)
          ON CONFLICT (thread_id, subject_key) DO UPDATE SET granted_at = excluded.granted_at, revoked_at = NULL, subject = excluded.subject`)
          .run(command.id, command.threadId, ThreadGrant.key(command.subject), JSON.stringify(command.subject), command.grantedAt);
      }
      if (command.kind === "revoke") {
        this.database.prepare("UPDATE workbench_thread_grants SET revoked_at = ? WHERE id = ? AND thread_id = ? AND revoked_at IS NULL")
          .run(command.revokedAt, command.grantId, command.threadId);
      }
      return this.readMany([command.threadId]).get(command.threadId) ?? [];
    })();
  }

  /** Each listed thread's grants in grant order; threads without any are absent. */
  readMany(threadIds: readonly string[]): Map<string, ThreadGrant[]> {
    const rows = this.database.prepare(`SELECT id, thread_id, subject, granted_at, revoked_at FROM workbench_thread_grants
      WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY thread_id, granted_at`).all(JSON.stringify(threadIds)) as GrantRow[];
    return new Map([...Map.groupBy(rows, row => row.thread_id)].map(([threadId, entries]) => [threadId, entries.flatMap(toGrant)]));
  }
}

function toGrant(row: GrantRow): ThreadGrant[] {
  let subject: unknown = null;
  try { subject = JSON.parse(row.subject); } catch { /* A corrupt row drops only itself. */ }
  const parsed = conformToZodSchema(ThreadGrantSubjectSchema.nullable(), subject, null).data;
  if (!parsed) return [];
  return [ThreadGrantSchema.parse({ id: row.id, subject: parsed, grantedAt: row.granted_at, revokedAt: row.revoked_at })];
}
