/*
 * Exports:
 * - createThreadDocumentKey: build the identity key for a thread document; a thread keeps it across provider changes.
 * - createThreadDocumentKeyForThread: build a document key from a thread payload.
 * - getThreadDocumentFromSnapshot: resolve a thread payload from a document snapshot by thread id.
 */

import type { ThreadPayload, WorkbenchThreadDocumentSnapshot } from "workbench-shared/types";
import { ThreadDocumentKeySchema, type DraftId, type WorkbenchThreadId } from "workbench-shared/workbench/identity";

export function createThreadDocumentKey(threadId: WorkbenchThreadId | DraftId) {
  return ThreadDocumentKeySchema.parse(`thread:${threadId}`);
}

export function createThreadDocumentKeyForThread(thread: Pick<ThreadPayload, "id">) {
  return createThreadDocumentKey(thread.id);
}

export function getThreadDocumentFromSnapshot(
  snapshot: WorkbenchThreadDocumentSnapshot,
  threadId: string,
) {
  const key = snapshot.keysByThreadId[threadId] ?? "";
  return key ? snapshot.documentsByKey[key] ?? null : null;
}
