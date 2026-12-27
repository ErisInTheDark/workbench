/*
 * Exports:
 * - ThreadTranscriptProjectionSelection: selected window and locally owned input presentation.
 * - ThreadTranscriptProjectionState: SQLite source presentation lifecycle.
 * - default ThreadTranscriptProjectionController: own incremental publication, provider-aware visibility, transient/local presentation, failures, subscriptions, history demand (older, or at a place), the thread's moment list and deferred body reads.
 */
import type { ThreadPayload } from "workbench-shared/types";
import type WorkbenchTranscriptClient from "../database/transcript/WorkbenchTranscriptClient";
import type {
  WorkbenchTranscriptSnapshot,
} from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type { WorkspaceTranscriptDemandTarget } from "workbench-shared/workbench/workspace/workspace-commands";
import { isThreadItemVisible } from "workbench-shared/workbench/thread/thread-item-visibility";
import { applyThreadMomentsUpdate, type ThreadMoment } from "workbench-shared/workbench/thread/thread-moments";
import { getWorkbenchTurnAdmission, type WorkbenchAdmissionTurn } from "workbench-shared/workbench/thread/thread-admission";
import { createUndeliveredSteerItems } from "workbench-shared/workbench/thread/thread-steer-history";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import { upsertWorkbenchThreadItemTimelineEntry } from "workbench-shared/workbench/thread/thread-item-timeline";
import { planCanonicalTranscriptDisplay } from "workbench-shared/workbench/transcript/thread-transcript-display-planner";
import {
  projectWorkbenchTranscript,
  type WorkbenchProjectedTranscriptItem,
  type WorkbenchTranscriptProjection,
} from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import {
  applyTranscriptLayoutPatch, applyTranscriptStructure, createTranscriptLayout, readTranscriptText, writeTranscriptText,
  type TranscriptLayout, type TranscriptStreamUpdate, type TranscriptTextUpdate, type TranscriptToolPatchUpdate,
} from "workbench-shared/workbench/transcript/thread-transcript-stream";
import { isUndeliveredInitialOptimisticInputItem } from "../thread/thread-optimistic-items";

/** The only thread facts the projection reads: identity plus locally projected turns and their timing. */
export type ThreadTranscriptLocalThread = Pick<ThreadPayload, "id" | "harness" | "turns" | "turnHistory">;

export interface ThreadTranscriptProjectionSelection {
  thread: ThreadTranscriptLocalThread;
  /** Latest-window size when the thread names no durable turns; raising it loads older turns. */
  turnLimit?: number;
}

export type ThreadTranscriptProjectionState =
  | { status: "idle" }
  | { status: "unavailable"; threadId: string }
  | { status: "loading"; threadId: string; projection: WorkbenchTranscriptProjection | null }
  | { status: "ready"; threadId: string; projection: WorkbenchTranscriptProjection }
  | { status: "absent"; threadId: string }
  | { status: "failed"; threadId: string; message: string; projection: WorkbenchTranscriptProjection | null };

function isLocallyProjectedTurn(turn: Pick<WorkbenchAdmissionTurn, "id" | "workbenchAdmission">) {
  const admission = getWorkbenchTurnAdmission(turn);
  return admission === "connecting" || admission === "providerPending";
}

function durableTurnIds(
  turns: readonly Pick<WorkbenchAdmissionTurn, "id" | "workbenchAdmission">[] | null | undefined,
) {
  return (turns ?? [])
    .filter((turn) => !isLocallyProjectedTurn(turn))
    .map(({ id }) => id);
}

function sameDurableTurnIds(
  left: readonly Pick<WorkbenchAdmissionTurn, "id" | "workbenchAdmission">[] | null | undefined,
  right: readonly Pick<WorkbenchAdmissionTurn, "id" | "workbenchAdmission">[] | null | undefined,
) {
  const leftIds = durableTurnIds(left);
  const rightIds = durableTurnIds(right);
  return leftIds.length === rightIds.length
    && leftIds.every((turnId, index) => turnId === rightIds[index]);
}

function liveItemTimelines(thread: ThreadTranscriptLocalThread | null | undefined) {
  return (thread?.turnHistory ?? []).map(entry => ({
    itemTimeline: entry.itemTimeline ?? [],
    turnId: entry.turnId,
  }));
}

