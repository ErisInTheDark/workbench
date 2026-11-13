/*
 * Exports:
 * - default WorkbenchThreadStateQuestionnaireRepository: persist one thread's canonical questionnaire source facts, including MCP tool enable,
 *   sign-in link, server connect, server register and network access context.
 * - WorkbenchThreadQuestionnaires: pending request and ordered answered history.
 */
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import { NetworkTargetSchema } from "workbench-shared/workbench/network/network-access";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import {
  WorkbenchDurableQuestionnaireSchema, WorkbenchQuestionnaireHistoryEntrySchema,
  type WorkbenchDurableQuestionnaire, type WorkbenchQuestionnaireHistoryEntryState,
} from "workbench-shared/workbench/thread/thread-state";
import { isWorkbenchApprovalRequest } from "workbench-shared/workbench/thread/thread-user-input-requests";

export interface WorkbenchThreadQuestionnaires {
  pending: WorkbenchDurableQuestionnaire | null;
  history: WorkbenchQuestionnaireHistoryEntryState[];
}

type QuestionnaireRow = {
  id: string;
  thread_id: string;
  state: "pending" | "answered";
  turn_id: string | null;
  item_id: string | null;
  request_key: string;
  request_id: string;
  title: string;
  summary: string;
  submit_label: string;
  insert_after_item_id: string | null;
  insert_after_item_index: number | null;
  resolved_at: number | null;
  history_index: number | null;
};
type QuestionRow = {
  questionnaire_id: string; question_index: number; question_id: string;
  header: string; question: string; allow_other: 0 | 1; is_secret: 0 | 1;
};
type OptionRow = { questionnaire_id: string; question_index: number; option_index: number; label: string; description: string };
type AnswerGroupRow = { questionnaire_id: string; question_id: string };
type AnswerRow = { questionnaire_id: string; question_id: string; answer_index: number; answer: string };
type McpToolRow = { questionnaire_id: string; server: string; tool: string; title: string | null; description: string };
type McpAuthorizationRow = { questionnaire_id: string; server: string; host: string; url: string | null };
type McpConnectionRow = { questionnaire_id: string; server: string; url: string };
type McpRegistrationRow = { questionnaire_id: string; server: string; command_line: string; scope: "project" | "global" };
type NetworkAccessRow = { questionnaire_id: string; target: string };
interface QuestionnaireBatch {
  questions: Map<string, QuestionRow[]>;
  options: Map<string, OptionRow[]>;
  mcpTools: Map<string, McpToolRow>;
  mcpAuthorizations: Map<string, McpAuthorizationRow>;
  mcpConnections: Map<string, McpConnectionRow>;
  mcpRegistrations: Map<string, McpRegistrationRow>;
  networkAccess: Map<string, NetworkAccessRow>;
  groups: Map<string, AnswerGroupRow[]>;
  answers: Map<string, AnswerRow[]>;
}

/** A corrupt stored target drops only the network context, leaving an ordinary questionnaire. */
function readNetworkTarget(row: NetworkAccessRow | undefined) {
  if (!row) return null;
  let value: unknown = null;
  try { value = JSON.parse(row.target); } catch { /* conformed to null below */ }
  return conformToZodSchema(NetworkTargetSchema.nullable(), value, null).data;
}

export default class WorkbenchThreadStateQuestionnaireRepository {
  constructor(private readonly database: Database.Database) {}

  read(threadId: string): WorkbenchThreadQuestionnaires {
    return this.readMany([threadId]).get(threadId)!;
  }

