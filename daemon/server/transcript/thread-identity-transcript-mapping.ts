/*
 * Exports:
 * - mapNativeTranscriptObservation: translate admitted native references for canonical recording.
 * - admitNativeTranscriptObservations: admit missing structural identities before publication or body recording.
 * - NativeTranscriptIdentityOwners: database-owned admission and committed projection ports.
 */
import { resolveQuestionnaireHistoryItemId } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import { getWorkbenchThreadItemIdentityKind } from "workbench-shared/workbench/thread/thread-item-identity";
import { z } from "workbench-shared/schema";
import { resolveSteerTranscriptSourceId } from "workbench-shared/workbench/thread/thread-steer-history";
import type { WorkbenchHarness, WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import type { WorkbenchNativeThreadIdentity } from "../database/thread-identity/workbench-thread-identity-types";
import type { NativeTranscriptAtomicObservation, NativeTranscriptObservation, WorkbenchTranscriptObservation, WorkbenchTranscriptItemIdentityAdmission, WorkbenchTranscriptItemSource } from "../database/transcript/workbench-transcript-types";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type WorkbenchThreadIdentityController from "../thread/WorkbenchThreadIdentityController";
import type WorkbenchTranscriptIdentityController from "./WorkbenchTranscriptIdentityController";
import { ItemReferenceSchema, NativeThreadIdSchema, NativeTurnIdSchema, WorkbenchItemIdSchema, WorkbenchTurnIdSchema, type WorkbenchTurnId } from "workbench-shared/workbench/identity";

type IdentityOwners = {
  threads: Pick<WorkbenchThreadIdentityController, "knownTurn" | "workbenchIdForNative" | "workbenchTurnIdForNative" | "knownNativeBinding">;
  items: Pick<WorkbenchTranscriptIdentityController, "admit" | "hasAdmitted" | "findItemIdForSource" | "itemIdForSource" | "itemIdForReference">;
};
type WorkbenchNativeTurnIdentity = WorkbenchNativeThreadIdentity & {
  nativeTurnId: import("workbench-shared/workbench/identity").NativeTurnId;
};
export interface NativeTranscriptIdentityOwners {
  threads: WorkbenchThreadIdentityController;
  items: WorkbenchTranscriptIdentityController;
}
type CatalogObservation = Extract<NativeTranscriptAtomicObservation, { kind: "thread" | "turn" }>;
type ObservationMappers = {
  [Kind in NativeTranscriptObservation["kind"]]:
    (input: Extract<NativeTranscriptObservation, { kind: Kind }>) => Extract<WorkbenchTranscriptObservation, { kind: Kind }>;
};

function wholeItemSource(
  turnId: WorkbenchTurnId,
  kind: WorkbenchTranscriptItemSource["kind"],
  reference: string,
): WorkbenchTranscriptItemSource {
  return { turnId, kind, reference, component: { kind: "item", index: 0 } };
}

function steerSources(entry: WorkbenchSteerHistoryEntry, turnId: WorkbenchTurnId, classify: typeof getWorkbenchThreadItemIdentityKind): WorkbenchTranscriptItemSource[] {
  if (entry.status === "sent") {
    const sources: WorkbenchTranscriptItemSource[] = [];
    if (entry.canonicalItemId) {
      sources.push(wholeItemSource(turnId, classify({ id: entry.canonicalItemId }), entry.canonicalItemId));
    }
    if (entry.clientUserMessageId) {
      sources.push(wholeItemSource(turnId, "client", entry.clientUserMessageId));
    }
    if (sources.length) return sources;
  }
  return [wholeItemSource(turnId, "stable", resolveSteerTranscriptSourceId(entry))];
}

function steerAttemptReference(entry: WorkbenchSteerHistoryEntry, publicItemId?: string) {
  // The queued attempt ID is not evidence that it owns the delivered provider message.
  return entry.status === "sent" && (entry.canonicalItemId || entry.clientUserMessageId)
    ? undefined
    : publicItemId ?? entry.itemId ?? undefined;
}

export async function admitNativeTranscriptObservations(
  owners: NativeTranscriptIdentityOwners,
  observations: readonly NativeTranscriptObservation[],
  provider: WorkbenchHarness,
  classify: typeof getWorkbenchThreadItemIdentityKind = getWorkbenchThreadItemIdentityKind,
) {
  const facts = observations.flatMap<NativeTranscriptAtomicObservation | Extract<NativeTranscriptObservation, { kind: "captureGap" }>>((observation) => {
    switch (observation.kind) {
      case "canonicalWindow":
      case "providerTurnScope": return observation.observations;
      case "turnCatalog": return observation.catalog;
      case "usageWindow": return [...observation.catalog, ...observation.observations];
      // Compaction identity is minted or resolved by the repository at settlement.
      case "contextCompaction": return [];
      default: return [observation];
    }
  });
  const turns = facts.filter((fact) => fact.kind === "turn");
  await owners.threads.observeTurns(turns.filter((fact) => fact.nativeTurnId !== null
    && !owners.threads.findNativeTurn({
      harness: fact.harnessId, nativeLocation: fact.nativeLocation,
      nativeThreadId: fact.nativeThreadId, nativeTurnId: fact.nativeTurnId,
    })).map((fact) => ({
      ...fact,
      threadId: owners.threads.workbenchIdForNative({
        harness: fact.harnessId, nativeLocation: fact.nativeLocation, nativeThreadId: fact.nativeThreadId,
      }),
    })));
  const items: WorkbenchTranscriptItemIdentityAdmission[] = [];
  for (const fact of facts) {
    if (fact.kind !== "item" && fact.kind !== "questionnaire" && fact.kind !== "steer") continue;
    const nativeThreadId = fact.kind === "item" ? fact.threadId : fact.entry.threadId;
    const nativeTurnId = fact.kind === "item" ? fact.turnId : fact.entry.turnId;
    const native = owners.threads.knownNativeBinding(provider, nativeThreadId);
    const threadId = owners.threads.workbenchIdForNative(native);
    const turnId = owners.threads.workbenchTurnIdForNative({ ...native, nativeTurnId });
    const sourceReference = fact.kind === "item" ? fact.item.id
      : fact.kind === "questionnaire" ? resolveQuestionnaireHistoryItemId(fact.entry)
        : resolveSteerTranscriptSourceId(fact.entry);
    const sources: WorkbenchTranscriptItemSource[] = fact.kind === "steer" ? steerSources(fact.entry, turnId, classify) : [
      wholeItemSource(turnId, fact.kind === "item" ? classify(fact.item) : "stable", sourceReference),
      ...(fact.kind === "item" && fact.item.type === "userMessage" && fact.item.clientId
        ? [wholeItemSource(turnId, "client", fact.item.clientId)] : []),
      ...(fact.kind === "item" ? (fact.timeline?.aliases ?? []).map((alias) => (
        wholeItemSource(turnId, classify({ id: alias }), alias)
      )) : []),
    ];
    const itemReference = fact.kind === "item" ? fact.publicItemId
      : fact.kind === "steer" ? steerAttemptReference(fact.entry, fact.publicItemId)
        : fact.publicItemId ?? fact.entry.itemId ?? undefined;
    const itemId = z.uuid().safeParse(itemReference).success ? WorkbenchItemIdSchema.parse(itemReference) : undefined;
    const known = owners.items.findItemIdForSource(threadId, sources[0]!);
    if (known && (!itemId || itemId === known)
      && sources.every((source) => owners.items.findItemIdForSource(threadId, source) === known)) continue;
    items.push({
      threadId, ...(itemId ? { itemId } : {}),
      sources,
    });
  }
  if (items.length) await owners.items.admit(items);
}

export function mapNativeTranscriptObservation(
  owners: IdentityOwners,
  native: WorkbenchNativeThreadIdentity | null,
  observation: NativeTranscriptObservation,
  classify: typeof getWorkbenchThreadItemIdentityKind = getWorkbenchThreadItemIdentityKind,
  mapItem?: (native: WorkbenchNativeTurnIdentity, item: ThreadItem) => ThreadItem,
): WorkbenchTranscriptObservation {
  if (observation.kind === "nativeEvidence" && observation.threadId === null) {
    if (observation.turnId !== null || observation.itemId !== null) throw new Error("Transcript evidence references require an owning thread.");
    return { ...observation, threadId: null, turnId: null, itemId: null };
  }
  if (native === null) throw new Error("Owned transcript facts require an admitted native execution.");
  const threadId = (source: string) => owners.threads.workbenchIdForNative({ ...native, nativeThreadId: NativeThreadIdSchema.parse(source) });
  const turnId = (thread: string, source: string) => owners.threads.workbenchTurnIdForNative({
    ...native, nativeThreadId: NativeThreadIdSchema.parse(thread), nativeTurnId: NativeTurnIdSchema.parse(source),
  });
  const itemId = (thread: string, turn: string, source: string) => owners.items.itemIdForReference(
    threadId(thread), turnId(thread, turn), ItemReferenceSchema.parse(source),
  );
  // Each discriminator selects its matching typed handler; only the indexed call needs narrowing.
  const mapAtomic = (input: NativeTranscriptAtomicObservation) => mappings[input.kind](input as never);
  const mapCatalog = (input: CatalogObservation) => mappings[input.kind](input as never);
  const mappings: ObservationMappers = {
    providerCursor: (input) => ({
      ...input, threadId: threadId(input.threadId), turnId: turnId(input.threadId, input.turnId),
    }),
    threadContextUsage: (input) => ({ ...input, threadId: threadId(input.threadId) }),
    thread: (input) => ({ ...input, threadId: threadId(input.threadId) }),
    turn: (input) => {
      const id = input.nativeTurnId === null ? WorkbenchTurnIdSchema.parse(input.turnId) : turnId(input.threadId, input.nativeTurnId);
      const admitted = owners.threads.knownTurn(id);
      if (admitted.threadId !== threadId(input.threadId)) throw new Error("Transcript turn changed its admitted owner.");
      return {
        ...input, threadId: admitted.threadId, turnId: id, turnIndex: admitted.turnIndex,
        nativeLocation: admitted.native.nativeLocation,
      };
    },
    turnUsageContext: (input) => ({
      ...input, threadId: threadId(input.threadId), turnId: turnId(input.threadId, input.turnId),
    }),
    turnTokenUsage: (input) => ({
      ...input, threadId: threadId(input.threadId), turnId: turnId(input.threadId, input.turnId),
    }),
    modelResponse: (input) => ({
      ...input, threadId: threadId(input.threadId), turnId: turnId(input.threadId, input.turnId),
    }),
    toolResultSpill: (input) => ({
      ...input, threadId: threadId(input.threadId), turnId: turnId(input.threadId, input.turnId),
    }),
    item: (input) => {
      const destination = {
        ...native, nativeThreadId: input.threadId, nativeTurnId: input.turnId,
      };
      const mapped = mapItem?.(destination, input.item) ?? {
        ...input.item,
        id: owners.items.itemIdForSource(
          threadId(input.threadId),
          wholeItemSource(turnId(input.threadId, input.turnId), classify(input.item), input.item.id),
        ),
      };
      const publicItemId = WorkbenchItemIdSchema.parse(mapped.id);
      return {
        ...input, threadId: threadId(input.threadId), turnId: turnId(input.threadId, input.turnId),
        publicItemId,
        item: { ...mapped, id: input.item.id },
        ...(input.timeline ? { timeline: { ...input.timeline, itemId: mapped.id } } : {}),
      };
    },
    questionnaire: (input) => {
      const entry = input.entry;
      const id = itemId(entry.threadId, entry.turnId, input.publicItemId ?? resolveQuestionnaireHistoryItemId(entry));
      return {
        ...input, publicItemId: id,
        entry: {
          ...entry, threadId: threadId(entry.threadId), turnId: turnId(entry.threadId, entry.turnId), itemId: id,
          // Compatibility has already supplied list order; anchors have no durable authority.
          insertAfterItemId: null, insertAfterItemIndex: null,
        },
      };
    },
    steer: (input) => {
      const entry = input.entry;
      const ownerThreadId = threadId(entry.threadId);
      const ownerTurnId = turnId(entry.threadId, entry.turnId);
      const reference = steerAttemptReference(entry, input.publicItemId);
      const id = reference
        ? itemId(entry.threadId, entry.turnId, reference)
        : owners.items.itemIdForSource(ownerThreadId, steerSources(entry, ownerTurnId, classify)[0]!);
      return {
        ...input, publicItemId: id,
        entry: {
          ...entry, threadId: ownerThreadId, turnId: ownerTurnId, itemId: id,
          canonicalItemId: entry.canonicalItemId === null ? null : owners.items.itemIdForSource(ownerThreadId, {
            ...wholeItemSource(ownerTurnId, classify({ id: entry.canonicalItemId }), entry.canonicalItemId),
          }),
        },
      };
    },
    browse: (input) => ({
      ...input,
      entry: {
        ...input.entry,
        threadId: threadId(input.entry.threadId), turnId: turnId(input.entry.threadId, input.entry.turnId),
        commandItemId: input.entry.commandItemId === null ? null
          : itemId(input.entry.threadId, input.entry.turnId, input.entry.commandItemId),
      },
    }),
    nativeEvidence: (input) => {
      const owner = input.threadId;
      // Unowned evidence returned before any owner mapping ran.
      if (owner === null) throw new Error("Transcript evidence references require an owning thread.");
      if (input.itemId !== null && input.turnId === null) throw new Error("Transcript item evidence requires an owning turn.");
      return {
        ...input, threadId: threadId(owner),
        turnId: input.turnId === null ? null : turnId(owner, input.turnId),
        itemId: input.itemId === null ? null : itemId(owner, input.turnId!, input.itemId),
      };
    },
    captureGap: (input) => ({
      ...input, threadId: threadId(input.threadId),
      turnIds: input.turnIds.map((id) => turnId(input.threadId, id)),
    }),
    canonicalWindow: (input) => ({
      ...input, threadId: threadId(input.threadId), observations: input.observations.map(mapAtomic),
      materializedTurnIds: input.materializedTurnIds.map((id) => turnId(input.threadId, id)),
    }),
    providerTurnScope: (input) => ({
      ...input, threadId: threadId(input.threadId), observations: input.observations.map(mapAtomic),
      completeTurnIds: input.completeTurnIds.map((id) => turnId(input.threadId, id)),
    }),
    // The reference stays the provider's own id; the repository resolves it within the mapped turn.
    contextCompaction: (input) => ({
      ...input, threadId: threadId(input.threadId), turnId: turnId(input.threadId, input.turnId),
    }),
    turnCatalog: (input) => ({
      ...input, threadId: threadId(input.threadId), catalog: input.catalog.map(mapCatalog),
    }),
    usageWindow: (input) => ({
      ...input, threadId: threadId(input.threadId), catalog: input.catalog.map(mapCatalog),
      observations: input.observations.map((entry) => mappings[entry.kind](entry as never)),
    }),
  };
  return mappings[observation.kind](observation as never);
}
