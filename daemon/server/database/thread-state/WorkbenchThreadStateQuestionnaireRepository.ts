/*
 * Exports:
 * - default WorkbenchThreadStateQuestionnaireRepository: persist the questionnaire each thread waits on, including the permission subject a
 *   permission request asks about and which questions are reactions; answered questionnaires live only in the transcript.
 */
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
import { WorkbenchDurableQuestionnaireSchema, type WorkbenchDurableQuestionnaire } from "workbench-shared/workbench/thread/thread-state";
import { isWorkbenchApprovalRequest } from "workbench-shared/workbench/thread/thread-user-input-requests";

type QuestionnaireRow = {
  id: string;
  thread_id: string;
  turn_id: string | null;
  item_id: string | null;
  request_key: string;
  request_id: string;
  title: string;
  summary: string;
  submit_label: string;
};
type QuestionRow = {
  questionnaire_id: string; question_index: number; question_id: string;
  header: string; question: string; allow_other: 0 | 1; is_secret: 0 | 1; reaction: 0 | 1;
};
type OptionRow = { questionnaire_id: string; question_index: number; option_index: number; label: string; description: string };
type PermissionRow = { questionnaire_id: string; subject: string };

export default class WorkbenchThreadStateQuestionnaireRepository {
  constructor(private readonly database: Database.Database) {}

  read(threadId: string): WorkbenchDurableQuestionnaire | null {
    return this.readMany([threadId]).get(threadId)!;
  }

  readMany(threadIds: readonly string[]): Map<string, WorkbenchDurableQuestionnaire | null> {
    const result = new Map<string, WorkbenchDurableQuestionnaire | null>();
    for (let offset = 0; offset < threadIds.length; offset += 400) {
      const ids = threadIds.slice(offset, offset + 400);
      const placeholders = ids.map(() => "?").join(",");
      const selection = `SELECT id FROM workbench_thread_questionnaires WHERE thread_id IN (${placeholders})`;
      const rows = this.database.prepare(`SELECT * FROM workbench_thread_questionnaires WHERE thread_id IN (${placeholders})`)
        .all(...ids) as QuestionnaireRow[];
      const questions = Map.groupBy(this.database.prepare(`
        SELECT * FROM workbench_thread_questionnaire_questions WHERE questionnaire_id IN (${selection}) ORDER BY question_index
      `).all(...ids) as QuestionRow[], row => row.questionnaire_id);
      const options = Map.groupBy(this.database.prepare(`
        SELECT * FROM workbench_thread_questionnaire_options WHERE questionnaire_id IN (${selection}) ORDER BY question_index, option_index
      `).all(...ids) as OptionRow[], row => row.questionnaire_id);
      const permissions = new Map((this.database.prepare(`
        SELECT * FROM workbench_thread_questionnaire_permissions WHERE questionnaire_id IN (${selection})
      `).all(...ids) as PermissionRow[]).map(row => [row.questionnaire_id, row]));
      for (const id of ids) result.set(id, null);
      for (const row of rows) {
        const request = this.readRequest(row, questions.get(row.id) ?? [], options.get(row.id) ?? [], permissions.get(row.id));
        // Approvals are live-only; rows left by older builds can never be delivered, so the next replace drops them.
        if (isWorkbenchApprovalRequest(request)) continue;
        result.set(row.thread_id, WorkbenchDurableQuestionnaireSchema.parse({
          request, requestKey: row.request_key, turnId: row.turn_id, itemId: row.item_id,
        }));
      }
    }
    return result;
  }

  replace(threadId: string, value: WorkbenchDurableQuestionnaire | null) {
    const pending = value === null ? null : WorkbenchDurableQuestionnaireSchema.parse(value);
    this.database.transaction(() => {
      this.database.prepare("DELETE FROM workbench_thread_questionnaires WHERE thread_id = ?").run(threadId);
      if (pending) this.insert(threadId, pending);
    })();
  }

  private insert(threadId: string, entry: WorkbenchDurableQuestionnaire) {
    const id = randomUUID();
    this.database.prepare(`
      INSERT INTO workbench_thread_questionnaires(id, thread_id, turn_id, item_id, request_key, request_id, title, summary, submit_label)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, threadId, entry.turnId, entry.itemId, entry.requestKey,
      entry.request.id, entry.request.title, entry.request.summary, entry.request.submitLabel,
    );
    const questionStatement = this.database.prepare(`
      INSERT INTO workbench_thread_questionnaire_questions(
        questionnaire_id, question_index, question_id, header, question, allow_other, is_secret, reaction
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const optionStatement = this.database.prepare(`
      INSERT INTO workbench_thread_questionnaire_options(questionnaire_id, question_index, option_index, label, description)
      VALUES (?, ?, ?, ?, ?)
    `);
    const permission = entry.request.permission;
    if (permission) {
      this.database.prepare("INSERT INTO workbench_thread_questionnaire_permissions(questionnaire_id, subject) VALUES (?, ?)")
        .run(id, JSON.stringify(permission));
    }
    entry.request.questions.forEach((question, questionIndex) => {
      questionStatement.run(
        id, questionIndex, question.id, question.header, question.question,
        Number(question.allowOther), Number(question.isSecret), Number(question.reaction === true),
      );
      question.options.forEach((option, optionIndex) => {
        optionStatement.run(id, questionIndex, optionIndex, option.label, option.description);
      });
    });
  }

  private readRequest(
    row: QuestionnaireRow, questions: readonly QuestionRow[], options: readonly OptionRow[], permissionRow: PermissionRow | undefined,
  ): WorkbenchDurableQuestionnaire["request"] {
    // A subject that no longer conforms drops only itself, leaving an ordinary questionnaire.
    const permission = WorkbenchPermissionSubject.read(permissionRow?.subject);
    return {
      id: row.request_id, title: row.title, summary: row.summary, submitLabel: row.submit_label,
      ...(permission ? { permission } : {}),
      questions: questions.map((question, questionIndex) => {
        if (question.question_index !== questionIndex) throw new Error("Questionnaire has incomplete question ordering.");
        return {
          id: question.question_id, header: question.header, question: question.question,
          allowOther: Boolean(question.allow_other), isSecret: Boolean(question.is_secret),
          options: options.filter((option) => option.question_index === questionIndex).map((option, optionIndex) => {
            if (option.option_index !== optionIndex) throw new Error("Questionnaire has incomplete option ordering.");
            return { label: option.label, description: option.description };
          }),
          ...(question.reaction ? { reaction: true as const } : {}),
        };
      }),
    };
  }
}
