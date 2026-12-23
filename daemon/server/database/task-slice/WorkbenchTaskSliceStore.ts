/*
 * Exports:
 * - TaskSliceCommand: atomic reads and edits of the task slices one thread sliced up to the user.
 * - default WorkbenchTaskSliceStore: own, count and batch-read each thread's task slices and the paths they hold in SQLite.
 */
import type Database from "better-sqlite3";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchTaskSlice, WorkbenchTaskSliceState, WorkbenchTaskSliceStop } from "workbench-shared/workbench/thread/thread-task-slice";

export type TaskSliceCommand =
  | { kind: "read"; threadId: string }
  | { kind: "create"; slice: Omit<WorkbenchTaskSlice, "state" | "runThreadId" | "completedByThreadId"> }
  | { kind: "setRun"; threadId: string; sliceId: string; runThreadId: string | null }
  | { kind: "resolve"; threadId: string; sliceId: string; state: Exclude<WorkbenchTaskSliceState, "pending">; completedByThreadId: string | null };

interface SliceRow {
  id: string;
  thread_id: string;
  title: string;
  brief: string;
  stop_provider: string | null;
  stop_category: string | null;
  stop_explanation: string | null;
  state: WorkbenchTaskSliceState;
  run_thread_id: string | null;
  completed_by_thread_id: string | null;
  created_at: number;
}

const SELECT = `SELECT s.id, s.thread_id, s.title, s.brief, s.stop_provider, s.stop_category, s.stop_explanation, s.state,
  s.run_thread_id, s.completed_by_thread_id, s.created_at FROM workbench_task_slices s`;

export default class WorkbenchTaskSliceStore {
  constructor(private readonly database: Database.Database) {}

  /** How many pending slices each thread holds; threads without any are absent. */
  pendingCounts(): Record<string, number> {
    const rows = this.database.prepare("SELECT thread_id, COUNT(*) AS count FROM workbench_task_slices WHERE state = 'pending' GROUP BY thread_id")
      .all() as Array<{ thread_id: string; count: number }>;
    return Object.fromEntries(rows.map(({ thread_id: threadId, count }) => [threadId, count]));
  }

  /** Subagents running a pending slice now. */
  pendingRunThreadIds(): string[] {
    return (this.database.prepare("SELECT run_thread_id FROM workbench_task_slices WHERE state = 'pending' AND run_thread_id IS NOT NULL")
      .all() as Array<{ run_thread_id: string }>).map(row => row.run_thread_id);
  }

  /** The thread's slices after the command, pending first, then newest first. */
  execute(command: TaskSliceCommand): WorkbenchTaskSlice[] {
    return this.database.transaction(() => {
      if (command.kind === "create") {
        const { slice } = command;
        this.database.prepare(`INSERT INTO workbench_task_slices
          (id, thread_id, title, brief, stop_provider, stop_category, stop_explanation, state, run_thread_id, completed_by_thread_id, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?)`).run(
          slice.id, slice.threadId, slice.title, slice.brief,
          slice.stop?.provider ?? null, slice.stop?.category ?? null, slice.stop?.explanation ?? null, slice.createdAt,
        );
        const claim = this.database.prepare("INSERT INTO workbench_task_slice_claims (slice_id, path, position) VALUES (?, ?, ?)");
        [...new Set(slice.claims)].forEach((path, position) => claim.run(slice.id, path, position));
      }
      if (command.kind === "setRun") {
        this.#requirePending(command.threadId, command.sliceId);
        this.database.prepare("UPDATE workbench_task_slices SET run_thread_id = ? WHERE id = ?").run(command.runThreadId, command.sliceId);
      }
      if (command.kind === "resolve") {
        this.#requirePending(command.threadId, command.sliceId);
        this.database.prepare("UPDATE workbench_task_slices SET state = ?, run_thread_id = NULL, completed_by_thread_id = ? WHERE id = ?")
          .run(command.state, command.completedByThreadId, command.sliceId);
      }
      const threadId = command.kind === "create" ? command.slice.threadId : command.threadId;
      return this.readMany([threadId]).get(threadId) ?? [];
    })();
  }

  /** Each listed thread's slices in one read; threads without any are absent. */
  readMany(threadIds: readonly string[]): Map<string, WorkbenchTaskSlice[]> {
    const rows = this.database.prepare(`${SELECT} WHERE s.thread_id IN (SELECT value FROM json_each(?))
      ORDER BY s.thread_id, s.state = 'pending' DESC, s.created_at DESC`).all(JSON.stringify(threadIds)) as SliceRow[];
    const claims = this.database.prepare(`SELECT c.slice_id, c.path FROM workbench_task_slice_claims c
      JOIN workbench_task_slices s ON s.id = c.slice_id WHERE s.thread_id IN (SELECT value FROM json_each(?)) ORDER BY c.position`)
      .all(JSON.stringify(threadIds)) as Array<{ slice_id: string; path: string }>;
    const pathsBySlice = Map.groupBy(claims, claim => claim.slice_id);
    return new Map([...Map.groupBy(rows, row => row.thread_id)].map(([threadId, slices]) => [
      threadId, slices.map(row => toSlice(row, pathsBySlice.get(row.id)?.map(claim => claim.path) ?? [])),
    ]));
  }

  #requirePending(threadId: string, sliceId: string) {
    const row = this.database.prepare("SELECT state FROM workbench_task_slices WHERE id = ? AND thread_id = ?").get(sliceId, threadId) as
      { state: WorkbenchTaskSliceState } | undefined;
    if (!row) throw new Error("That task slice does not belong to this thread.");
    if (row.state !== "pending") throw new Error("That task slice is already resolved.");
  }
}

function toStop(row: SliceRow): WorkbenchTaskSliceStop | null {
  return row.stop_provider ? { provider: row.stop_provider, category: row.stop_category, explanation: row.stop_explanation } : null;
}

const toSlice = (row: SliceRow, claims: string[]): WorkbenchTaskSlice => ({
  id: row.id,
  threadId: WorkbenchThreadIdSchema.parse(row.thread_id),
  title: row.title,
  brief: row.brief,
  claims,
  stop: toStop(row),
  state: row.state,
  runThreadId: row.run_thread_id ? WorkbenchThreadIdSchema.parse(row.run_thread_id) : null,
  completedByThreadId: row.completed_by_thread_id ? WorkbenchThreadIdSchema.parse(row.completed_by_thread_id) : null,
  createdAt: row.created_at,
});
