/*
 * Exports:
 * - WorkbenchThreadBackgroundQuestionnairesOptions: persistence, thread, narrative and runtime publication ports.
 * - default WorkbenchThreadBackgroundQuestionnaireController: own questionnaires agents ask without waiting: asking (sidebar threads only,
 *   each right after the agent message it links back to), waiting on, cancelling, removing once answered, clearing when their thread
 *   settles, and telling a fresh session after compaction which are still open. None holds status or mode back.
 */
import { WORKBENCH_THREAD_RECALL_KINDS, type WorkbenchThreadRecallKind } from "workbench-shared/types";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type {
  WorkbenchBackgroundQuestionnaire, WorkbenchThreadLifecycle, WorkbenchThreadSidebarEntry,
} from "workbench-shared/workbench/thread/thread-state";
import {
  buildWorkbenchQuestionnaireRequest, type WorkbenchQuestionnaireInputQuestion,
} from "workbench-shared/workbench/thread/thread-questionnaire-request";
import type { WorkbenchAgentContextSource } from "../agent/WorkbenchAgentContextController";
import type {
  ThreadBackgroundQuestionnaireCommand, ThreadBackgroundQuestionnaireResult,
} from "../database/questionnaires/WorkbenchThreadBackgroundQuestionnaireStore";

export interface WorkbenchThreadBackgroundQuestionnairesOptions {
  store(command: ThreadBackgroundQuestionnaireCommand): Promise<ThreadBackgroundQuestionnaireResult>;
  /** The canonical thread behind a reference and what kind of row it stores; null when unknown. */
  thread(threadId: string): Promise<{
    threadId: WorkbenchThreadId;
    entry: { entryKind: WorkbenchThreadSidebarEntry["entryKind"]; lifecycle: WorkbenchThreadLifecycle } | null;
  } | null>;
  /** The narrative record `ref` names, or the thread's latest one among `latestOf`; null when there is none. */
  readNarrativeRecord(
    threadId: WorkbenchThreadId, query: { ref: string } | { latestOf: readonly WorkbenchThreadRecallKind[] },
  ): Promise<{ itemId: string; kind: WorkbenchThreadRecallKind } | null>;
  /** The thread's background questionnaires changed; observers show the new list. */
  changed(threadId: WorkbenchThreadId, questionnaires: WorkbenchBackgroundQuestionnaire[]): void;
  now?(): number;
}

function plural(count: number, word: string) {
  return count === 1 ? word : `${word}s`;
}

/** What the agent itself said; an ask links back to one of these. */
const AGENT_KINDS: ReadonlySet<WorkbenchThreadRecallKind> = new Set(["commentary", "final-answer", "plan"]);
/** Proofs filed between a message and its ask (a vis round, say) are not what the user jumps back to. */
const LEAD_IN_KINDS = WORKBENCH_THREAD_RECALL_KINDS.filter(kind => kind !== "proof-of-work");

export default class WorkbenchThreadBackgroundQuestionnaireController {
  /** A fresh session after compaction learns which questionnaires are still open with its first input. */
  readonly contextSource: WorkbenchAgentContextSource = {
    id: "thread-background-questionnaires",
    collect: async target => {
      const result = await this.options.store({ kind: "list", threadId: target.threadId });
      const told = result.questionnaires.filter(({ id }) => result.retell.includes(id));
      return told.length ? [{
        text: [
          `Background ${plural(told.length, "questionnaire")} still open:`,
          ...told.map(({ id, request }) => `- ${id}: ${request.title}`),
        ].join("\n"),
        admitted: async () => {
          await this.options.store({ kind: "acknowledgeRetell", threadId: target.threadId, ids: told.map(({ id }) => id) });
        },
      }] : [];
    },
  };

  constructor(private readonly options: WorkbenchThreadBackgroundQuestionnairesOptions) {}

  async read(threadId: string) {
    const thread = await this.options.thread(threadId);
    return thread ? (await this.options.store({ kind: "list", threadId: thread.threadId })).questionnaires : [];
  }

  async find(threadId: string, requestKey: string) {
    return (await this.read(threadId)).find(questionnaire => questionnaire.requestKey === requestKey) ?? null;
  }

