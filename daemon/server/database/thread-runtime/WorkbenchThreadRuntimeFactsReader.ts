/*
 * Exports:
 * - WorkbenchThreadRuntimeFacts: one thread's stored runtime facts: goal, skills, todos, addressed feedback, task slices, network history, MCP event
 *   subscriptions, usage and latest turn.
 * - default WorkbenchThreadRuntimeFactsReader: read many threads' runtime facts in one transaction through their owning stores.
 */
import type Database from "better-sqlite3";
import type { WorkbenchThreadGoal } from "workbench-shared/workbench/thread/thread-goal";
import type { WorkbenchThreadSkill } from "workbench-shared/workbench/thread/thread-skill-state";
import type { WorkbenchThreadTodo } from "workbench-shared/workbench/thread/thread-todo";
import type { WorkbenchThreadAddressedFeedback } from "workbench-shared/workbench/thread/thread-addressed-feedback";
import type { NetworkHistoryEntry } from "workbench-shared/workbench/network/network-access";
import type { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import { projectWorkbenchTranscriptTurnRow } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import WorkbenchThreadGoalStore from "../goals/WorkbenchThreadGoalStore.ts";
import WorkbenchThreadSkillStore from "../skills/WorkbenchThreadSkillStore.ts";
import WorkbenchThreadTodoStore from "../todos/WorkbenchThreadTodoStore.ts";
import WorkbenchThreadAddressedFeedbackStore from "../feedback/WorkbenchThreadAddressedFeedbackStore.ts";
import WorkbenchTaskSliceStore from "../task-slice/WorkbenchTaskSliceStore.ts";
import type { WorkbenchTaskSlice } from "workbench-shared/workbench/thread/thread-task-slice";
import WorkbenchNetworkHistoryStore from "../../network/WorkbenchNetworkHistoryStore.ts";
import type WorkbenchTranscriptRepository from "../transcript/WorkbenchTranscriptRepository.ts";

export interface WorkbenchThreadRuntimeFacts {
  threadId: string;
  goal: WorkbenchThreadGoal | null;
  skills: WorkbenchThreadSkill[];
  todos: WorkbenchThreadTodo[];
  addressedFeedback: WorkbenchThreadAddressedFeedback[];
  taskSlices: WorkbenchTaskSlice[];
  networkHistory: NetworkHistoryEntry[];
  eventSubscriptions: WorkbenchThreadEventSubscription[];
  tokenUsage: ThreadTokenUsage | null;
  latestTurn: Turn | null;
}

export default class WorkbenchThreadRuntimeFactsReader {
  constructor(
    private readonly database: Database.Database,
    private readonly transcript: Pick<WorkbenchTranscriptRepository, "readContextUsages" | "readLatestTurns">,
  ) {}

  /** Facts for every listed thread, in order; threads with no stored facts read as empty. */
  read(threadIds: readonly string[]): WorkbenchThreadRuntimeFacts[] {
    return this.database.transaction(() => {
      const ids = [...new Set(threadIds)];
      const goals = new WorkbenchThreadGoalStore(this.database).readMany(ids);
      const skills = new WorkbenchThreadSkillStore(this.database).readMany(ids);
      const todos = new WorkbenchThreadTodoStore(this.database).readMany(ids);
      const feedback = new WorkbenchThreadAddressedFeedbackStore(this.database).readMany(ids);
      const slices = new WorkbenchTaskSliceStore(this.database).readMany(ids);
      const network = new WorkbenchNetworkHistoryStore(this.database).readMany(ids);
      const subscriptions = this.#readEventSubscriptions(ids);
      const usage = this.transcript.readContextUsages(ids);
      const turns = this.transcript.readLatestTurns(ids);
      return threadIds.map(threadId => {
        const turn = turns.get(threadId);
        return {
          threadId,
          goal: goals.get(threadId) ?? null,
          skills: skills.get(threadId) ?? [],
          todos: todos.get(threadId) ?? [],
          addressedFeedback: feedback.get(threadId) ?? [],
          taskSlices: slices.get(threadId) ?? [],
          networkHistory: network.get(threadId) ?? [],
          eventSubscriptions: subscriptions.get(threadId) ?? [],
          tokenUsage: usage.get(threadId)?.tokenUsage ?? null,
          latestTurn: turn ? projectWorkbenchTranscriptTurnRow(turn) : null,
        };
      });
    })();
  }

  /** Each thread's MCP event subscriptions with their server names, oldest first. */
  #readEventSubscriptions(threadIds: readonly string[]) {
    const byThread = new Map<string, WorkbenchThreadEventSubscription[]>();
    if (!threadIds.length) return byThread;
    // Workbench's own events have no server row; their server id is their reserved name.
    const rows = this.database.prepare(`
      SELECT s.thread_id, s.id, COALESCE(servers.name, s.server_id) AS server, s.event_name, s.arguments, s.max_per_hour, s.keep_awake, s.filter
      FROM mcp_event_subscriptions s LEFT JOIN mcp_servers servers ON servers.id = s.server_id
      WHERE s.thread_id IN (${threadIds.map(() => "?").join(", ")})
      ORDER BY s.created_at
    `).all(...threadIds) as {
      thread_id: string; id: string; server: string; event_name: string; arguments: string; max_per_hour: number; keep_awake: number;
      filter: string | null;
    }[];
    for (const row of rows) {
      byThread.set(row.thread_id, [...byThread.get(row.thread_id) ?? [], {
        id: row.id, server: row.server, event: row.event_name, arguments: row.arguments, maxPerHour: row.max_per_hour,
        keepAwake: row.keep_awake === 1, filter: row.filter,
      }]);
    }
    return byThread;
  }
}