function overlayLiveItemTimelines(
  projection: WorkbenchTranscriptProjection,
  thread: ThreadTranscriptLocalThread,
) {
  const liveByTurnId = new Map(thread.turnHistory.map(entry => [entry.turnId, entry.itemTimeline ?? []]));
  let changed = false;
  const turns = projection.turns.map(turn => {
    const admittedItemIds = new Set(turn.items.map(item => item.id));
    let itemTimeline = turn.itemTimeline;
    for (const entry of liveByTurnId.get(turn.id) ?? []) {
      if (!admittedItemIds.has(entry.itemId) && !entry.aliases?.some(alias => admittedItemIds.has(alias))) continue;
      itemTimeline = upsertWorkbenchThreadItemTimelineEntry(itemTimeline, entry);
    }
    if (areDeeplyEqual(itemTimeline, turn.itemTimeline)) return turn;
    changed = true;
    return { ...turn, itemTimeline };
  });
  if (!changed) return projection;
  const timelineByTurnId = new Map(turns.map(turn => [turn.id, turn.itemTimeline]));
  return {
    ...projection,
    turns,
    turnHistory: projection.turnHistory.map(entry => {
      const itemTimeline = timelineByTurnId.get(entry.turnId);
      return itemTimeline && !areDeeplyEqual(itemTimeline, entry.itemTimeline)
        ? { ...entry, itemTimeline }
        : entry;
    }),
  };
}

type ProjectedTurn = WorkbenchTranscriptProjection["turns"][number];
type ProjectedSegment = WorkbenchTranscriptProjection["display"]["segments"][number];
/** Provider-visible copies keyed by their immutable source turn or segment. */
const visibleTurns = new WeakMap<ProjectedTurn, ProjectedTurn>();
const visibleSegments = new WeakMap<ProjectedSegment, ProjectedSegment>();

function localInitials(thread: ThreadTranscriptLocalThread | undefined) {
  return (thread?.turns ?? []).flatMap(turn => {
    const items = turn.items.filter(item => item.type === "userMessage" && isUndeliveredInitialOptimisticInputItem(item));
    if (!items.length) return [];
    const ids = new Set(items.map(item => item.id));
    return [{
      turnId: turn.id, items,
      timeline: thread?.turnHistory.find(entry => entry.turnId === turn.id)?.itemTimeline?.filter(entry => ids.has(entry.itemId)) ?? [],
    }];
  });
}

interface ThreadTranscriptProjectionControllerOptions {
  available?: boolean;
  onError?: (error: Error) => void;
  /** The shown thread's whole moment list, oldest first, on every change; empty until its subscription delivers one. */
  onMoments?: (moments: readonly ThreadMoment[]) => void;
  onStateChange?: (state: ThreadTranscriptProjectionState) => void;
  onText?: (update: TranscriptTextUpdate, canonicalText: string) => void;
  initialItemCredit?: number;
  transcripts: Pick<WorkbenchTranscriptClient, "subscribe" | "unsubscribe">
    & Partial<Pick<WorkbenchTranscriptClient, "demand" | "bodies">>;
  turnLimit: number;
}

export default class ThreadTranscriptProjectionController {
  readonly #subscriptionPrefix = `thread-transcript-projection:${crypto.randomUUID()}`;
  readonly #onError: NonNullable<ThreadTranscriptProjectionControllerOptions["onError"]>;
  readonly #onMoments: NonNullable<ThreadTranscriptProjectionControllerOptions["onMoments"]>;
  readonly #onStateChange: NonNullable<ThreadTranscriptProjectionControllerOptions["onStateChange"]>;
  readonly #onText: NonNullable<ThreadTranscriptProjectionControllerOptions["onText"]>;
  readonly #transcripts: ThreadTranscriptProjectionControllerOptions["transcripts"];
  readonly #initialItemCredit: number | null;
  readonly #turnLimit: number;
  #activeSubscriptionId: string | null = null;
  #available: boolean;
  #disposed = false;
  #generation = 0;
  #hasBeenAvailable = false;
  #lifecycle = Promise.resolve();
  #projection: { value: WorkbenchTranscriptProjection | null; generation: number } | null = null;
  #selection: ThreadTranscriptProjectionSelection | null = null;
  #streamLayout: TranscriptLayout | null = null;
  #failureMessage: string | null = null;
  #streamItems = new Map<string, { turnId: string; item: WorkbenchProjectedTranscriptItem }>();
  #patchPreview: { turnId: string; item: Extract<WorkbenchProjectedTranscriptItem, { type: "fileChange" }> } | null = null;
  readonly #toolPatches = new Map<string, TranscriptToolPatchUpdate>();
  #incremental = false;
  #localInitials: ReturnType<typeof localInitials> = [];
  #pendingHistoryDemand: Promise<readonly string[] | null> | null = null;
  #moments: readonly ThreadMoment[] = [];

  constructor({
    available = false,
    onError = (error) => console.error("Workbench transcript projection failed.", error),
    onMoments = () => undefined,
    onStateChange = () => undefined,
    onText = () => undefined,
    transcripts,
    turnLimit,
    initialItemCredit,
  }: ThreadTranscriptProjectionControllerOptions) {
    this.#onError = onError;
    this.#onMoments = onMoments;
    this.#onStateChange = onStateChange;
    this.#onText = onText;
    this.#available = available;
    this.#transcripts = transcripts;
    this.#turnLimit = turnLimit;
    this.#initialItemCredit = initialItemCredit ?? null;
  }

