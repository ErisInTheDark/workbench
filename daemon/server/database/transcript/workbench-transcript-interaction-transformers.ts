/*
 * Keywords: transcript, transform, web search, questionnaire, steer, identity.
 * Exports:
 * - WorkbenchInteractionTransform: relational interaction mutations.
 * - transformInteractionTranscriptItem: convert provider web-search items.
 * - resolveQuestionnaireTranscriptSourceId: retain private questionnaire source lookup.
 * - resolveSteerTranscriptSourceId: retain private steer source lookup.
 * - transformQuestionnaireEntry: convert settled questionnaires and approvals, with where a background one was asked and how it was set aside.
 * - transformSteerEntry: convert a delivered steer to a typed user-message row.
 * - heldSteerPartMutations: replace one held steer's typed input parts.
 */
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { resolveQuestionnaireHistoryItemId } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import { WorkbenchPermissionSubject } from "workbench-shared/workbench/thread/thread-permission-subject";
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

export type WorkbenchInteractionTransform = WorkbenchTranscriptItemTransform;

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
      state: entry.setAside ? "cancelled" : "answered",
      error_text: null,
      resolved_at: entry.resolvedAt,
      delegate_thread_id: entry.delegate?.threadId ?? null,
      delegate_title: entry.delegate?.title ?? null,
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
        "delegate_thread_id",
        "delegate_title",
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
      reaction: question.reaction ? 1 : 0,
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
  if (entry.askedAfterItemId || entry.setAside) {
    mutations.push(upsertRow(interactionTables.threadInteractionBackgroundAsks, {
      item_id: itemId, asked_after_item_id: entry.askedAfterItemId ?? null, set_aside: entry.setAside ?? null,
    }, { conflictColumns: ["item_id"], updateColumns: ["asked_after_item_id", "set_aside"] }));
  }
  const permission = entry.request.permission;
  if (permission) {
    mutations.push(upsertRow(interactionTables.threadInteractionPermissions, {
      item_id: itemId, subject: JSON.stringify(WorkbenchPermissionSubject.answered(permission)),
    }, { conflictColumns: ["item_id"], updateColumns: ["subject"] }));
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
      deleteRows(interactionTables.threadInteractionPermissions, { item_id: itemId }),
      deleteRows(interactionTables.threadInteractionBackgroundAsks, { item_id: itemId }),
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
        case "file":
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
        if (part.type === "skill" || part.type === "mention" || part.type === "file") {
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
