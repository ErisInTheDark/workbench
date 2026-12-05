/*
 * Exports:
 * - ThreadWorkflowSettingsCommand: atomic reads and edits of one thread's stored process documents and tool guards.
 * - ThreadWorkflowSettingsResult: the thread's stored settings after one command (null while it has none stored), and whether a
 *   guard replacement applied.
 * - default WorkbenchThreadWorkflowSettingsStore: own threads' process documents and tool guards in typed SQLite rows.
 */
import type Database from "better-sqlite3";
import type { ThreadToolGuard, ThreadWorkflowSettings } from "workbench-shared/workbench/thread/workflow-modes";

export type ThreadWorkflowSettingsCommand =
  | { kind: "read"; threadId: string }
  /** Stores converted settings only while the thread has none stored, so a racing write is never overwritten. */
  | { kind: "seed"; threadId: string; settings: ThreadWorkflowSettings; at: number }
  /** Replaces the given lists; a thread with nothing stored starts from empty ones. */
  | { kind: "write"; threadId: string; processDocuments?: readonly string[]; guards?: readonly ThreadToolGuard[]; at: number }
  /** Replaces the guards only while they still equal `expected`, so concurrent callers apply one replacement between them. */
  | { kind: "replaceGuards"; threadId: string; expected: readonly ThreadToolGuard[]; next: readonly ThreadToolGuard[]; at: number };

export interface ThreadWorkflowSettingsResult {
  settings: ThreadWorkflowSettings | null;
  replaced: boolean;
}

interface GuardToolRow { guard_position: number; tool: string }

export default class WorkbenchThreadWorkflowSettingsStore {
  constructor(private readonly database: Database.Database) {}

  execute(command: ThreadWorkflowSettingsCommand): ThreadWorkflowSettingsResult {
    return this.database.transaction((): ThreadWorkflowSettingsResult => {
      const current = this.read(command.threadId);
      switch (command.kind) {
        case "read":
          return { settings: current, replaced: false };
        case "seed":
          if (current) return { settings: current, replaced: false };
          this.store(command.threadId, command.settings, command.at);
          break;
        case "write":
          this.store(command.threadId, {
            processDocuments: command.processDocuments ?? current?.processDocuments ?? [],
            guards: command.guards ?? current?.guards ?? [],
          }, command.at);
          break;
        case "replaceGuards":
          if (!current || JSON.stringify(current.guards) !== JSON.stringify(command.expected)) return { settings: current, replaced: false };
          this.store(command.threadId, { ...current, guards: command.next }, command.at);
          return { settings: this.read(command.threadId), replaced: true };
      }
      return { settings: this.read(command.threadId), replaced: false };
    })();
  }

  private read(threadId: string): ThreadWorkflowSettings | null {
    const stored = this.database.prepare("SELECT 1 FROM workbench_thread_workflow_settings WHERE thread_id = ?").get(threadId);
    if (!stored) return null;
    const processDocuments = this.database.prepare("SELECT path FROM workbench_thread_process_documents WHERE thread_id = ? ORDER BY position")
      .pluck().all(threadId) as string[];
    const commands = this.database.prepare("SELECT command FROM workbench_thread_tool_guards WHERE thread_id = ? ORDER BY position")
      .pluck().all(threadId) as string[];
    const tools = Map.groupBy(this.database.prepare(`SELECT guard_position, tool FROM workbench_thread_tool_guard_tools
      WHERE thread_id = ? ORDER BY guard_position, position`).all(threadId) as GuardToolRow[], row => row.guard_position);
    return {
      processDocuments,
      guards: commands.map((command, position) => ({ tools: (tools.get(position) ?? []).map(row => row.tool), command })),
    };
  }

  /** Children cascade from the settings row, so replacing it clears every list before rewriting both. */
  private store(threadId: string, settings: ThreadWorkflowSettings, at: number) {
    this.database.prepare("DELETE FROM workbench_thread_workflow_settings WHERE thread_id = ?").run(threadId);
    this.database.prepare("INSERT INTO workbench_thread_workflow_settings (thread_id, updated_at) VALUES (?, ?)").run(threadId, at);
    const insertDocument = this.database.prepare("INSERT INTO workbench_thread_process_documents (thread_id, position, path) VALUES (?, ?, ?)");
    settings.processDocuments.forEach((path, position) => insertDocument.run(threadId, position, path));
    const insertGuard = this.database.prepare("INSERT INTO workbench_thread_tool_guards (thread_id, position, command) VALUES (?, ?, ?)");
    const insertTool = this.database.prepare(`INSERT INTO workbench_thread_tool_guard_tools
      (thread_id, guard_position, position, tool) VALUES (?, ?, ?, ?)`);
    settings.guards.forEach((guard, position) => {
      insertGuard.run(threadId, position, guard.command);
      guard.tools.forEach((tool, toolPosition) => insertTool.run(threadId, position, toolPosition, tool));
    });
  }
}
