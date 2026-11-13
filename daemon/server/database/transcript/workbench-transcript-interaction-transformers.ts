/*
 * Keywords: transcript, transform, web search, questionnaire, steer, identity.
 * Exports:
 * - WorkbenchInteractionTransform: relational interaction mutations.
 * - transformInteractionTranscriptItem: convert provider web-search items.
 * - resolveQuestionnaireTranscriptSourceId: retain private questionnaire source lookup.
 * - resolveSteerTranscriptSourceId: retain private steer source lookup.
 * - transformQuestionnaireEntry: convert settled questionnaires and approvals.
 * - transformSteerEntry: convert a delivered steer to a typed user-message row.
 * - heldSteerPartMutations: replace one held steer's typed input parts.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { resolveQuestionnaireHistoryItemId } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import { resolveSteerTranscriptSourceId } from "workbench-shared/workbench/thread/thread-steer-history";
export { resolveSteerTranscriptSourceId } from "workbench-shared/workbench/thread/thread-steer-history";
import type {
  WorkbenchQuestionnaireHistoryEntry,
  WorkbenchSteerHistoryEntry,
} from "workbench-shared/types";
import { interactionTables, itemTables } from "../workbench-database-schema.ts";
import { heldSteerTables } from "workbench-shared/workbench/database/schema/item-schema";
import {
  deleteRows,
  insertRow,
  upsertRow,
  type WorkbenchDatabaseMutation,
} from "workbench-shared/database/workbench-database-statements";
import type {
  WorkbenchTranscriptItemTransform,
  WorkbenchTranscriptItemTransformContext,
} from "./workbench-transcript-transform-registry.ts";

export interface WorkbenchInteractionTransform extends WorkbenchTranscriptItemTransform {
}

export function resolveQuestionnaireTranscriptSourceId(entry: WorkbenchQuestionnaireHistoryEntry) {
  return resolveQuestionnaireHistoryItemId(entry);
}

function actionFields(action: Extract<ThreadItem, { type: "webSearch" }>["action"]) {
  if (!action) return { action_kind: "none" as const };
  if (action.type === "search") {
    return {
      action_kind: "search" as const,
      action_query: action.query,
    };
  }
  if (action.type === "openPage") {
    return {
      action_kind: "openPage" as const,
      url: action.url,
    };
  }
  if (action.type === "findInPage") {
    return {
      action_kind: "findInPage" as const,
      url: action.url,
      pattern: action.pattern,
    };
  }
  return { action_kind: "other" as const };
}

export function transformInteractionTranscriptItem(
  { item, itemId, lifecycle }: WorkbenchTranscriptItemTransformContext,
): WorkbenchTranscriptItemTransform | null {
  if (item.type !== "webSearch") return null;
  const queries = item.action?.type === "search"
    ? item.action.queries ?? (item.action.query ? [item.action.query] : [])
    : [];
  return {
    itemType: "webSearch",
    cleanup: [
      deleteRows(interactionTables.threadWebSearchQueries, { item_id: itemId }),
      deleteRows(interactionTables.threadWebSearchResults, { item_id: itemId }),
    ],
    mutations: [
      upsertRow(interactionTables.threadItemWebSearches, {
        item_id: itemId,
        state: lifecycle === "streaming" ? "inProgress" : lifecycle === "completed" ? "completed" : "failed",
        query: item.query,
        ...actionFields(item.action),
        error_text: null,
      }, {
        conflictColumns: ["item_id"],
        updateColumns: ["state", "query", "action_kind", "action_query", "url", "pattern", "error_text"],
      }),
      ...queries.map((query, queryIndex) => insertRow(interactionTables.threadWebSearchQueries, {
        item_id: itemId,
        query_index: queryIndex,
        query,
      })),
      ...(item.results ?? []).map((result, resultIndex) => insertRow(interactionTables.threadWebSearchResults, {
        item_id: itemId,
        result_index: resultIndex,
        opaque_json: JSON.stringify(result),
      })),
    ],
  };
}

export function transformQuestionnaireEntry(
  entry: WorkbenchQuestionnaireHistoryEntry,
  itemId: number,
): WorkbenchInteractionTransform {
  const command = entry.request.approval?.command;
  const itemType = command ? "approval" : "questionnaire";
  const mutations: WorkbenchDatabaseMutation[] = [
    upsertRow(interactionTables.threadItemInteractions, {
      item_id: itemId,
      item_type: itemType,
      thread_id: entry.threadId,
      request_key: entry.requestKey,
      request_id: entry.request.id,
      title: entry.request.title,
      summary: entry.request.summary,
      submit_label: entry.request.submitLabel,
      state: "answered",
      error_text: null,
      resolved_at: entry.resolvedAt,
    }, {
      conflictColumns: ["item_id"],
      updateColumns: [
        "item_type",
        "request_key",
        "request_id",
        "title",
        "summary",
        "submit_label",
        "state",
        "error_text",
        "resolved_at",
      ],
    }),
  ];
  for (const [questionIndex, question] of entry.request.questions.entries()) {
    mutations.push(insertRow(interactionTables.threadInteractionQuestions, {
      item_id: itemId,
      question_index: questionIndex,
      question_id: question.id,
      header: question.header,
      question: question.question,
      allow_other: question.allowOther ? 1 : 0,
      is_secret: question.isSecret ? 1 : 0,
    }));
    for (const [optionIndex, option] of question.options.entries()) {
      mutations.push(insertRow(interactionTables.threadInteractionOptions, {
        item_id: itemId,
        question_index: questionIndex,
        option_index: optionIndex,
        label: option.label,
        description: option.description,
      }));
    }
    const answer = entry.response.answers[question.id];
    for (const [answerIndex, value] of (answer?.answers ?? []).entries()) {
      mutations.push(insertRow(interactionTables.threadInteractionAnswers, {
        item_id: itemId,
        question_id: question.id,
        answer_index: answerIndex,
        answer: value,
      }));
    }
  }
  const mcpTool = entry.request.mcpTool;
  if (mcpTool) {
    mutations.push(upsertRow(interactionTables.threadInteractionMcpTools, {
      item_id: itemId, server: mcpTool.server, tool: mcpTool.tool, title: mcpTool.title ?? null, description: mcpTool.description,
    }, { conflictColumns: ["item_id"], updateColumns: ["server", "tool", "title", "description"] }));
  }
  const mcpAuthorization = entry.request.mcpAuthorization;
  if (mcpAuthorization) {
    mutations.push(upsertRow(interactionTables.threadInteractionMcpAuthorizations, {
      item_id: itemId, server: mcpAuthorization.server, host: mcpAuthorization.host,
    }, { conflictColumns: ["item_id"], updateColumns: ["server", "host"] }));
  }
  const mcpConnection = entry.request.mcpConnection;
  if (mcpConnection) {
    mutations.push(upsertRow(interactionTables.threadInteractionMcpConnections, {
      item_id: itemId, server: mcpConnection.server, url: mcpConnection.url,
    }, { conflictColumns: ["item_id"], updateColumns: ["server", "url"] }));
  }
  const mcpRegistration = entry.request.mcpRegistration;
  if (mcpRegistration) {
    mutations.push(upsertRow(interactionTables.threadInteractionMcpRegistrations, {
      item_id: itemId, server: mcpRegistration.server, command_line: mcpRegistration.commandLine, scope: mcpRegistration.scope,
    }, { conflictColumns: ["item_id"], updateColumns: ["server", "command_line", "scope"] }));
  }
  const networkAccess = entry.request.networkAccess;
  if (networkAccess) {
    mutations.push(upsertRow(interactionTables.threadInteractionNetworkAccess, {
      item_id: itemId, target: JSON.stringify(networkAccess.target),
    }, { conflictColumns: ["item_id"], updateColumns: ["target"] }));
  }
  if (command) {
    mutations.push(upsertRow(interactionTables.threadApprovalCommandContexts, {
      item_id: itemId,
      command: command.command,
      cwd: command.cwd,
      justification: command.justification ?? null,
      network_target: command.networkTarget ?? null,
    }, {
      conflictColumns: ["item_id"],
      updateColumns: ["command", "cwd", "justification", "network_target"],
    }));
    for (const [actionIndex, action] of command.commandActions.entries()) {
      mutations.push(insertRow(interactionTables.threadApprovalCommandActions, {
        item_id: itemId,
        action_index: actionIndex,
        action_kind: action.type,
        command: action.command,
        name: action.type === "read" ? action.name : null,
        path: action.type === "read" || action.type === "listFiles" || action.type === "search"
          ? action.path
          : null,
        query: action.type === "search" ? action.query : null,
      }));
    }
  }
  return {
    itemType,
    cleanup: [
      deleteRows(interactionTables.threadInteractionAnswers, { item_id: itemId }),
      deleteRows(interactionTables.threadInteractionOptions, { item_id: itemId }),
      deleteRows(interactionTables.threadInteractionQuestions, { item_id: itemId }),
      deleteRows(interactionTables.threadApprovalCommandActions, { item_id: itemId }),
      deleteRows(interactionTables.threadInteractionMcpTools, { item_id: itemId }),
      deleteRows(interactionTables.threadInteractionMcpAuthorizations, { item_id: itemId }),
      deleteRows(interactionTables.threadInteractionMcpConnections, { item_id: itemId }),
      deleteRows(interactionTables.threadInteractionMcpRegistrations, { item_id: itemId }),
      deleteRows(interactionTables.threadInteractionNetworkAccess, { item_id: itemId }),
    ],
    mutations,
  };
}

/** Held input parts, replaced whole; audio keeps typed rows here because no transcript owner exists yet. */
export function heldSteerPartMutations(entry: WorkbenchSteerHistoryEntry, steerId: number): WorkbenchDatabaseMutation[] {
  return [
    deleteRows(heldSteerTables.threadHeldSteerParts, { steer_id: steerId }),
    ...entry.input.map((part, partIndex) => {
      const base = { steer_id: steerId, part_index: partIndex };
      switch (part.type) {
        case "text": return insertRow(heldSteerTables.threadHeldSteerParts, { ...base, part_type: "text", text: part.text });
        case "image":
          return insertRow(heldSteerTables.threadHeldSteerParts, { ...base, part_type: "image", url: part.url, image_detail: part.detail ?? null });
        case "localImage":
          return insertRow(heldSteerTables.threadHeldSteerParts, { ...base, part_type: "localImage", path: part.path, image_detail: part.detail ?? null });
        case "audio": return insertRow(heldSteerTables.threadHeldSteerParts, { ...base, part_type: "audio", url: part.url });
        case "localAudio": return insertRow(heldSteerTables.threadHeldSteerParts, { ...base, part_type: "localAudio", path: part.path });
        case "skill":
        case "mention":
          return insertRow(heldSteerTables.threadHeldSteerParts, { ...base, part_type: part.type, path: part.path, name: part.name });
      }
      throw new Error("Unsupported held steer part.");
    }),
  ];
}