  /** Subagents ask their parent by message instead. An ask links back to the agent message `context` names, else its latest record. */
  async ask(input: { threadId: string; requestKey: string; questions: readonly WorkbenchQuestionnaireInputQuestion[]; context?: string }) {
    const thread = await this.options.thread(input.threadId);
    if (!thread?.entry) throw new Error("This thread is unknown to Workbench.");
    // A call replayed after a reload asks again with the same key.
    const asked = (await this.options.store({ kind: "list", threadId: thread.threadId })).questionnaires
      .find(questionnaire => questionnaire.requestKey === input.requestKey);
    if (asked) return asked;
    if (thread.entry.entryKind === "subagent") {
      throw new Error("Background questionnaires are for sidebar threads; a subagent messages its parent and keeps working.");
    }
    const request = buildWorkbenchQuestionnaireRequest({ id: input.requestKey, questions: input.questions, waiting: false });
    const askedAfterItemId = await this.#leadIn(thread.threadId, input.context);
    const result = await this.#change(thread.threadId, {
      kind: "ask", threadId: thread.threadId, requestKey: input.requestKey, questions: request.questions,
      askedAfterItemId, at: this.options.now?.() ?? Date.now(),
    });
    return result.added!;
  }

  async #leadIn(threadId: WorkbenchThreadId, context: string | undefined) {
    const record = await this.options.readNarrativeRecord(threadId, context ? { ref: context } : { latestOf: LEAD_IN_KINDS });
    if (record && AGENT_KINDS.has(record.kind)) return record.itemId;
    throw new Error(context
      ? `context ${context} names none of your messages in this thread. Pass the ref thread_recall shows for the message this ask follows.`
      : "A background ask follows the message that explains it. Send that message first, or pass context with its ref (thread_recall shows refs), eg \"context\": \"8ae071cd-531c-4644-9f6f-f7612544db36\".");
  }

  /** Agent-facing text for an ask with `background`, or for a blocking ask sent in the background because the user is away. */
  async renderAsk(
    input: { threadId: string; requestKey: string; questions: readonly WorkbenchQuestionnaireInputQuestion[]; context?: string },
    { userAway = false }: { userAway?: boolean } = {},
  ) {
    const { id } = await this.ask(input);
    return userAway
      ? `The user is away, so this was sent as background questionnaire ${id} instead. Keep doing your other work; only if you are truly blocked on its answer, wait on it with request_user_input_wait.\n`
      : `Background questionnaire ${id} sent; keep working.\n`;
  }

  /** The agent now waits on it, so it is the thread's pending questionnaire too; it stays listed until answered. */
  async beginWait(threadId: string, id: number) {
    const thread = await this.#requireThread(threadId);
    const questionnaire = (await this.options.store({ kind: "list", threadId: thread })).questionnaires.find(entry => entry.id === id);
    if (!questionnaire) throw new Error(`No open background questionnaire ${id} on this thread.`);
    if (!questionnaire.waiting) await this.#change(thread, { kind: "setWaiting", threadId: thread, id, waiting: true });
    return questionnaire;
  }

  /** Missing ids come first, so nothing follows the cancelled questionnaires' titles. */
  async renderCancel(threadId: string, ids: readonly number[]) {
    const thread = await this.#requireThread(threadId);
    const { removed } = await this.#change(thread, { kind: "remove", threadId: thread, ids });
    const missing = ids.filter(id => !removed.some(questionnaire => questionnaire.id === id));
    return [
      missing.length ? `No open background ${plural(missing.length, "questionnaire")} ${missing.join(", ")} on this thread.` : "",
      removed.length ? `Cancelled background ${plural(removed.length, "questionnaire")} ${removed.map(({ id }) => id).join(", ")}.` : "",
    ].filter(Boolean).join("\n") + "\n";
  }

  /** Its answer was delivered; null when it was not a background questionnaire. */
  async remove(threadId: WorkbenchThreadId, requestKey: string): Promise<WorkbenchBackgroundQuestionnaire | null> {
    const { removed, questionnaires } = await this.options.store({ kind: "removeKey", threadId, requestKey });
    if (removed.length) this.options.changed(threadId, questionnaires);
    return removed[0] ?? null;
  }

  /** Settling the thread drops every one. */
  async clear(threadId: WorkbenchThreadId) {
    const { removed, questionnaires } = await this.options.store({ kind: "clear", threadId });
    if (removed.length) this.options.changed(threadId, questionnaires);
  }

  async observeCompaction(threadId: string) {
    const thread = await this.options.thread(threadId);
    if (thread) await this.options.store({ kind: "markRetell", threadId: thread.threadId });
  }

  async #requireThread(threadId: string) {
    const thread = await this.options.thread(threadId);
    if (!thread) throw new Error("This thread is unknown to Workbench.");
    return thread.threadId;
  }

  async #change(threadId: WorkbenchThreadId, command: ThreadBackgroundQuestionnaireCommand) {
    const result = await this.options.store(command);
    this.options.changed(threadId, result.questionnaires);
    return result;
  }
}
