/*
 * Exports:
 * - default createWorkbenchHandoffParts: build what a compaction handoff is made of from core owners: Library instructions rendered for
 *   the thread's agent, its recall narrative, a thread state summary, one stored item as its agent reads it through `wb transcript show`,
 *   and live-turn context offers.
 */
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { COMPACTION_INCLUDED_RESULT_CHARACTERS } from "workbench-shared/workbench/thread/thread-compaction-handoff";
import { isManagedSubagent } from "workbench-shared/workbench/thread/thread-state";
import type { DaemonDatabaseRegistration } from "../daemon-runtime-objects";
import { HistoryQuerySchema, type HistoryField, type HistoryPage } from "../database/history/history-query-contract";
import type WorkbenchAgentContextController from "../agent/WorkbenchAgentContextController";
import WorkbenchThreadRecallController from "../lib/workbench/thread/WorkbenchThreadRecallController";
import type WorkbenchThreadInstructionBuilder from "../thread/WorkbenchThreadInstructionBuilder";
import type WorkbenchThreadWorkflowReader from "../thread/WorkbenchThreadWorkflowReader";
import { renderTranscriptPage } from "../transcript/transcript-command-markdown";
import type WorkbenchCoreThreadLookup from "./WorkbenchCoreThreadLookup";
import type { WorkbenchCoreTranscript, WorkbenchHandoffParts } from "./WorkbenchTurnRuntimeFeature";

export default function createWorkbenchHandoffParts(owners: {
  database: Pick<DaemonDatabaseRegistration, "queryHistory">;
  transcript: Pick<WorkbenchCoreTranscript, "read">;
  lookup: Pick<WorkbenchCoreThreadLookup, "entry" | "identity" | "provider">;
  threadWorkflow: Pick<WorkbenchThreadWorkflowReader, "read" | "readOverlays">;
  threadInstructions: Pick<WorkbenchThreadInstructionBuilder, "instruction">;
  agentContext: Pick<WorkbenchAgentContextController, "offer">;
}): WorkbenchHandoffParts {
  const target = async (threadId: string) => {
    const identity = await owners.lookup.identity(threadId);
    const harness = installedProviderKeys.find(key => key === identity?.bindings[0]?.harness);
    if (!identity || !harness) throw new Error("The thread has no installed provider.");
    return { identity, harness };
  };
  const materializeTurn = async (threadId: string, turnId: string | null, signal: AbortSignal) => {
    const { identity, harness } = await target(threadId);
    await owners.lookup.provider(harness).threads.history.materialize(identity.threadId, turnId, signal);
  };
  const readHistory = (query: Parameters<DaemonDatabaseRegistration["queryHistory"]>[0]) => owners.database.queryHistory(query);
  // Only the thread's own daemon builds its handoff, so neither reader needs an endpoint's project gate.
  const recall = new WorkbenchThreadRecallController({
    materializeTurn,
    queryHistory: readHistory,
    readThread: async threadId => {
      const thread = (await owners.transcript.read({ threadId, turnIds: [], turnLimit: 1 }))?.thread;
      return thread ? { id: thread.id, projectRoot: thread.project_root } : null;
    },
    readHiddenChecklists: async threadId => (await owners.threadWorkflow.readOverlays(threadId)).overlays.checklists.filter(checklist => checklist.hidden),
    resolveProjectFromCwd: async () => {},
  });
  const signal = () => new AbortController().signal;

  return {
    instruction: async (threadId, relativePath) => {
      const [{ identity, harness }, entry] = await Promise.all([target(threadId), owners.lookup.entry(threadId)]);
      return await owners.threadInstructions.instruction({
        harness, threadId: identity.threadId, projectId: identity.projectId, cwd: identity.projectRoot,
        model: entry?.profile?.settings.model ?? null,
        ...(isManagedSubagent(entry) ? { subagentName: entry.name } : {}),
      }, relativePath);
    },
    narrative: (threadId, start) => recall.narrative(threadId, start, signal()),
    threadState: async threadId => {
      const [workflow, entry] = await Promise.all([owners.threadWorkflow.read(threadId), owners.lookup.entry(threadId)]);
      const title = entry?.title ?? "";
      return [
        `Mode: ${workflow.mode ?? "none"}. Status: ${entry?.lifecycle.kind ?? "unknown"}. Title: ${title || "none"}.`,
        `Process documents: ${workflow.processDocuments.length ? workflow.processDocuments.join(", ") : "none"}.`,
      ].join("\n");
    },
    readResult: async (threadId, itemId) => {
      const { identity } = await target(threadId);
      const query = HistoryQuerySchema.parse({ action: "show", threads: [identity.threadId], item: itemId });
      const fields: HistoryField[] = [];
      const tooLarge = () => new Error(`Item ${itemId} is too large to include verbatim; the cap is ${COMPACTION_INCLUDED_RESULT_CHARACTERS} characters.`);
      let size = 0;
      let cursor: string | null = null;
      let page: HistoryPage;
      do {
        page = await readHistory({ ...query, cursor });
        for (const field of page.rows[0]?.fields ?? []) {
          if (field.path[0] === "resultExpiredAt" && field.value !== null) {
            throw new Error(`Item ${itemId}'s result expired; recover its turn before including it.`);
          }
          size += String(field.value).length;
          if (size > COMPACTION_INCLUDED_RESULT_CHARACTERS || (field.length ?? 0) > COMPACTION_INCLUDED_RESULT_CHARACTERS) throw tooLarge();
          const previous = fields.at(-1);
          if (field.offset) {
            if (!previous || typeof previous.value !== "string" || typeof field.value !== "string"
              || field.path.length !== previous.path.length || !field.path.every((part, index) => part === previous.path[index])
              || Array.from(previous.value).length !== field.offset) {
              throw new Error(`Item ${itemId}'s result could not be reconstructed verbatim.`);
            }
            previous.value += field.value;
          } else {
            fields.push({ path: field.path, value: field.value });
          }
        }
        cursor = page.nextCursor;
      } while (cursor);
      const text = renderTranscriptPage(query, {
        ...page, rows: page.rows.map(row => ({ ...row, fields })),
      }, identity.projectRoot).trim();
      if (text.length > COMPACTION_INCLUDED_RESULT_CHARACTERS) throw tooLarge();
      return text;
    },
    offer: async (threadId, text) => {
      const { identity, harness } = await target(threadId);
      await owners.agentContext.offer({ harness, threadId: identity.threadId }, text);
    },
  };
}