/** Only a delivered steer becomes a transcript item; held states live in `thread_held_steers`. */
export function transformSteerEntry(
  entry: WorkbenchSteerHistoryEntry,
  itemId: number,
): WorkbenchInteractionTransform {
  if (entry.status !== "sent") throw new Error("Only a delivered steer can become a transcript item.");
  if (entry.input.some((part) => part.type === "audio" || part.type === "localAudio")) {
    return {
      itemType: "unknown",
      cleanup: [],
      mutations: [
        upsertRow(itemTables.threadItemUnknown, {
          item_id: itemId,
          native_type: "workbenchSteer",
          safe_json: JSON.stringify(entry),
        }, {
          conflictColumns: ["item_id"],
          updateColumns: ["native_type", "safe_json"],
        }),
      ],
    };
  }
  return {
    itemType: "userMessage",
    cleanup: [deleteRows(itemTables.threadUserMessageParts, { item_id: itemId })],
    mutations: [
      upsertRow(itemTables.threadItemUserMessages, {
        item_id: itemId,
        input_kind: "steer",
        delivery_state: "delivered",
        client_id: entry.clientUserMessageId ?? null,
        error_text: null,
      }, {
        conflictColumns: ["item_id"],
        updateColumns: ["input_kind", "delivery_state", "client_id", "error_text"],
      }),
      ...entry.input.map((part, partIndex) => {
        if (part.type === "text") {
          return insertRow(itemTables.threadUserMessageParts, {
            item_id: itemId,
            part_index: partIndex,
            part_type: "text",
            text: part.text,
          });
        }
        if (part.type === "image") {
          return insertRow(itemTables.threadUserMessageParts, {
            item_id: itemId,
            part_index: partIndex,
            part_type: "image",
            url: part.url,
            image_detail: part.detail ?? null,
          });
        }
        if (part.type === "localImage") {
          return insertRow(itemTables.threadUserMessageParts, {
            item_id: itemId,
            part_index: partIndex,
            part_type: "localImage",
            path: part.path,
            image_detail: part.detail ?? null,
          });
        }
        if (part.type === "skill" || part.type === "mention") {
          return insertRow(itemTables.threadUserMessageParts, {
            item_id: itemId,
            part_index: partIndex,
            part_type: part.type,
            path: part.path,
            name: part.name,
          });
        }
        throw new Error(`Unsupported visible steer part: ${part.type}`);
      }),
    ],
  };
}
