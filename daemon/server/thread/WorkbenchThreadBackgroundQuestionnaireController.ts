/*
 * Exports:
 * - WorkbenchThreadBackgroundQuestionnairesOptions: persistence, thread, narrative and runtime publication ports.
 * - default WorkbenchThreadBackgroundQuestionnaireController: own questionnaires agents ask without waiting: asking (sidebar threads only,
 *   never after the turn reported its status), waiting on, cancelling, removing once answered, clearing with their thread, and telling a
 *   fresh session after compaction which are still open. Reaction asks never block status or mode and are never waited on, only cancelled
 *   once mooted.
 */
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type {
  WorkbenchBackgroundQuestionnaire, WorkbenchThreadLifecycle, WorkbenchThreadSidebarEntry,
} from "workbench-shared/workbench/thread/thread-state";
import {
  buildWorkbenchQuestionnaireRequest, type WorkbenchQuestionnaireInputQuestion,
} from "workbench-shared/workbench/thread/thread-questionnaire-request";
import { WorkbenchReactions } from "workbench-shared/workbench/thread/thread-reactions";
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
  /** The newest narrative item of the thread, which the agent's lead-in to a questionnaire is; null without narrative. */
  latestNarrativeItemId(threadId: WorkbenchThreadId): Promise<string | null>;
  /** The thread's background questionnaires changed; observers show the new list. */
  changed(threadId: WorkbenchThreadId, questionnaires: WorkbenchBackgroundQuestionnaire[]): void;
  now?(): number;
}

const SETTLE_RULE = "Wait on it (request_user_input_wait) or cancel it (request_user_input_cancel) before changing mode, setting status or ending the turn.";
const REACTION_RULE = "the reaction arrives with a later input and never wakes this thread. Cancel it (request_user_input_cancel) once a steer or change of course moots it; the user cannot dismiss it otherwise.";

function plural(count: number, word: string) {
  return count === 1 ? word : `${word}s`;
}

export default class WorkbenchThreadBackgroundQuestionnaireController {
  /** A fresh session after compaction learns which questionnaires are still open with its first input. */
  readonly contextSource: WorkbenchAgentContextSource = {
    id: "thread-background-questionnaires",
    collect: async target => {
      const result = await this.options.store({ kind: "list", threadId: target.threadId });
      const told = result.questionnaires.filter(({ id }) => result.retell.includes(id));
      const [blocking, reactions] = [told.filter(({ request }) => !request.reaction), told.filter(({ request }) => request.reaction)];
      return told.length ? [{
        text: [
          ...blocking.length ? [
            `Background ${plural(blocking.length, "questionnaire")} still open; answers arrive as user messages. ${SETTLE_RULE}`,
            ...blocking.map(({ id, request }) => `- ${id}: ${request.title}`),
          ] : [],
          ...reactions.length ? [
            `${plural(reactions.length, "Reaction ask")} still open; ${REACTION_RULE}`,
            ...reactions.map(({ id, request }) => `- ${id}: ${request.title}`),
          ] : [],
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

  /** Serials of open asks that hold status and mode changes back: reaction asks never do. */
  async readBlocking(threadId: string) {
    return (await this.read(threadId)).filter(({ request }) => !request.reaction).map(({ id }) => id);
  }

  async find(threadId: string, requestKey: string) {
    return (await this.read(threadId)).find(questionnaire => questionnaire.requestKey === requestKey) ?? null;
  }

  /**
   * Subagents ask their parent by message instead; a turn that already reported its status cannot leave a blocking one open. A reaction
   * ask past the cap drops the oldest open one.
   */
  async ask(input: { threadId: string; requestKey: string; questions: readonly WorkbenchQuestionnaireInputQuestion[]; reaction?: boolean }) {
    const thread = await this.options.thread(input.threadId);
    if (!thread?.entry) throw new Error("This thread is unknown to Workbench.");
    // A call replayed after a reload asks again with the same key.
    const asked = (await this.options.store({ kind: "list", threadId: thread.threadId })).questionnaires
      .find(questionnaire => questionnaire.requestKey === input.requestKey);
    if (asked) return { added: asked, dropped: [] };
    if (thread.entry.entryKind === "subagent") {
      throw new Error("Background questionnaires are for sidebar threads; a subagent messages its parent and keeps working.");
    }
    const lifecycle = thread.entry.lifecycle;
    if (!input.reaction && lifecycle.kind === "working" && lifecycle.agent && lifecycle.agent.agentStatus !== "working") {
      throw new Error(`This turn already reported status ${lifecycle.agent.agentStatus}; ask without background instead.`);
    }
    const request = buildWorkbenchQuestionnaireRequest({ id: input.requestKey, questions: input.questions });
    const result = await this.#change(thread.threadId, {
      kind: "ask", threadId: thread.threadId, requestKey: input.requestKey, questions: request.questions,
      askedAfterItemId: await this.options.latestNarrativeItemId(thread.threadId), at: this.options.now?.() ?? Date.now(),
      ...input.reaction ? { reaction: true } : {},
    });
    return { added: result.added!, dropped: result.removed };
  }

  /** Agent-facing text for an ask with `background`. */
  async renderAsk(input: { threadId: string; requestKey: string; questions: readonly WorkbenchQuestionnaireInputQuestion[] }) {
    const { added } = await this.ask(input);
    return `Background questionnaire ${added.id} sent; keep working. Its answer arrives as a user message. ${SETTLE_RULE}\n`;
  }

  /** Agent-facing text for a reaction ask: one question, answered with the fixed reaction set and an optional note. */
  async renderReactionAsk(input: { threadId: string; requestKey: string; question: string }) {
    const { added, dropped } = await this.ask({
      threadId: input.threadId, requestKey: input.requestKey, reaction: true,
      questions: [{ id: "reaction", question: input.question, options: WorkbenchReactions.options(), allowOther: true }],
    });
    return [
      `Reaction ask ${added.id} sent; keep working. ${REACTION_RULE}`,
      dropped.length ? `Dropped the oldest unanswered reaction ${plural(dropped.length, "ask")} ${dropped.map(({ id }) => id).join(", ")}.` : "",
    ].filter(Boolean).join("\n") + "\n";
  }

  /** The agent now waits on it, so it is the thread's pending questionnaire too; it stays listed until answered. */
  async beginWait(threadId: string, id: number) {
    const thread = await this.#requireThread(threadId);
    const questionnaire = (await this.options.store({ kind: "list", threadId: thread })).questionnaires.find(entry => entry.id === id);
    if (!questionnaire) throw new Error(`No open background questionnaire ${id} on this thread.`);
    if (questionnaire.request.reaction) throw new Error(`Reaction ask ${id} is never waited on; ${REACTION_RULE}`);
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

  /** Stopping or completing the thread drops every one. */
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
