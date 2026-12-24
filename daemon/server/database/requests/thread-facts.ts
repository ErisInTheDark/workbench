/*
 * Exports:
 * - threadFactRequests: database requests for thread-owned facts: skills, instruction selection and pinned layers, goals, vis, todos, background questionnaires, addressed feedback, task slices, workflow settings, agent names,
 *   summary fact seeds (including networked daemons, held agent messages, children elsewhere and forwarded children) and batched runtime facts.
 */
import type { ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";
import { DaemonIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import WorkbenchThreadAgentNameStore from "../thread-state/WorkbenchThreadAgentNameStore.ts";
import WorkbenchNetworkHistoryStore from "../../network/WorkbenchNetworkHistoryStore.ts";
import WorkbenchSubagentRelationshipRepository from "../thread-state/WorkbenchSubagentRelationshipRepository.ts";
import WorkbenchThreadAddressedFeedbackStore, { type ThreadAddressedFeedbackCommand } from "../feedback/WorkbenchThreadAddressedFeedbackStore.ts";
import WorkbenchTaskSliceStore, { type TaskSliceCommand } from "../task-slice/WorkbenchTaskSliceStore.ts";
import WorkbenchThreadGoalStore, { type ThreadGoalCommand } from "../goals/WorkbenchThreadGoalStore.ts";
import WorkbenchThreadSkillStore, { type ThreadSkillCommand } from "../skills/WorkbenchThreadSkillStore.ts";
import WorkbenchThreadInstructionSelectionStore, { type ThreadInstructionSelectionCommand } from "../thread-state/WorkbenchThreadInstructionSelectionStore.ts";
import WorkbenchThreadInstructionOverlayStore, { type ThreadInstructionOverlayCommand } from "../thread-state/WorkbenchThreadInstructionOverlayStore.ts";
import WorkbenchThreadRuntimeFactsReader from "../thread-runtime/WorkbenchThreadRuntimeFactsReader.ts";
import WorkbenchThreadTodoStore, { type ThreadTodoCommand } from "../todos/WorkbenchThreadTodoStore.ts";
import WorkbenchThreadBackgroundQuestionnaireStore, {
  type ThreadBackgroundQuestionnaireCommand,
} from "../questionnaires/WorkbenchThreadBackgroundQuestionnaireStore.ts";
import WorkbenchThreadVisStore, { type ThreadVisCommand } from "../vis/WorkbenchThreadVisStore.ts";
import WorkbenchThreadWorkflowSettingsStore, { type ThreadWorkflowSettingsCommand } from "../thread-state/WorkbenchThreadWorkflowSettingsStore.ts";
import { defineDatabaseRequest } from "./define-database-request.ts";

export const threadFactRequests = {
  executeThreadSkills: defineDatabaseRequest({
    run: ({ database }, command: ThreadSkillCommand) => new WorkbenchThreadSkillStore(database).execute(command),
  }),
  executeThreadInstructionSelection: defineDatabaseRequest({
    run: ({ database }, command: ThreadInstructionSelectionCommand) => new WorkbenchThreadInstructionSelectionStore(database).execute(command),
  }),
  executeThreadInstructionOverlays: defineDatabaseRequest({
    run: ({ database }, command: ThreadInstructionOverlayCommand) => new WorkbenchThreadInstructionOverlayStore(database).execute(command),
  }),
  executeThreadGoals: defineDatabaseRequest({
    run: ({ database }, command: ThreadGoalCommand) => new WorkbenchThreadGoalStore(database).execute(command),
  }),
  executeThreadVis: defineDatabaseRequest({
    run: ({ database }, command: ThreadVisCommand) => new WorkbenchThreadVisStore(database).execute(command),
  }),
  executeThreadTodos: defineDatabaseRequest({
    run: ({ database }, command: ThreadTodoCommand) => new WorkbenchThreadTodoStore(database).execute(command),
  }),
  executeThreadBackgroundQuestionnaires: defineDatabaseRequest({
    run: ({ database }, command: ThreadBackgroundQuestionnaireCommand) => new WorkbenchThreadBackgroundQuestionnaireStore(database).execute(command),
  }),
  executeThreadAddressedFeedback: defineDatabaseRequest({
    run: ({ database }, command: ThreadAddressedFeedbackCommand) => new WorkbenchThreadAddressedFeedbackStore(database).execute(command),
  }),
  executeTaskSlices: defineDatabaseRequest({
    run: ({ database }, command: TaskSliceCommand) => new WorkbenchTaskSliceStore(database).execute(command),
  }),
  executeThreadWorkflowSettings: defineDatabaseRequest({
    run: ({ database }, command: ThreadWorkflowSettingsCommand) => new WorkbenchThreadWorkflowSettingsStore(database).execute(command),
  }),
  claimThreadAgentName: defineDatabaseRequest({
    run: ({ database }, threadId: WorkbenchThreadId, candidates: readonly string[], at: number, currentName: string | null) => (
      new WorkbenchThreadAgentNameStore(database).claim(threadId, candidates, at, currentName)
    ),
  }),
  /**
   * Every thread's stored summary facts (required todo, addressed feedback, background questionnaire, pending slice and held agent
   * message counts, slice runs, networked daemons, children in other folders or on other daemons) in one read.
   */
  readThreadSummaryFactSeeds: defineDatabaseRequest({
    read: "core",
    run: ({ database, transcripts }) => {
      const facts = new Map<string, ThreadSummaryFacts>();
      type CountFact = "addressedFeedbackCount" | "backgroundQuestionnaireCount" | "heldAgentMessageCount" | "pendingTaskSliceCount" | "requiredTodoCount";
      const seed = (counts: Record<string, number>, key: CountFact) => {
        for (const [threadId, count] of Object.entries(counts)) facts.set(threadId, { ...facts.get(threadId), [key]: count });
      };
      seed(new WorkbenchThreadTodoStore(database).requiredCounts(), "requiredTodoCount");
      seed(new WorkbenchThreadBackgroundQuestionnaireStore(database).openCounts(), "backgroundQuestionnaireCount");
      seed(new WorkbenchThreadAddressedFeedbackStore(database).counts(), "addressedFeedbackCount");
      const slices = new WorkbenchTaskSliceStore(database);
      seed(slices.pendingCounts(), "pendingTaskSliceCount");
      for (const threadId of slices.pendingRunThreadIds()) facts.set(threadId, { ...facts.get(threadId), runsTaskSlice: true });
      seed(transcripts.heldAgentMessageCounts(), "heldAgentMessageCount");
      const relationships = new WorkbenchSubagentRelationshipRepository(database);
      for (const [threadId, subagentsElsewhere] of Object.entries(relationships.remoteChildIds())) {
        facts.set(threadId, { ...facts.get(threadId), subagentsElsewhere });
      }
      for (const [threadId, forwardedSubagents] of Object.entries(relationships.forwardedChildIds())) {
        facts.set(threadId, { ...facts.get(threadId), forwardedSubagents });
      }
      const networked = new Map(Object.entries(new WorkbenchNetworkHistoryStore(database).daemonIds()));
      for (const [threadId, parentDaemonId] of Object.entries(relationships.remoteParentDaemonIds())) {
        networked.set(threadId, [...new Set([...networked.get(threadId) ?? [], parentDaemonId])].sort());
      }
      for (const [threadId, networkDaemonIds] of networked) {
        facts.set(threadId, { ...facts.get(threadId), networkDaemonIds: DaemonIdSchema.array().parse(networkDaemonIds) });
      }
      return facts as ReadonlyMap<string, ThreadSummaryFacts>;
    },
  }),
  /** Many threads' stored runtime facts in one reader round trip. */
  readThreadRuntimeFacts: defineDatabaseRequest({
    read: "core",
    run: ({ database, transcripts }, threadIds: readonly string[]) => new WorkbenchThreadRuntimeFactsReader(database, transcripts).read(threadIds),
  }),
};
