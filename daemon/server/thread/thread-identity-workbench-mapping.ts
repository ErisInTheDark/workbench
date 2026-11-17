/*
 * Exports:
 * - resolveNativeReference: resolve retained or canonical thread identity with bounded failure context.
 * - mapNativeQuestionnaire/mapNativeQuestionnaireHistory: project retained questionnaire identities.
 * - mapWorkbenchThreadStateRequest: validate project ownership and admit canonical mutation targets.
 * - NativeThreadStateIdentityOwners: committed identity lookup plus metadata-only cold admission.
 * - createWorkbenchQuestionnaireStatePorts: validate WB questionnaire ownership without live-turn admission.
 */
import type { WorkbenchHarness, WorkbenchQuestionnaireHistoryEntry } from "workbench-shared/types";
import { getWorkbenchLifecycleTurnId } from "workbench-shared/workbench/thread/thread-state";
import type { NativeTranscriptIdentityOwners } from "../transcript/thread-identity-transcript-mapping";
import type {
  WorkbenchDurableQuestionnaire, WorkbenchThreadStateRequest,
} from "workbench-shared/workbench/thread/thread-state";
import { z } from "workbench-shared/schema";
import { resolveQuestionnaireHistoryItemId } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import type WorkbenchHarnessController from "../providers/WorkbenchHarnessController";
import { ItemReferenceSchema, ProjectIdSchema, ThreadReferenceSchema, TurnReferenceSchema, WorkbenchItemIdSchema } from "workbench-shared/workbench/identity";
import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type WorkbenchThreadStateController from "./WorkbenchThreadStateController";
import type { WorkbenchQuestionnaireControllerOptions } from "../interactions/WorkbenchQuestionnaireController";

export function createWorkbenchQuestionnaireStatePorts(
  owners: NativeTranscriptIdentityOwners,
  state: Pick<WorkbenchThreadStateController, "getCanonicalThreadEntry" | "setPendingQuestionnaire" | "clearPendingQuestionnaire" | "subscribe">,
  /** The cwd project the questionnaire caller acts in; the caller breaks ties between projects sharing a root. */
  resolveProject: (cwd: string, callerThreadId: string) => Promise<ProjectId>,
): Pick<WorkbenchQuestionnaireControllerOptions, "clearPending" | "publishPending" | "resolveThread" | "subscribePending"> {
  const { threads, items } = owners;
  const resolveThread = async (threadId: WorkbenchThreadId, projectId?: ProjectId) => {
    const thread = await threads.resolve({ threadId, ...(projectId ? { projectId } : {}) });
    if (!thread) throw new Error("The questionnaire caller has no admitted thread identity.");
    return thread;
  };
  return {
    clearPending: async (threadId, requestKey, answered) => {
      const thread = await resolveThread(threadId);
      await state.clearPendingQuestionnaire(thread.projectId, thread.threadId, requestKey, answered);
    },
    publishPending: async (threadId, questionnaire) => {
      const thread = await resolveThread(threadId);
      const turn = questionnaire.turnId === null ? null : await threads.resolveTurn({ threadId: thread.threadId, turnId: questionnaire.turnId });
      if (questionnaire.turnId !== null && !turn) throw new Error("The questionnaire turn has no admitted identity.");
      // Workbench allocates this UUID before publishing the request. Commit its
      // identity first so pending state can reference it without a transcript body.
      let itemId = null;
      if (questionnaire.itemId !== null) {
        const [item] = await items.admit([{
          itemId: WorkbenchItemIdSchema.parse(questionnaire.itemId), threadId: thread.threadId,
          sources: [],
        }]);
        if (!item) throw new Error("The questionnaire item identity was not admitted.");
        itemId = item.itemId;
      }
      const canonical = { ...questionnaire, itemId, turnId: turn?.turnId ?? null };
      await state.setPendingQuestionnaire(thread.projectId, thread.threadId, canonical);
    },
    resolveThread: async (cwd, threadId) => {
      const projectId = await resolveProject(cwd, threadId);
      const thread = await resolveThread(threadId, projectId);
      const entry = await state.getCanonicalThreadEntry(projectId, thread.threadId);
      if (!entry || entry.entryKind === "draft") throw new Error("The questionnaire caller has no stored thread in this cwd project.");
      const pending = entry.pendingQuestionnaire;
      const lifecycleTurnId = getWorkbenchLifecycleTurnId(entry.lifecycle);
      return {
        projectId,
        turnId: lifecycleTurnId,
        pendingQuestionnaire: pending,
      };
    },
    subscribePending: listener => state.subscribe((projectId, entry) => {
      if (entry.entryKind === "draft") return;
      const thread = threads.knownThread(entry.threadId);
      if (thread.projectId !== projectId) throw new Error("Questionnaire observation crossed project ownership.");
      listener({ projectId: thread.projectId, requestKey: entry.pendingQuestionnaire?.requestKey ?? null, threadId: thread.threadId });
    }),
  };
}

export type NativeThreadStateIdentityOwners = NativeTranscriptIdentityOwners
  & Partial<Pick<WorkbenchHarnessController, "resolveThreadIdentity" | "resolveTurnIdentity">>;

/** A canonical or retained thread reference; a native reference may name its provider to narrow the lookup. */
type ThreadIdentity = { harness?: WorkbenchHarness; threadId: string };

