/*
 * Exports:
 * - WorkbenchThreadRuntimeFacts: one thread's stored runtime facts: goal, skills, todos, background questionnaires, addressed feedback,
 *   task slices, network history, thread grants, usage and latest turn.
 * - default WorkbenchThreadRuntimeFactsReader: read many threads' runtime facts in one transaction through their owning stores.
 */
import type Database from "better-sqlite3";
import type { WorkbenchThreadGoal } from "workbench-shared/workbench/thread/thread-goal";
import type { WorkbenchThreadSkill } from "workbench-shared/workbench/thread/thread-skill-state";
import type { WorkbenchThreadTodo } from "workbench-shared/workbench/thread/thread-todo";
import type { WorkbenchThreadAddressedFeedback } from "workbench-shared/workbench/thread/thread-addressed-feedback";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import type { NetworkHistoryEntry } from "workbench-shared/workbench/network/network-access";
import type { ThreadTokenUsage } from "workbench-shared/workbench/thread/thread-context-usage";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import { projectWorkbenchTranscriptTurnRow } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import WorkbenchThreadGoalStore from "../goals/WorkbenchThreadGoalStore.ts";
import WorkbenchThreadSkillStore from "../skills/WorkbenchThreadSkillStore.ts";
import WorkbenchThreadTodoStore from "../todos/WorkbenchThreadTodoStore.ts";
import WorkbenchThreadBackgroundQuestionnaireStore from "../questionnaires/WorkbenchThreadBackgroundQuestionnaireStore.ts";
import WorkbenchThreadAddressedFeedbackStore from "../feedback/WorkbenchThreadAddressedFeedbackStore.ts";
import WorkbenchTaskSliceStore from "../task-slice/WorkbenchTaskSliceStore.ts";
import type { WorkbenchTaskSlice } from "workbench-shared/workbench/thread/thread-task-slice";
import WorkbenchNetworkHistoryStore from "../../network/WorkbenchNetworkHistoryStore.ts";
import WorkbenchThreadGrantStore from "../../thread/WorkbenchThreadGrantStore.ts";
import type { ThreadGrant } from "workbench-shared/workbench/thread/thread-grants";
import type WorkbenchTranscriptRepository from "../transcript/WorkbenchTranscriptRepository.ts";

export interface WorkbenchThreadRuntimeFacts {
  threadId: string;
  goal: WorkbenchThreadGoal | null;
  skills: WorkbenchThreadSkill[];
  todos: WorkbenchThreadTodo[];
  backgroundQuestionnaires: WorkbenchBackgroundQuestionnaire[];
  addressedFeedback: WorkbenchThreadAddressedFeedback[];
  taskSlices: WorkbenchTaskSlice[];
  networkHistory: NetworkHistoryEntry[];
  grants: ThreadGrant[];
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
      const questionnaires = new WorkbenchThreadBackgroundQuestionnaireStore(this.database).readMany(ids);
      const feedback = new WorkbenchThreadAddressedFeedbackStore(this.database).readMany(ids);
      const slices = new WorkbenchTaskSliceStore(this.database).readMany(ids);
      const network = new WorkbenchNetworkHistoryStore(this.database).readMany(ids);
      const grants = new WorkbenchThreadGrantStore(this.database).readMany(ids);
      const usage = this.transcript.readContextUsages(ids);
      const turns = this.transcript.readLatestTurns(ids);
      return threadIds.map(threadId => {
        const turn = turns.get(threadId);
        return {
          threadId,
          goal: goals.get(threadId) ?? null,
          skills: skills.get(threadId) ?? [],
          todos: todos.get(threadId) ?? [],
          backgroundQuestionnaires: questionnaires.get(threadId) ?? [],
          addressedFeedback: feedback.get(threadId) ?? [],
          taskSlices: slices.get(threadId) ?? [],
          networkHistory: network.get(threadId) ?? [],
          grants: grants.get(threadId) ?? [],
          tokenUsage: usage.get(threadId)?.tokenUsage ?? null,
          latestTurn: turn ? projectWorkbenchTranscriptTurnRow(turn) : null,
        };
      });
    })();
  }
}