  dispose() {
    if (this.#disposed) return this.#lifecycle;
    this.#disposed = true;
    this.#selection = null;
    this.#localInitials = [];
    this.#projection = null;
    this.#pendingHistoryDemand = null;
    this.#streamItems.clear();
    this.#patchPreview = null;
    this.#toolPatches.clear();
    this.#streamLayout = null;
    this.#onStateChange({ status: "idle" });
    this.#generation += 1;
    this.#lifecycle = this.#lifecycle.then(async () => {
      const subscriptionId = this.#activeSubscriptionId;
      this.#activeSubscriptionId = null;
      if (subscriptionId && this.#available) await this.#transcripts.unsubscribe({ subscriptionId });
    }).catch((error: unknown) => {
      if (this.#available) this.#onError(new Error("Unable to release the SQLite transcript subscription.", { cause: error }));
    });
    return this.#lifecycle;
  }

  loadOlder(itemCredit: number) {
    if (!this.#activeSubscriptionId || !this.#transcripts.demand || this.#pendingHistoryDemand) return Promise.resolve(null);
    const subscriptionId = this.#activeSubscriptionId;
    const pending = this.#transcripts.demand({
      itemCredit,
      subscriptionId,
    }).then(loadedTurnIds => this.#activeSubscriptionId === subscriptionId
      ? loadedTurnIds
      : null).finally(() => {
      if (this.#pendingHistoryDemand === pending) this.#pendingHistoryDemand = null;
    });
    this.#pendingHistoryDemand = pending;
    return pending;
  }

  /**
   * Load history at a place inside one gap, or around one item, resolving once the read answered. An item target
   * answers with the item that draws at its place: itself, or the nearest shown one when the thread's harness hides it;
   * null when it was not delivered. Places are independent, so these never wait on, or stand in for, a demand for older
   * history.
   */
  async loadAt(target: WorkspaceTranscriptDemandTarget) {
    const subscriptionId = this.#activeSubscriptionId;
    if (!subscriptionId || !this.#transcripts.demand) return null;
    if ("itemId" in target && this.#streamItems.has(target.itemId)) return this.#drawnItemAt(target.itemId);
    await this.#transcripts.demand({ itemCredit: 1, subscriptionId, target });
    return "itemId" in target && this.#activeSubscriptionId === subscriptionId ? this.#drawnItemAt(target.itemId) : null;
  }

  #drawnItemAt(itemId: string) {
    const ordered = this.#projection?.value?.display.orderedItems ?? [];
    const from = ordered.findIndex(entry => entry.itemId === itemId);
    if (from < 0) return null;
    const hides = this.#selection?.thread.harness === "claude";
    const drawn = (entry: typeof ordered[number]) => !hides || isThreadItemVisible("claude", entry.payload);
    return (ordered.slice(from).find(drawn) ?? ordered.slice(0, from).findLast(drawn))?.itemId ?? null;
  }

  /** Complete rows for deferred tool bodies the current subscription delivered. */
  readBodies(itemIds: string[]) {
    const subscriptionId = this.#activeSubscriptionId;
    if (!subscriptionId || !this.#transcripts.bodies) return Promise.reject(new Error("The transcript is not connected."));
    return this.#transcripts.bodies({ itemIds, subscriptionId });
  }

  setAvailable(available: boolean) {
    if (this.#disposed || this.#available === available) return;
    this.#available = available;
    if (available) this.#hasBeenAvailable = true;
    this.#streamItems.clear();
    this.#patchPreview = null;
    this.#toolPatches.clear();
    this.#streamLayout = null;
    this.#incremental = false;
    if (!available) {
      this.#generation += 1;
      this.#activeSubscriptionId = null;
      this.#pendingHistoryDemand = null;
      if (!this.#publishProjection("loading")) this.#publishUnavailableOrIdle();
      return;
    }
    if (!this.#publishProjection("loading")) this.#publishLoadingOrIdle();
    this.#replaceSubscription();
  }

  select(
    selection: ThreadTranscriptProjectionSelection | null,
    { publishState = true }: { publishState?: boolean } = {},
  ) {
    if (this.#disposed) return;
    const nextLocalInitials = selection ? localInitials(selection.thread) : [];
    const previousThreadId = this.#selection?.thread.id ?? null;
    const nextThreadId = selection?.thread.id ?? null;
    const previousIds = durableTurnIds(this.#selection?.thread.turns);
    const nextIds = durableTurnIds(selection?.thread.turns);
    const appendedOnly = nextIds.length >= previousIds.length && previousIds.every((id, index) => nextIds[index] === id);
    const loadedTurnsChanged = (!sameDurableTurnIds(this.#selection?.thread.turns, selection?.thread.turns)
      && !(this.#incremental && appendedOnly)) || this.#selection?.turnLimit !== selection?.turnLimit;
    const localPendingChanged = !areDeeplyEqual(
      this.#selection?.thread.turns.filter(isLocallyProjectedTurn) ?? [],
      selection?.thread.turns.filter(isLocallyProjectedTurn) ?? [],
    );
    const initialsChanged = !areDeeplyEqual(this.#localInitials, nextLocalInitials);
    const itemTimelinesChanged = !areDeeplyEqual(
      liveItemTimelines(this.#selection?.thread),
      liveItemTimelines(selection?.thread),
    );
    this.#selection = selection;
    this.#localInitials = nextLocalInitials;
    if (previousThreadId !== nextThreadId) {
      this.#setMoments([]);
      this.#projection = null;
      this.#pendingHistoryDemand = null;
      this.#streamItems.clear();
      this.#patchPreview = null;
      this.#toolPatches.clear();
      this.#streamLayout = null;
      if (!selection) {
        this.#onStateChange({ status: "idle" });
        this.#replaceSubscription();
        return;
      }
      if (!this.#available) {
        this.#generation += 1;
        this.#activeSubscriptionId = null;
        this.#publishDisconnectedOrLoading();
        return;
      }
      this.#publishLoadingOrIdle();
      this.#replaceSubscription();
      return;
    }
    if (loadedTurnsChanged) {
      if (!this.#available) {
        this.#generation += 1;
        this.#activeSubscriptionId = null;
        this.#publishDisconnectedOrLoading();
        return;
      }
      if (!this.#publishProjection("loading")) this.#publishLoadingOrIdle();
      this.#replaceSubscription();
      return;
    }
    if (publishState && (!this.#incremental || localPendingChanged || initialsChanged || itemTimelinesChanged)) {
      this.#publishProjection();
    }
  }

  #reconcileCurrentProjection() {
    if (!this.#selection || !this.#projection?.value) return null;
    let projection = overlayLiveItemTimelines(this.#projection.value, this.#selection.thread);
    if (this.#toolPatches.size) {
      const overlay = (item: WorkbenchProjectedTranscriptItem): WorkbenchProjectedTranscriptItem => {
        const preview = this.#toolPatches.get(item.id);
        return item.type === "dynamicToolCall" && item.status === "inProgress" && preview
          ? { ...item, patchPreview: preview.files } : item;
      };
      projection = {
        ...projection,
        turns: projection.turns.map(turn => ({ ...turn, items: turn.items.map(overlay) })),
        display: {
          ...projection.display,
          orderedItems: projection.display.orderedItems.map(entry => ({ ...entry, payload: overlay(entry.payload) })),
          segments: projection.display.segments.map(segment => ({ ...segment, items: segment.items.map(overlay) })),
        },
      };
    }
    const canonicalItems = projection.turns.flatMap(turn => turn.items);
    const canonicalIds = new Set(canonicalItems.map(item => item.id));
    const previews = this.#patchPreview ? [this.#patchPreview] : [];
    const canonicalClients = new Set(canonicalItems.flatMap(item => item.type === "userMessage" && item.clientId ? [item.clientId] : []));
    const initials = this.#localInitials.map(entry => ({
      ...entry,
      items: entry.items.filter(item => !canonicalIds.has(item.id) && !(
        item.type === "userMessage" && item.clientId && canonicalClients.has(item.clientId)
      )),
    })).filter(entry => entry.items.length > 0);
    // Held steers live beside the transcript until delivered; they wait at the loaded tail. This view's own pending input
    // already stands for the admission hold of the message it sent.
    const tailTurnId = projection.turns.at(-1)?.id;
    const overlayClients = new Set(this.#selection.thread.turns.filter(isLocallyProjectedTurn).flatMap(turn => turn.items.flatMap(item =>
      item.type === "userMessage" && item.clientId ? [item.clientId] : [])));
    const held = tailTurnId
      ? createUndeliveredSteerItems(canonicalItems as ThreadItem[], projection.steerEntries.filter(entry => entry.threadId === projection.thread.id))
      : { items: [], timeline: [] };
    const heldItems = held.items
      .filter(item => !canonicalIds.has(item.id) && !(item.clientId && (canonicalClients.has(item.clientId) || overlayClients.has(item.clientId))));
    const steers = tailTurnId && heldItems.length ? [{
      turnId: tailTurnId, items: heldItems, timeline: held.timeline.filter(event => heldItems.some(item => item.id === event.itemId)),
    }] : [];
    // Local pre-admission input is not provider transcript truth. Keep it visible until admission.
    const pending = this.#selection.thread.turns.filter(turn =>
      isLocallyProjectedTurn(turn) && !projection.turns.some(existing => existing.id === turn.id));
    if (!pending.length && !initials.length && !steers.length && !previews.length) return projection;
    const pendingTurns = pending.map((turn, index) => ({
      ...turn, turnIndex: Math.max(-1, ...projection.turns.map(existing => existing.turnIndex)) + index + 1,
      itemTimeline: this.#selection!.thread.turnHistory.find(entry => entry.turnId === turn.id)?.itemTimeline ?? [],
    }));
    const turns = [...projection.turns, ...pendingTurns];
    for (const entry of initials) {
      const index = turns.findIndex(turn => turn.id === entry.turnId);
      if (index >= 0) {
        const turn = turns[index];
        const items = entry.items.filter(item => !turn.items.some(existing => existing.id === item.id));
        turns[index] = {
          ...turn, items: [...items, ...turn.items],
          itemTimeline: [
            ...entry.timeline.filter(event => items.some(item => item.id === event.itemId)),
            ...turn.itemTimeline,
          ],
        };
      } else {
        const source = this.#selection.thread.turns.find(turn => turn.id === entry.turnId)!;
        turns.push({
          ...source, items: entry.items, itemTimeline: entry.timeline,
          turnIndex: Math.max(-1, ...turns.map(turn => turn.turnIndex)) + 1,
        });
      }
    }
    for (const { turnId, item } of previews) {
      const index = turns.findIndex(turn => turn.id === turnId);
      if (index < 0 || turns[index].status !== "inProgress") continue;
      const turn = turns[index];
      turns[index] = { ...turn, items: [...turn.items, item] };
    }
    for (const entry of steers) {
      const index = turns.findIndex(turn => turn.id === entry.turnId);
      const turn = turns[index];
      const items = entry.items.filter(item => !turn.items.some(existing => existing.id === item.id));
      turns[index] = {
        ...turn, items: [...turn.items, ...items],
        itemTimeline: [...turn.itemTimeline, ...entry.timeline.filter(event => items.some(item => item.id === event.itemId))],
      };
    }
    const virtualHead = initials.flatMap(entry => entry.items.map(payload => ({ turnId: entry.turnId, payload })));
    const virtualTail = [
      ...previews.flatMap(({ turnId, item }) => turns.some(turn => (
        turn.id === turnId && turn.items.some(existing => existing.id === item.id)
      )) ? [{ turnId, payload: item }] : []),
      ...steers.flatMap(entry => entry.items.map(payload => ({ turnId: entry.turnId, payload }))),
    ];
    const histories = turns.map(turn => ({
      completedAt: turn.completedAt, durationMs: turn.durationMs,
      itemCount: turn.items.length, itemIds: turn.items.map(item => item.id),
      itemTimeline: turn.itemTimeline, loadState: "loaded" as const,
      startedAt: turn.startedAt, status: turn.status, turnId: turn.id,
    }));
    const display = planCanonicalTranscriptDisplay({
      items: projection.display.orderedItems,
      turns: turns.map(turn => ({ turnId: turn.id, turnIndex: turn.turnIndex })),
      virtualHead,
      virtualTail,
    });
    // Replanning around local overlays must not hand every untouched history segment a new identity.
    const previous = new Map(projection.display.segments.map(segment => [segment.id, segment]));
    return {
      ...projection,
      turns,
      display: {
        ...display,
        ...(projection.display.gaps ? { gaps: projection.display.gaps } : {}),
        segments: display.segments.map(segment => {
          const prior = previous.get(segment.id);
          return prior && prior.kind === segment.kind && prior.turnId === segment.turnId
            && prior.isFirstForTurn === segment.isFirstForTurn && prior.isLastForTurn === segment.isLastForTurn
            && prior.ownsCanonicalTerminal === segment.ownsCanonicalTerminal
            && prior.items.length === segment.items.length
            && prior.items.every((item, index) => item === segment.items[index])
            ? prior : segment;
        }),
      },
      turnHistory: [
        ...projection.turnHistory.map(entry => histories.find(history => history.turnId === entry.turnId) ?? entry),
        ...histories.filter(history => !projection.turnHistory.some(entry => entry.turnId === history.turnId)),
      ],
    };
  }

  #visibleProjection(projection: WorkbenchTranscriptProjection | null) {
    if (projection && this.#selection?.thread.harness === "claude") {
      // Keep raw baselines for every streamed delta; only published presentation is filtered.
      const visible = (item: WorkbenchProjectedTranscriptItem) => isThreadItemVisible("claude", item);
      // Unchanged turns and segments keep their source identity across publishes, so their filtered copies must too:
      // a fresh copy per publish re-renders every loaded segment on each live delta.
      const turns = projection.turns.map(turn => {
        const cached = visibleTurns.get(turn);
        if (cached) return cached;
        const items = turn.items.filter(visible);
        const ids = new Set(items.map(item => item.id));
        const filtered = { ...turn, items, itemTimeline: turn.itemTimeline.filter(entry => ids.has(entry.itemId)) };
        visibleTurns.set(turn, filtered);
        return filtered;
      });
      const turnsById = new Map(turns.map(turn => [turn.id, turn]));
      // A gap sits before a delivered item; when that one is hidden, the next visible item carries it.
      const ordered = projection.display.orderedItems;
      const gaps = projection.display.gaps?.flatMap(gap => {
        const from = ordered.findIndex(entry => entry.itemId === gap.beforeItemId);
        const next = from < 0 ? undefined : ordered.slice(from).find(entry => visible(entry.payload));
        return next ? [next.itemId === gap.beforeItemId ? gap : { ...gap, beforeItemId: next.itemId }] : [];
      });
      projection = {
        ...projection,
        turns,
        turnHistory: projection.turnHistory.map(entry => {
          const turn = turnsById.get(entry.turnId);
          return turn ? {
            ...entry, itemCount: turn.items.length, itemIds: turn.items.map(item => item.id), itemTimeline: turn.itemTimeline,
          } : entry;
        }),
        display: {
          ...(gaps?.length ? { gaps } : {}),
          orderedItems: ordered.filter(entry => visible(entry.payload)),
          segments: projection.display.segments.map(segment => {
            const cached = visibleSegments.get(segment);
            if (cached) return cached;
            const filtered = { ...segment, items: segment.items.filter(visible) };
            visibleSegments.set(segment, filtered);
            return filtered;
          }),
        },
      };
    }
    return projection;
  }

  /** Swap one item for a replacement on every published path; a subscriber's previous snapshot is never mutated. */
  #replaceItem(generation: number, turnId: string, item: WorkbenchProjectedTranscriptItem) {
    const projection = this.#projection?.value;
    if (!projection) return;
    this.#streamItems.set(item.id, { turnId, item });
    this.#projection = { generation, value: {
      ...projection,
      turns: projection.turns.map(existing => existing.id === turnId
        ? { ...existing, items: existing.items.map(previous => previous.id === item.id ? item : previous) }
        : existing),
      display: {
        ...projection.display,
        orderedItems: projection.display.orderedItems.map(previous => previous.itemId === item.id
          ? { ...previous, payload: item } : previous),
        segments: projection.display.segments.map(segment => segment.items.some(previous => previous.id === item.id)
          ? { ...segment, items: segment.items.map(previous => previous.id === item.id ? item : previous) }
          : segment),
      },
    } };
  }

  #publishProjection(status: "loading" | "ready" = "ready") {
    let projection: WorkbenchTranscriptProjection | null;
    try {
      projection = this.#visibleProjection(this.#reconcileCurrentProjection());
    } catch (error) {
      const threadId = this.#selection?.thread.id;
      if (!threadId) return false;
      const cause = error instanceof Error ? error : new Error(String(error));
      this.#onStateChange({
        message: "Unable to present the SQLite transcript.",
        projection: null,
        status: "failed",
        threadId,
      });
      this.#onError(new Error(`SQLite transcript presentation failed: ${cause.message}`, { cause }));
      return true;
    }
    if (!projection) return false;
    this.#onStateChange(this.#failureMessage
      ? { message: this.#failureMessage, projection, status: "failed", threadId: projection.thread.id }
      : {
        projection,
        status: this.#projection?.generation === this.#generation ? status : "loading",
        threadId: projection.thread.id,
      });
    return true;
  }

  #publishLoadingOrIdle() {
    const threadId = this.#selection?.thread.id;
    if (!threadId) {
      this.#onStateChange({ status: "idle" });
      return;
    }
    this.#onStateChange({ projection: null, status: "loading", threadId });
  }

  #publishUnavailableOrIdle() {
    const threadId = this.#selection?.thread.id;
    this.#onStateChange(threadId
      ? { status: "unavailable", threadId }
      : { status: "idle" });
  }