export async function resolveNativeReference(owners: NativeThreadStateIdentityOwners, identity: { threadId: string; harness?: WorkbenchHarness }, projectId?: string) {
  const input = { ...identity, threadId: ThreadReferenceSchema.parse(identity.threadId), ...(projectId ? { projectId: ProjectIdSchema.parse(projectId) } : {}) };
  try {
    const thread = await owners.threads.resolve(input)
      ?? (identity.harness ? await owners.resolveThreadIdentity?.(input) : null);
    if (!thread) throw new Error("Thread metadata has not been admitted for public projection.");
    // The scoped resolver owns alias-aware project validation. Comparing its
    // canonical result with the original address would reject retained aliases.
    return thread;
  } catch (cause) {
    const context = Object.fromEntries(Object.entries(input).map(([key, value]) => [
      key, value.replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 160),
    ]));
    const detail = (cause instanceof Error ? cause.message : "Identity lookup failed")
      .replace(/[\u0000-\u001f\u007f-\u009f]/gu, "").slice(0, 500);
    throw new Error(`Thread identity projection ${JSON.stringify(context)}: ${detail}`, { cause });
  }
}

async function mapNativeTurnReference(owners: NativeThreadStateIdentityOwners, identity: ThreadIdentity, turnId: string) {
  const thread = await resolveNativeReference(owners, identity);
  const turn = await owners.threads.resolveTurn({ threadId: thread.threadId, turnId: TurnReferenceSchema.parse(turnId) })
    ?? await owners.resolveTurnIdentity?.({ ...identity, threadId: ThreadReferenceSchema.parse(identity.threadId), turnId: TurnReferenceSchema.parse(turnId) });
  if (!turn) throw new Error("Turn metadata has not been admitted for public projection.");
  return turn.turnId;
}

export async function mapNativeQuestionnaire(owners: NativeTranscriptIdentityOwners, identity: ThreadIdentity, questionnaire: Omit<WorkbenchDurableQuestionnaire, "turnId"> & { turnId: string | null }) {
  const thread = await resolveNativeReference(owners, identity);
  const turnId = questionnaire.turnId === null ? null : await mapNativeTurnReference(owners, identity, questionnaire.turnId);
  let itemId = questionnaire.itemId;
  if (itemId !== null) {
    const reference = ItemReferenceSchema.parse(itemId);
    const known = turnId ? owners.items.findItemIdForReference(thread.threadId, turnId, reference) : undefined;
    const existing = known ? null : await owners.items.resolve({ threadId: thread.threadId, itemId: reference, ...(turnId ? { turnId } : {}) });
    if (known || existing) itemId = known ?? existing!.itemId;
    else {
      if (!turnId && !z.uuid().safeParse(itemId).success) throw new Error("Legacy questionnaire item has no owning turn.");
      const [admitted] = await owners.items.admit([{
        threadId: thread.threadId,
        ...(z.uuid().safeParse(itemId).success ? { itemId: WorkbenchItemIdSchema.parse(itemId) } : {}),
        sources: turnId ? [{
          turnId,
          kind: "stable",
          reference: itemId,
          component: { kind: "item", index: 0 },
        }] : [],
      }]);
      itemId = admitted!.itemId;
    }
  }
  return { ...questionnaire, turnId, itemId };
}

export async function mapNativeQuestionnaireHistory(owners: NativeTranscriptIdentityOwners, identity: ThreadIdentity, entry: WorkbenchQuestionnaireHistoryEntry): Promise<WorkbenchQuestionnaireHistoryEntry> {
  const thread = await resolveNativeReference(owners, identity);
  const questionnaire = await mapNativeQuestionnaire(owners, identity, { ...entry, itemId: resolveQuestionnaireHistoryItemId(entry) });
  const turnId = questionnaire.turnId!;
  let insertAfterItemId = entry.insertAfterItemId;
  if (insertAfterItemId !== null) {
    const reference = ItemReferenceSchema.parse(insertAfterItemId);
    const known = owners.items.findItemIdForReference(thread.threadId, turnId, reference);
    const existing = known ? null : await owners.items.resolve({ threadId: thread.threadId, turnId, itemId: reference });
    if (!known && !existing && entry.insertAfterItemIndex === null) throw new Error("Legacy questionnaire placement has no resolved item or position.");
    insertAfterItemId = known ?? existing?.itemId ?? null;
  }
  // This is the retained JSON renderer's placement input, not SQLite ordering.
  return { ...entry, ...questionnaire, threadId: thread.threadId, turnId, insertAfterItemId };
}

export async function mapWorkbenchThreadStateRequest(owners: NativeTranscriptIdentityOwners, request: WorkbenchThreadStateRequest): Promise<WorkbenchThreadStateRequest> {
  const projectId = "projectId" in request ? request.projectId : undefined;
  let result = request;
  if ("threadId" in request) {
    const thread = await resolveNativeReference(owners, { threadId: request.threadId }, projectId);
    const turn = "turnId" in request && request.turnId
      ? await owners.threads.resolveTurn({ threadId: thread.threadId, turnId: TurnReferenceSchema.parse(request.turnId) }) : null;
    if ("turnId" in request && request.turnId && !turn) throw new Error("Requested turn does not belong to the thread.");
    result = { ...result, threadId: thread.threadId,
      ...("turnId" in request ? { turnId: turn?.turnId ?? request.turnId } : {}),
    } as WorkbenchThreadStateRequest;
  }
  if (request.method === "workbench/thread-state/questionnaire/resolve") {
    result = { ...result, entry: await mapNativeQuestionnaireHistory(owners, { threadId: request.threadId }, {
      ...request.entry,
      itemId: request.entry.itemId ?? null,
      insertAfterItemId: request.entry.insertAfterItemId ?? null,
      insertAfterItemIndex: request.entry.insertAfterItemIndex ?? null,
    }) } as WorkbenchThreadStateRequest;
  }
  return result;
}