  readMany(threadIds: readonly string[], pendingOnly = false): Map<string, WorkbenchThreadQuestionnaires> {
    const result = new Map<string, WorkbenchThreadQuestionnaires>();
    for (let offset = 0; offset < threadIds.length; offset += 400) {
      const ids = threadIds.slice(offset, offset + 400);
      const placeholders = ids.map(() => "?").join(",");
      const where = `thread_id IN (${placeholders})${pendingOnly ? " AND state = 'pending'" : ""}`;
      const selection = `SELECT id FROM workbench_thread_questionnaires WHERE ${where}`;
      const rows = this.database.prepare(`SELECT * FROM workbench_thread_questionnaires WHERE ${where} ORDER BY history_index`)
        .all(...ids) as QuestionnaireRow[];
      const questions = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_questions WHERE questionnaire_id IN (${selection}) ORDER BY question_index`)
        .all(...ids) as QuestionRow[];
      const options = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_options WHERE questionnaire_id IN (${selection}) ORDER BY question_index, option_index`)
        .all(...ids) as OptionRow[];
      const groups = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_answer_groups WHERE questionnaire_id IN (${selection})`)
        .all(...ids) as AnswerGroupRow[];
      const answers = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_answers WHERE questionnaire_id IN (${selection}) ORDER BY question_id, answer_index`)
        .all(...ids) as AnswerRow[];
      const mcpTools = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_mcp_tools WHERE questionnaire_id IN (${selection})`)
        .all(...ids) as McpToolRow[];
      const mcpAuthorizations = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_mcp_authorizations WHERE questionnaire_id IN (${selection})`)
        .all(...ids) as McpAuthorizationRow[];
      const mcpConnections = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_mcp_connections WHERE questionnaire_id IN (${selection})`)
        .all(...ids) as McpConnectionRow[];
      const mcpRegistrations = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_mcp_registrations WHERE questionnaire_id IN (${selection})`)
        .all(...ids) as McpRegistrationRow[];
      const networkAccess = this.database.prepare(`SELECT * FROM workbench_thread_questionnaire_network_access WHERE questionnaire_id IN (${selection})`)
        .all(...ids) as NetworkAccessRow[];
      const batch: QuestionnaireBatch = {
        networkAccess: new Map(networkAccess.map(row => [row.questionnaire_id, row])),
        questions: Map.groupBy(questions, row => row.questionnaire_id),
        options: Map.groupBy(options, row => row.questionnaire_id),
        mcpTools: new Map(mcpTools.map(row => [row.questionnaire_id, row])),
        mcpAuthorizations: new Map(mcpAuthorizations.map(row => [row.questionnaire_id, row])),
        mcpConnections: new Map(mcpConnections.map(row => [row.questionnaire_id, row])),
        mcpRegistrations: new Map(mcpRegistrations.map(row => [row.questionnaire_id, row])),
        groups: Map.groupBy(groups, row => row.questionnaire_id),
        answers: Map.groupBy(answers, row => row.questionnaire_id),
      };
      const byThread = Map.groupBy(rows, row => row.thread_id);
      for (const id of ids) result.set(id, this.decode(id, byThread.get(id) ?? [], batch));
    }
    return result;
  }

  private decode(threadId: string, rows: readonly QuestionnaireRow[], batch: QuestionnaireBatch): WorkbenchThreadQuestionnaires {
    const result: WorkbenchThreadQuestionnaires = { pending: null, history: [] };
    for (const row of rows) {
      const request = this.readRequest(row, batch);
      const common = {
        request, requestKey: row.request_key, turnId: row.turn_id, itemId: row.item_id,
      };
      if (row.state === "pending") {
        // Approvals are live-only; rows left by older builds can never be delivered, so the next replace drops them.
        if (isWorkbenchApprovalRequest(request)) continue;
        if (result.pending) throw new Error("Thread has multiple pending questionnaires.");
        result.pending = WorkbenchDurableQuestionnaireSchema.parse(common);
      } else {
        if (row.history_index !== result.history.length) throw new Error("Questionnaire history has incomplete ordering.");
        result.history.push(WorkbenchQuestionnaireHistoryEntrySchema.parse({
          ...common, threadId, resolvedAt: row.resolved_at,
          insertAfterItemId: row.insert_after_item_id, insertAfterItemIndex: row.insert_after_item_index,
          response: this.readResponse(row.id, batch),
        }));
      }
    }
    return result;
  }

  replace(threadId: string, value: WorkbenchThreadQuestionnaires) {
    const pending = value.pending === null ? null : WorkbenchDurableQuestionnaireSchema.parse(value.pending);
    const history = value.history.map((entry) => WorkbenchQuestionnaireHistoryEntrySchema.parse(entry));
    if (history.some((entry) => entry.threadId !== threadId)) throw new Error("Questionnaire history belongs to another thread.");
    this.database.transaction(() => {
      this.database.prepare("DELETE FROM workbench_thread_questionnaires WHERE thread_id = ?").run(threadId);
      if (pending) this.insert(threadId, pending, null);
      history.forEach((entry, historyIndex) => this.insert(threadId, entry, historyIndex));
    })();
  }

  private insert(threadId: string, entry: WorkbenchDurableQuestionnaire | WorkbenchQuestionnaireHistoryEntryState, historyIndex: number | null) {
    const answered = "response" in entry;
    const id = randomUUID();
    this.database.prepare(`
      INSERT INTO workbench_thread_questionnaires(
        id, thread_id, state, turn_id, item_id, request_key, request_id, title, summary, submit_label,
        insert_after_item_id, insert_after_item_index, resolved_at, history_index
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, threadId, answered ? "answered" : "pending", entry.turnId, entry.itemId, entry.requestKey,
      entry.request.id, entry.request.title, entry.request.summary, entry.request.submitLabel,
      answered ? entry.insertAfterItemId : null, answered ? entry.insertAfterItemIndex : null,
      answered ? entry.resolvedAt : null, historyIndex,
    );
    const questionStatement = this.database.prepare(`
      INSERT INTO workbench_thread_questionnaire_questions(
        questionnaire_id, question_index, question_id, header, question, allow_other, is_secret
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `);
    const optionStatement = this.database.prepare(`
      INSERT INTO workbench_thread_questionnaire_options(questionnaire_id, question_index, option_index, label, description)
      VALUES (?, ?, ?, ?, ?)
    `);
    const mcpTool = entry.request.mcpTool;
    if (mcpTool) {
      this.database.prepare(`
        INSERT INTO workbench_thread_questionnaire_mcp_tools(questionnaire_id, server, tool, title, description) VALUES (?, ?, ?, ?, ?)
      `).run(id, mcpTool.server, mcpTool.tool, mcpTool.title, mcpTool.description);
    }
    const mcpAuthorization = entry.request.mcpAuthorization;
    if (mcpAuthorization) {
      // The link is often one-time OAuth state; answered history keeps only where it pointed.
      this.database.prepare(`
        INSERT INTO workbench_thread_questionnaire_mcp_authorizations(questionnaire_id, server, host, url) VALUES (?, ?, ?, ?)
      `).run(id, mcpAuthorization.server, mcpAuthorization.host, answered ? null : mcpAuthorization.url ?? null);
    }
    const mcpConnection = entry.request.mcpConnection;
    if (mcpConnection) {
      this.database.prepare(`
        INSERT INTO workbench_thread_questionnaire_mcp_connections(questionnaire_id, server, url) VALUES (?, ?, ?)
      `).run(id, mcpConnection.server, mcpConnection.url);
    }
    const mcpRegistration = entry.request.mcpRegistration;
    if (mcpRegistration) {
      this.database.prepare(`
        INSERT INTO workbench_thread_questionnaire_mcp_registrations(questionnaire_id, server, command_line, scope) VALUES (?, ?, ?, ?)
      `).run(id, mcpRegistration.server, mcpRegistration.commandLine, mcpRegistration.scope);
    }
    const networkAccess = entry.request.networkAccess;
    if (networkAccess) {
      this.database.prepare("INSERT INTO workbench_thread_questionnaire_network_access(questionnaire_id, target) VALUES (?, ?)")
        .run(id, JSON.stringify(networkAccess.target));
    }
    entry.request.questions.forEach((question, questionIndex) => {
      questionStatement.run(id, questionIndex, question.id, question.header, question.question, Number(question.allowOther), Number(question.isSecret));
      question.options.forEach((option, optionIndex) => {
        optionStatement.run(id, questionIndex, optionIndex, option.label, option.description);
      });
    });
    if (!answered) return;
    const groupStatement = this.database.prepare(`
      INSERT INTO workbench_thread_questionnaire_answer_groups(questionnaire_id, questionnaire_state, question_id)
      VALUES (?, 'answered', ?)
    `);
    const answerStatement = this.database.prepare(`
      INSERT INTO workbench_thread_questionnaire_answers(questionnaire_id, question_id, answer_index, answer)
      VALUES (?, ?, ?, ?)
    `);
    for (const [questionId, group] of Object.entries(entry.response.answers)) {
      groupStatement.run(id, questionId);
      group.answers.forEach((answer, answerIndex) => answerStatement.run(id, questionId, answerIndex, answer));
    }
  }

  private readRequest(row: QuestionnaireRow, batch: QuestionnaireBatch): WorkbenchDurableQuestionnaire["request"] {
    const questions = batch.questions.get(row.id) ?? [];
    const options = batch.options.get(row.id) ?? [];
    const mcpTool = batch.mcpTools.get(row.id);
    const mcpAuthorization = batch.mcpAuthorizations.get(row.id);
    const mcpConnection = batch.mcpConnections.get(row.id);
    const mcpRegistration = batch.mcpRegistrations.get(row.id);
    const networkTarget = readNetworkTarget(batch.networkAccess.get(row.id));
    return {
      id: row.request_id, title: row.title, summary: row.summary, submitLabel: row.submit_label,
      ...(networkTarget ? { networkAccess: { target: networkTarget } } : {}),
      ...(mcpTool ? { mcpTool: { server: mcpTool.server, tool: mcpTool.tool, title: mcpTool.title, description: mcpTool.description } } : {}),
      ...(mcpAuthorization ? { mcpAuthorization: {
        server: mcpAuthorization.server, host: mcpAuthorization.host, ...(mcpAuthorization.url ? { url: mcpAuthorization.url } : {}),
      } } : {}),
      ...(mcpConnection ? { mcpConnection: { server: mcpConnection.server, url: mcpConnection.url } } : {}),
      ...(mcpRegistration ? {
        mcpRegistration: { server: mcpRegistration.server, commandLine: mcpRegistration.command_line, scope: mcpRegistration.scope },
      } : {}),
      questions: questions.map((question, questionIndex) => {
        if (question.question_index !== questionIndex) throw new Error("Questionnaire has incomplete question ordering.");
        return {
          id: question.question_id, header: question.header, question: question.question,
          allowOther: Boolean(question.allow_other), isSecret: Boolean(question.is_secret),
          options: options.filter((option) => option.question_index === questionIndex).map((option, optionIndex) => {
            if (option.option_index !== optionIndex) throw new Error("Questionnaire has incomplete option ordering.");
            return { label: option.label, description: option.description };
          }),
        };
      }),
    };
  }

  private readResponse(id: string, batch: QuestionnaireBatch): WorkbenchQuestionnaireHistoryEntryState["response"] {
    const groups = batch.groups.get(id) ?? [];
    const rows = batch.answers.get(id) ?? [];
    return {
      answers: Object.fromEntries(groups.map((group) => [
        group.question_id,
        { answers: rows.filter((row) => row.question_id === group.question_id).map((row, answerIndex) => {
          if (row.answer_index !== answerIndex) throw new Error("Questionnaire has incomplete answer ordering.");
          return row.answer;
        }) },
      ])),
    };
  }
}
