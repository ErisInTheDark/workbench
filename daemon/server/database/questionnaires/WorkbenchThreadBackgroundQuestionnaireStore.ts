/*
 * Exports:
 * - ThreadBackgroundQuestionnaireCommand: atomic reads and edits of one thread's background questionnaires; ids are serials within a thread,
 *   never given twice even after answers or clears.
 * - ThreadBackgroundQuestionnaireResult: the thread's open background questionnaires after one command, what it changed, and which a fresh
 *   session still has to be told about.
 * - default WorkbenchThreadBackgroundQuestionnaireStore: own questionnaires agents asked without waiting in SQLite, with their questions
 *   and options in typed rows, reading many threads' at once and counting every thread's ones not waited on.
 */
import type Database from "better-sqlite3";
import type { WorkbenchUserInputQuestion } from "workbench-shared/types";
import type { WorkbenchBackgroundQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import { buildWorkbenchQuestionnaireRequest } from "workbench-shared/workbench/thread/thread-questionnaire-request";

export type ThreadBackgroundQuestionnaireCommand =
  | { kind: "list"; threadId: string }
  | {
    kind: "ask"; threadId: string; requestKey: string; questions: readonly WorkbenchUserInputQuestion[];
    askedAfterItemId: string | null; at: number;
  }
  /** Ids the thread does not have are ignored. */
  | { kind: "remove"; threadId: string; ids: readonly number[] }
  | { kind: "removeKey"; threadId: string; requestKey: string }
  | { kind: "setWaiting"; threadId: string; id: number; waiting: boolean }
  | { kind: "clear"; threadId: string }
  /** A fresh native session knows none of them. */
  | { kind: "markRetell"; threadId: string }
  | { kind: "acknowledgeRetell"; threadId: string; ids: readonly number[] };

export interface ThreadBackgroundQuestionnaireResult {
  questionnaires: WorkbenchBackgroundQuestionnaire[];
  added: WorkbenchBackgroundQuestionnaire | null;
  /** In serial order. */
  removed: WorkbenchBackgroundQuestionnaire[];
  /** Ids a fresh native session has not been told about. */
  retell: number[];
}

interface QuestionnaireRow {
  thread_id: string;
  id: number;
  request_key: string;
  asked_after_item_id: string | null;
  created_at: number;
  waiting: 0 | 1;
  retell: 0 | 1;
}
interface QuestionRow {
  thread_id: string; questionnaire_id: number; position: number; question_id: string; header: string; question: string; reaction: 0 | 1;
}
interface OptionRow { thread_id: string; questionnaire_id: number; question_position: number; label: string; description: string }

const QUESTIONNAIRE_COLUMNS = "thread_id, id, request_key, asked_after_item_id, created_at, waiting, retell";

export default class WorkbenchThreadBackgroundQuestionnaireStore {
  constructor(private readonly database: Database.Database) {}

  /** How many open background questionnaires each thread holds that its agent is not waiting on; threads without any are absent. */
  openCounts(): Record<string, number> {
    const rows = this.database.prepare(`SELECT thread_id, COUNT(*) AS count FROM workbench_thread_background_questionnaires
      WHERE waiting = 0 GROUP BY thread_id`).all() as Array<{ thread_id: string; count: number }>;
    return Object.fromEntries(rows.map(({ thread_id: threadId, count }) => [threadId, count]));
  }

  /** Each listed thread's open background questionnaires in one read, in serial order; threads without any are absent. */
  readMany(threadIds: readonly string[]): Map<string, WorkbenchBackgroundQuestionnaire[]> {
    const rows = this.database.prepare(`SELECT ${QUESTIONNAIRE_COLUMNS} FROM workbench_thread_background_questionnaires
      WHERE thread_id IN (SELECT value FROM json_each(?)) ORDER BY thread_id, id`).all(JSON.stringify(threadIds)) as QuestionnaireRow[];
    const read = this.hydrate(rows);
    return new Map([...Map.groupBy(read, ({ row }) => row.thread_id)].map(([threadId, entries]) => [threadId, entries.map(({ value }) => value)]));
  }

  execute(command: ThreadBackgroundQuestionnaireCommand): ThreadBackgroundQuestionnaireResult {
    return this.database.transaction((): ThreadBackgroundQuestionnaireResult => {
      let added: WorkbenchBackgroundQuestionnaire | null = null;
      let removed: WorkbenchBackgroundQuestionnaire[] = [];
      const deleteRows = (where: string, ...values: unknown[]) => {
        const rows = this.database.prepare(`SELECT ${QUESTIONNAIRE_COLUMNS} FROM workbench_thread_background_questionnaires
          WHERE thread_id = ? AND ${where} ORDER BY id`).all(command.threadId, ...values) as QuestionnaireRow[];
        removed = this.hydrate(rows).map(({ value }) => value);
        this.database.prepare(`DELETE FROM workbench_thread_background_questionnaires WHERE thread_id = ? AND ${where}`).run(command.threadId, ...values);
      };
      switch (command.kind) {
        case "list":
          break;
        case "ask": {
          const id = (this.database.prepare(`SELECT MAX(
              COALESCE((SELECT last_id FROM workbench_thread_background_questionnaire_serials WHERE thread_id = ?), 0),
              COALESCE((SELECT MAX(id) FROM workbench_thread_background_questionnaires WHERE thread_id = ?), 0)
            ) + 1 AS next`).get(command.threadId, command.threadId) as { next: number }).next;
          this.database.prepare(`INSERT INTO workbench_thread_background_questionnaire_serials (thread_id, last_id) VALUES (?, ?)
            ON CONFLICT (thread_id) DO UPDATE SET last_id = excluded.last_id`).run(command.threadId, id);
          // The session that asked knows it; only a later fresh session needs telling.
          this.database.prepare(`INSERT INTO workbench_thread_background_questionnaires (${QUESTIONNAIRE_COLUMNS})
            VALUES (?, ?, ?, ?, ?, 0, 0)`)
            .run(command.threadId, id, command.requestKey, command.askedAfterItemId, command.at);
          const insertQuestion = this.database.prepare(`INSERT INTO workbench_thread_background_questionnaire_questions
            (thread_id, questionnaire_id, position, question_id, header, question, reaction) VALUES (?, ?, ?, ?, ?, ?, ?)`);
          const insertOption = this.database.prepare(`INSERT INTO workbench_thread_background_questionnaire_options
            (thread_id, questionnaire_id, question_position, position, label, description) VALUES (?, ?, ?, ?, ?, ?)`);
          command.questions.forEach((question, position) => {
            insertQuestion.run(command.threadId, id, position, question.id, question.header, question.question, question.reaction ? 1 : 0);
            question.options?.forEach((option, optionPosition) => {
              insertOption.run(command.threadId, id, position, optionPosition, option.label, option.description);
            });
          });
          added = this.list(command.threadId).find(questionnaire => questionnaire.id === id) ?? null;
          break;
        }
        case "remove":
          if (command.ids.length) deleteRows("id IN (SELECT value FROM json_each(?))", JSON.stringify(command.ids));
          break;
        case "removeKey":
          deleteRows("request_key = ?", command.requestKey);
          break;
        case "clear":
          deleteRows("1 = 1");
          break;
        case "setWaiting":
          this.database.prepare("UPDATE workbench_thread_background_questionnaires SET waiting = ? WHERE thread_id = ? AND id = ?")
            .run(command.waiting ? 1 : 0, command.threadId, command.id);
          break;
        case "markRetell":
          this.database.prepare("UPDATE workbench_thread_background_questionnaires SET retell = 1 WHERE thread_id = ?").run(command.threadId);
          break;
        case "acknowledgeRetell":
          this.database.prepare(`UPDATE workbench_thread_background_questionnaires SET retell = 0
            WHERE thread_id = ? AND id IN (SELECT value FROM json_each(?))`).run(command.threadId, JSON.stringify(command.ids));
          break;
      }
      const rows = this.rows(command.threadId);
      return {
        questionnaires: this.hydrate(rows).map(({ value }) => value),
        added, removed,
        retell: rows.filter(row => row.retell === 1).map(row => row.id),
      };
    })();
  }

  private rows(threadId: string) {
    return this.database.prepare(`SELECT ${QUESTIONNAIRE_COLUMNS} FROM workbench_thread_background_questionnaires WHERE thread_id = ? ORDER BY id`)
      .all(threadId) as QuestionnaireRow[];
  }

  private list(threadId: string) {
    return this.hydrate(this.rows(threadId)).map(({ value }) => value);
  }

  /** Questions and options for the given rows in two reads; the request is rebuilt under the same presentation policy it was asked with. */
  private hydrate(rows: readonly QuestionnaireRow[]) {
    if (!rows.length) return [];
    const keys = JSON.stringify(rows.map(row => [row.thread_id, row.id]));
    const questions = this.database.prepare(`SELECT thread_id, questionnaire_id, position, question_id, header, question, reaction
      FROM workbench_thread_background_questionnaire_questions
      WHERE (thread_id, questionnaire_id) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?)) ORDER BY position`).all(keys) as QuestionRow[];
    const options = this.database.prepare(`SELECT thread_id, questionnaire_id, question_position, label, description
      FROM workbench_thread_background_questionnaire_options
      WHERE (thread_id, questionnaire_id) IN (SELECT value ->> 0, value ->> 1 FROM json_each(?)) ORDER BY position`).all(keys) as OptionRow[];
    const key = (threadId: string, id: number) => `${threadId}\u0000${id}`;
    const questionsOf = Map.groupBy(questions, question => key(question.thread_id, question.questionnaire_id));
    const optionsOf = Map.groupBy(options, option => `${key(option.thread_id, option.questionnaire_id)}\u0000${option.question_position}`);
    return rows.map(row => ({
      row,
      value: {
        id: row.id,
        requestKey: row.request_key,
        request: buildWorkbenchQuestionnaireRequest({
          id: row.request_key,
          questions: (questionsOf.get(key(row.thread_id, row.id)) ?? []).map(question => ({
            id: question.question_id, header: question.header, question: question.question, reaction: question.reaction === 1,
            options: (optionsOf.get(`${key(row.thread_id, row.id)}\u0000${question.position}`) ?? [])
              .map(({ label, description }) => ({ label, description })),
          })),
          waiting: row.waiting === 1,
        }),
        askedAfterItemId: row.asked_after_item_id,
        createdAt: row.created_at,
        waiting: row.waiting === 1,
      } satisfies WorkbenchBackgroundQuestionnaire,
    }));
  }
}