  #publishDisconnectedOrLoading() {
    if (this.#publishProjection("loading")) return;
    if (this.#hasBeenAvailable) {
      this.#publishUnavailableOrIdle();
      return;
    }
    this.#publishLoadingOrIdle();
  }

  #receiveSnapshot(
    generation: number,
    snapshot: WorkbenchTranscriptSnapshot | null,
  ) {
    if (this.#disposed || !this.#available) return;
    // A superseded window can reveal the same thread while its replacement loads,
    // but cannot erase or overwrite content already accepted by this owner.
    if (generation !== this.#generation && (this.#projection || !snapshot)) return;
    if (snapshot === null) {
      this.#failureMessage = null;
      this.#projection = { value: null, generation };
      this.#streamItems.clear();
      this.#patchPreview = null;
      this.#toolPatches.clear();
      this.#streamLayout = null;
      const threadId = this.#selection?.thread.id;
      this.#onStateChange(threadId
        ? { status: "absent", threadId }
        : { status: "idle" });
      return;
    }
    if (snapshot.thread.id !== this.#selection?.thread.id) return;
    const result = projectWorkbenchTranscript(snapshot);
    if ("issues" in result) {
      if (generation !== this.#generation) return;
      this.#failureMessage = "SQLite transcript data could not be projected.";
      this.#onStateChange({
        message: this.#failureMessage,
        projection: this.#visibleProjection(this.#projection?.value ?? null),
        status: "failed",
        threadId: snapshot.thread.id,
      });
      this.#onError(new Error("SQLite transcript data could not be projected."));
      return;
    }
    this.#failureMessage = null;
    this.#streamItems = new Map(result.data.turns.flatMap(turn =>
      turn.items.map(item => [item.id, { turnId: turn.id, item }] as const)));
    this.#streamLayout = createTranscriptLayout(result.data);
    this.#projection = { value: result.data, generation };
    this.#publishProjection();
  }

  #setMoments(moments: readonly ThreadMoment[]) {
    if (!moments.length && !this.#moments.length) return;
    this.#moments = moments;
    this.#onMoments(moments);
  }

  #receiveStream(generation: number, update: TranscriptStreamUpdate) {
    if (this.#disposed || !this.#available || generation !== this.#generation) return;
    // Moments list the whole thread and stand apart from the loaded window, so a failed window still keeps them current.
    if (update.kind === "moments") {
      if (update.threadId === this.#selection?.thread.id) this.#setMoments(applyThreadMomentsUpdate(this.#moments, update));
      return;
    }
    const baseline = update.kind === "absent" || update.kind === "structure" && update.reset;
    if (this.#failureMessage && !baseline) return;
    if (baseline) this.#failureMessage = null;
    this.#incremental = true;
    if (update.kind === "absent") {
      this.#receiveSnapshot(generation, null);
      return;
    }
    const threadId = update.kind === "structure" ? update.snapshot.thread.id : update.threadId;
    if (threadId !== this.#selection?.thread.id) return;
    if (update.kind === "toolPatch") {
      const canonical = this.#streamItems.get(update.itemId);
      if (!canonical || canonical.turnId !== update.turnId || canonical.item.type !== "dynamicToolCall") return;
      if (!update.files.length || canonical.item.status !== "inProgress"
        || !this.#projection?.value?.turns.some(turn => turn.id === update.turnId && turn.status === "inProgress")) this.#toolPatches.delete(update.itemId);
      else this.#toolPatches.set(update.itemId, update);
      this.#publishProjection();
      return;
    }
    if (update.kind === "patch") {
      if (!update.changes.length) {
        if (this.#patchPreview?.item.id === update.itemId && this.#patchPreview.turnId === update.turnId) {
          this.#patchPreview = null;
          this.#publishProjection();
        }
        return;
      }
      const projection = this.#projection?.value;
      const turn = projection?.turns.find(turn => turn.id === update.turnId);
      const canonical = this.#streamItems.get(update.itemId);
      const entry = canonical ?? (this.#patchPreview?.item.id === update.itemId ? this.#patchPreview : null);
      if (!projection || !turn || (entry && (entry.turnId !== update.turnId || entry.item.type !== "fileChange"))) {
        this.#onError(new Error("SQLite patch update arrived without its turn or with a conflicting item."));
        return;
      }
      if (turn.status !== "inProgress" || (entry?.item.type === "fileChange" && entry.item.status !== "inProgress")) return;
      if (entry?.item.type === "fileChange" && areDeeplyEqual(entry.item.changes, update.changes)) return;
      const item: Extract<WorkbenchProjectedTranscriptItem, { type: "fileChange" }> = {
        ...(entry?.item.type === "fileChange" ? entry.item : { type: "fileChange", id: update.itemId, status: "inProgress" }),
        changes: update.changes,
      };
      this.#patchPreview = canonical ? null : { turnId: update.turnId, item };
      if (canonical) this.#replaceItem(generation, update.turnId, item);
      this.#publishProjection();
      return;
    }
    if (update.kind === "text") {
      const item = this.#streamItems.get(update.itemId)?.item;
      if (!item) {
        this.#failStream(new Error("SQLite text update arrived without its item baseline."), generation);
        return;
      }
      const previous = readTranscriptText(item, update.field, update.index);
      const text = writeTranscriptText(item, update);
      if (!isThreadItemVisible(this.#selection!.thread.harness, item)) return;
      this.#onText(update, text);
      // The first nonempty field creates a rendering leaf: renderers skipped the empty item, so it must arrive as a new
      // item they rebuild for. Subsequent text only updates that leaf.
      if (!previous.trim() && text.trim()) {
        const entry = this.#streamItems.get(update.itemId)!;
        this.#replaceItem(generation, entry.turnId, structuredClone(item));
        this.#publishProjection();
      }
      return;
    }
    try {
      const layout = applyTranscriptLayoutPatch(update.reset ? null : this.#streamLayout, update.layout);
      const projection = applyTranscriptStructure(this.#projection?.value ?? null, update, layout);
      const streamItems = new Map(projection.turns.flatMap(turn => turn.items.map(item => [item.id, { turnId: turn.id, item }] as const)));
      for (const [itemId, preview] of this.#toolPatches) {
        const entry = streamItems.get(itemId);
        if (update.reset || !entry || entry.turnId !== preview.turnId
          || entry.item.type !== "dynamicToolCall" || entry.item.status !== "inProgress"
          || !projection.turns.some(turn => turn.id === preview.turnId && turn.status === "inProgress")) {
          this.#toolPatches.delete(itemId);
        }
      }
      const preview = this.#patchPreview;
      if (preview && (update.reset || streamItems.has(preview.item.id) || update.removedItemIds.includes(preview.item.id)
        || !projection.turns.some(turn => turn.id === preview.turnId && turn.status === "inProgress"))) {
        this.#patchPreview = null;
      }
      this.#streamLayout = layout;
      this.#streamItems = streamItems;
      this.#projection = { value: projection, generation };
      this.#publishProjection();
    } catch (error) {
      this.#failStream(new Error("SQLite structural update could not be applied.", { cause: error }), generation);
    }
  }

  #failStream(error: Error, generation: number) {
    if (this.#failureMessage || this.#disposed || generation !== this.#generation) return;
    this.#reportError(error, generation);
  }

  #reportError(error: unknown, generation = this.#generation) {
    if (this.#disposed || !this.#available) return;
    const cause = error instanceof Error ? error : new Error(String(error));
    const threadId = this.#selection?.thread.id ?? "none";
    const turnIds = this.#selection?.thread.turns.map(({ id }) => id).join(",") || "none";
    if (generation === this.#generation && this.#selection) {
      this.#failureMessage = `Unable to load the SQLite transcript: ${cause.message}`.slice(0, 500);
      this.#onStateChange({
        message: this.#failureMessage,
        projection: this.#visibleProjection(this.#projection?.value ?? null),
        status: "failed",
        threadId: this.#selection.thread.id,
      });
    }
    this.#onError(new Error(
      `Workbench transcript subscription failed. threadId=${threadId} turnIds=${turnIds}: ${cause.message}`,
      { cause },
    ));
  }

  #replaceSubscription() {
    const generation = ++this.#generation;
    this.#failureMessage = null;
    const selection = this.#selection;
    this.#lifecycle = this.#lifecycle
      .then(async () => {
        if (this.#disposed) return;
        if (!this.#available) {
          this.#activeSubscriptionId = null;
          return;
        }
        if (this.#activeSubscriptionId) {
          const activeSubscriptionId = this.#activeSubscriptionId;
          this.#activeSubscriptionId = null;
          await this.#transcripts.unsubscribe({ subscriptionId: activeSubscriptionId });
        }
        if (this.#disposed || !this.#available || generation !== this.#generation || !selection) return;
        const subscriptionId = `${this.#subscriptionPrefix}:${generation}`;
        this.#activeSubscriptionId = subscriptionId;
        // Without durable turn ids the daemon owns the window: the latest `turnLimit` turns.
        const turnIds = durableTurnIds(selection.thread.turns);
        await this.#transcripts.subscribe({
          ...(this.#initialItemCredit === null ? {} : { initialItemCredit: this.#initialItemCredit }),
          toolPatchPreviews: true,
          subscriptionId,
          threadId: selection.thread.id,
          ...(turnIds.length ? { turnIds } : {}),
          turnLimit: selection.turnLimit ?? this.#turnLimit,
        }, snapshot => this.#receiveSnapshot(generation, snapshot),
        update => this.#receiveStream(generation, update),
        error => this.#failStream(error, generation),
        state => {
          if (this.#disposed || generation !== this.#generation || state.phase === "current") return;
          if (state.phase === "failed" || state.phase === "unavailable" || state.failure) {
            this.#failureMessage = state.failure ?? "The transcript source is unavailable.";
            if (!this.#publishProjection()) this.#onStateChange({ status: "failed", threadId: selection.thread.id,
              projection: null, message: this.#failureMessage });
          } else {
            this.#failureMessage = null;
            if (!this.#publishProjection("loading")) this.#onStateChange({
              status: "loading", threadId: selection.thread.id, projection: null,
            });
          }
        });
        if (!this.#disposed && generation !== this.#generation) {
          if (this.#activeSubscriptionId === subscriptionId) this.#activeSubscriptionId = null;
          await this.#transcripts.unsubscribe({ subscriptionId });
        }
      })
      .catch((error) => this.#reportError(error, generation));
  }

}
