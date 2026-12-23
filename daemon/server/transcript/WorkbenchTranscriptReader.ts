/*
 * Exports:
 * - WorkbenchTranscriptReaderOptions: canonical storage and metadata ports, without provider access.
 * - threadPayloadStatus: thread payload status derived from a saved Workbench lifecycle.
 * - default WorkbenchTranscriptReader: own canonical pages, item-free provider list rows, latest-turn facts, history projection, undelivered steers, single
 *   stored items and stored recovery facts.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { WorkbenchApprovalOutcomeEntry } from "workbench-shared/workbench/provider/provider-approval";
import type { ThreadItem } from "workbench-shared/workbench/thread/workbench-thread-items";
import type { WorkbenchTranscriptReadRequest, WorkbenchTranscriptSnapshot } from "workbench-shared/workbench/database/transcript/workbench-transcript-contract";
import { projectWorkbenchTranscript, projectWorkbenchTranscriptTurnRow } from "workbench-shared/workbench/transcript/workbench-transcript-projection";
import type { Turn } from "workbench-shared/workbench/thread/workbench-thread-turn";
import { endTurnItem } from "workbench-shared/workbench/thread/thread-turn-settlement";
import { heldSteerEntries, isTranscriptSideEntryItem, projectTranscriptSideEntries } from "workbench-shared/workbench/transcript/transcript-side-entries";
import type { WorkbenchThreadPage, WorkbenchThreadPageResult } from "workbench-shared/workbench/thread/thread-actions";
import { WorkbenchTranscriptRecoveryRequiredError } from "workbench-shared/workbench/thread/thread-actions";
import type { WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import type { ThreadContextUsageSnapshot } from "workbench-shared/workbench/thread/thread-context-usage";
import type { WorkbenchFileChangeItem } from "workbench-shared/workbench/thread/workbench-file-change";
import { readWorkbenchThreadPageNextCursor } from "workbench-shared/workbench/thread/workbench-thread-page";
import { NativeThreadIdSchema, NativeTurnIdSchema, WorkbenchItemIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema } from "workbench-shared/workbench/identity";
import type { WorkbenchTranscriptContextSnapshot, WorkbenchTranscriptObservation } from "../database/transcript/workbench-transcript-types";

export interface WorkbenchTranscriptReaderOptions {
  readProviderCursor?(threadId: string, turnId: string): Promise<string | null | undefined>;
  readSnapshot(request: WorkbenchTranscriptReadRequest): Promise<WorkbenchTranscriptSnapshot | null>;
  readContext(threadId: string): Promise<WorkbenchTranscriptContextSnapshot | null>;
  readHeldSteers(threadId: string): Promise<Parameters<typeof heldSteerEntries>[0] | null>;
  readMaterializedTurns(threadId: string, turnIds: readonly string[]): Promise<string[]>;
  readContextUsage(threadId: string): Promise<ThreadContextUsageSnapshot | null>;
  /** Per-tool-item approval outcomes for the loaded turns; hosts without approvals omit it. */
  readApprovalOutcomes?(threadId: string, turnIds: readonly string[]): Promise<WorkbenchApprovalOutcomeEntry[]>;
  readMetadata(thread: WorkbenchTranscriptSnapshot["thread"], provenance: string | null): Promise<{
    entry: WorkbenchThreadSidebarEntry | null;
    harness: WorkbenchHarness;
  }>;
}

/** A thread payload's status from its saved Workbench lifecycle; providers overlay their own live runtime. */
export function threadPayloadStatus(entry: WorkbenchThreadSidebarEntry | null): WorkbenchThreadPageResult["thread"]["status"] {
  if (!entry || entry.entryKind === "draft") return "notLoaded";
  if (entry.lifecycle.kind === "working") return "active";
  return entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"
    ? "active:waitingOnUserInput" : "idle";
}

export default class WorkbenchTranscriptReader {
  constructor(private readonly options: WorkbenchTranscriptReaderOptions) {}

  catalog(threadId: string) {
    return this.options.readSnapshot({ threadId, turnIds: [], turnLimit: 1 });
  }

  /** The newest turn's facts from the turn catalog alone; its items are never read. */
  async latestTurn(threadId: string): Promise<Turn | null> {
    const turn = (await this.catalog(threadId))?.turns.at(-1);
    return turn ? projectWorkbenchTranscriptTurnRow(turn) : null;
  }

  readSnapshot(request: WorkbenchTranscriptReadRequest) {
    return this.options.readSnapshot(request);
  }

  async readPage(input: WorkbenchThreadPage): Promise<WorkbenchThreadPageResult> {
    const catalog = await this.catalog(input.threadId);
    if (!catalog) throw new WorkbenchTranscriptRecoveryRequiredError("Canonical SQLite transcript requires explicit recovery.");
    const boundary = input.cursor === null ? null : catalog.turns.find(turn => turn.id === input.cursor);
    if (input.cursor !== null && !boundary) throw new Error("The requested page boundary does not belong to this canonical thread.");
    const candidates = boundary ? catalog.turns.filter(turn => turn.turn_index < boundary.turn_index) : catalog.turns;
    const materialized = new Set(await this.options.readMaterializedTurns(catalog.thread.id, candidates.map(turn => turn.id)));
    const selected = boundary ? candidates.at(-1) : candidates.findLast(turn => materialized.has(turn.id));
    const missing = Boolean((selected && !materialized.has(selected.id)) || (!selected && candidates.length));
    const unknownPrevious = input.recoveryAware && boundary?.native_turn_id && !candidates.length
      && this.options.readProviderCursor && await this.options.readProviderCursor(catalog.thread.id, boundary.id) !== null;
    const recovery: WorkbenchThreadPageResult["recovery"] = missing || unknownPrevious
      ? boundary ? { mode: "previous", beforeTurnId: boundary.id } : { mode: "latest" } : null;
    if (missing && !input.recoveryAware) throw new WorkbenchTranscriptRecoveryRequiredError("The requested canonical SQLite turn is not materialised; explicit transcript recovery is required.");
    const snapshot = selected && !missing
      ? await this.readSnapshot({ threadId: catalog.thread.id, turnIds: [selected.id], turnLimit: 1 })
      : catalog;
    if (!snapshot) throw new Error("The requested canonical SQLite turn is not materialised.");
    const { turns, turnHistory, ...entries } = await this.withApprovals(snapshot.thread.id, this.content(snapshot));
    const pageThread = { turns, workbenchTurnHistory: turnHistory };
    let nextCursor = readWorkbenchThreadPageNextCursor(pageThread);
    if (input.recoveryAware && nextCursor === null && selected?.native_turn_id && this.options.readProviderCursor
      && await this.options.readProviderCursor(catalog.thread.id, selected.id) !== null) nextCursor = selected.id;
    let usage: ThreadContextUsageSnapshot | null = null;
    try {
      usage = await this.options.readContextUsage(snapshot.thread.id);
    } catch {
      logProcess({ source: "TRANSCRIPT", subject: "context usage restore", status: "failed", detail: "thread content remains available" });
    }
    return {
      ...entries, nextCursor, ...(input.recoveryAware ? { recovery } : {}),
      thread: await this.thread(catalog, snapshot, {
        turns, turnHistory, nextPageCursor: nextCursor, browseResultEntries: entries.browseResultEntries,
        tokenUsage: usage?.tokenUsage ?? null,
      }),
    };
  }

  /** A provider list row: the thread with its newest catalogued turn, never reading items, approvals or usage. */
  async readListing(threadId: string): Promise<WorkbenchThreadPageResult["thread"]> {
    const catalog = await this.catalog(threadId);
    if (!catalog) throw new WorkbenchTranscriptRecoveryRequiredError("Canonical SQLite transcript requires explicit recovery.");
    const latest = catalog.turns.at(-1);
    return await this.thread(catalog, catalog, {
      turns: latest ? [projectWorkbenchTranscriptTurnRow(latest)] : [],
      turnHistory: [], nextPageCursor: null, browseResultEntries: [], tokenUsage: null,
    });
  }

  private async thread(
    catalog: WorkbenchTranscriptSnapshot,
    snapshot: WorkbenchTranscriptSnapshot,
    content: Pick<WorkbenchThreadPageResult["thread"], "turns" | "turnHistory" | "nextPageCursor" | "browseResultEntries" | "tokenUsage">,
  ): Promise<WorkbenchThreadPageResult["thread"]> {
    const { entry, harness } = await this.options.readMetadata(snapshot.thread, catalog.turns.at(-1)?.harness_id ?? null);
    const saved = entry?.entryKind === "draft" ? null : entry;
    const settings = saved?.profile?.settings;
    return {
      id: WorkbenchThreadIdSchema.parse(snapshot.thread.id), isDraft: false, harness,
      name: saved?.title ?? snapshot.thread.title, preview: "",
      cwd: catalog.turns.at(-1)?.native_location ?? snapshot.thread.project_root,
      createdAt: snapshot.thread.created_at / 1000, updatedAt: snapshot.thread.updated_at / 1000,
      recencyAt: snapshot.thread.activity_at / 1000,
      status: threadPayloadStatus(saved),
      source: saved?.entryKind === "subagent" ? "subAgent" : "unknown",
      agentNickname: saved?.entryKind === "subagent" ? saved.name : null,
      agentRole: null, path: null, model: settings?.model ?? null,
      reasoningEffort: settings?.reasoningEffort ?? null, serviceTier: settings?.serviceTier ?? null,
      agentPath: settings?.agentPath ?? null,
      ...content,
    };
  }

  /**
   * Whole-thread history projects every turn, so callers that know which turns changed pass `turnIds`.
   * `scopedTurnIds` is present only when just those turns were read; a turn that is not materialised falls back to the whole thread.
   */
  async history(threadId: string, turnIds?: readonly string[]): Promise<
    Awaited<ReturnType<WorkbenchTranscriptReader["withApprovals"]>> & { scopedTurnIds?: readonly string[] }
  > {
    if (turnIds?.length) {
      const snapshot = await this.readSnapshot({ threadId, turnIds: [...turnIds], turnLimit: turnIds.length });
      if (snapshot) {
        const content = await this.withApprovals(snapshot.thread.id, this.content(snapshot));
        return { ...content, scopedTurnIds: snapshot.loadedTurnIds };
      }
    }
    const snapshot = await this.options.readContext(threadId);
    if (!snapshot) throw new Error("Canonical SQLite transcript history is unavailable.");
    return await this.withApprovals(threadId, this.content(snapshot));
  }

  /** Undelivered steers (pending, failed, interrupted), as whole-thread `history` lists them, without reading turn items. */
  async heldSteers(threadId: string) {
    const held = await this.options.readHeldSteers(threadId);
    if (!held) throw new Error("Canonical SQLite transcript history is unavailable.");
    return heldSteerEntries(held);
  }

  private async withApprovals<Content extends ReturnType<WorkbenchTranscriptReader["content"]>>(threadId: string, content: Content) {
    const approvalEntries = await this.options.readApprovalOutcomes?.(threadId, content.entryScope.turnIds) ?? [];
    return { ...content, approvalEntries };
  }

  content(snapshot: WorkbenchTranscriptContextSnapshot) {
    const projected = projectWorkbenchTranscript(snapshot);
    if ("issues" in projected) {
      const detail = projected.issues.slice(0, 5).map(issue => `${issue.code} in ${issue.table}`).join(", ");
      throw new Error(`Canonical SQLite transcript projection failed: ${detail.slice(0, 500)}`);
    }
    const { questionnaireEntries, steerEntries } = projectTranscriptSideEntries(snapshot, projected.data.turns,
      turnId => snapshot.contextItemOrder?.find(entry => entry.turnId === turnId)?.itemIds);
    const turns = projected.data.turns.map(turn => ({
      ...turn, items: turn.items.filter(item => !isTranscriptSideEntryItem(item)) as ThreadItem[],
    }));
    return {
      turns, turnHistory: projected.data.turnHistory, questionnaireEntries, steerEntries,
      browseResultEntries: projected.data.browseResultEntries,
      entryScope: { mode: "turns" as const, turnIds: snapshot.loadedTurnIds },
    };
  }

  /** One stored item of one materialised turn, by its id or a source alias; whole-thread `history` omits most items. */
  async readItem(threadId: string, turnId: string, itemId: string): Promise<ThreadItem | null> {
    const catalog = await this.catalog(threadId);
    const turn = catalog?.turns.find(candidate => candidate.id === turnId || candidate.native_turn_id === turnId);
    if (!catalog || !turn) return null;
    const snapshot = await this.readSnapshot({ threadId: catalog.thread.id, turnIds: [turn.id], turnLimit: 1 });
    if (!snapshot) return null;
    const direct = snapshot.rows.threadItems.find(root => root.turn_id === turn.id && root.public_id === itemId);
    const alias = direct ? null : snapshot.rows.itemSourceAliases.find(source => source.turn_id === turn.id
      && source.reference === itemId && source.component_kind === "item" && source.component_index === 0);
    const root = direct ?? snapshot.rows.threadItems.find(root => root.turn_id === turn.id && root.public_id === alias?.item_identity_id);
    if (!root) return null;
    return this.content(snapshot).turns.flatMap(turn => turn.items).find(item => item.id === root.public_id) ?? null;
  }

  async readFileChange(threadId: string, turnId: string, itemId: string): Promise<WorkbenchFileChangeItem | null> {
    const item = await this.readItem(threadId, turnId, itemId);
    return item?.type === "fileChange" ? item : null;
  }

  async storedTurnSettlement(threadId: string, turnReference: string, completedAt: number): Promise<WorkbenchTranscriptObservation[]> {
    const catalog = await this.catalog(threadId);
    const turn = catalog?.turns.find(turn => turn.id === turnReference || turn.native_turn_id === turnReference);
    if (!catalog || !turn || turn.state !== "inProgress" || catalog.turns.at(-1)?.id !== turn.id) return [];
    const snapshot = await this.readSnapshot({ threadId: catalog.thread.id, turnIds: [turn.id], turnLimit: 1 });
    if (!snapshot) throw new Error("Stored recovery turn is not materialised.");
    const current = snapshot.turns.find(candidate => candidate.id === turn.id)!;
    if (current.state !== "inProgress" || snapshot.turns.at(-1)?.id !== current.id) return [];
    const ownerThreadId = WorkbenchThreadIdSchema.parse(snapshot.thread.id);
    const turnId = WorkbenchTurnIdSchema.parse(current.id);
    const endedAt = Math.max(current.started_at ?? 0, Math.round(completedAt * 1000));
    const observations: WorkbenchTranscriptObservation[] = [{
      kind: "turn", threadId: ownerThreadId, turnId,
      nativeTurnId: current.native_turn_id === null ? null : NativeTurnIdSchema.parse(current.native_turn_id),
      nativeThreadId: NativeThreadIdSchema.parse(current.native_thread_id), nativeLocation: current.native_location,
      harnessId: current.harness_id, state: "interrupted", createdAt: current.created_at,
      startedAt: current.started_at, endedAt, durationMs: current.started_at === null ? null : endedAt - current.started_at,
    }];
    for (const item of this.content(snapshot).turns.find(candidate => candidate.id === current.id)?.items ?? []) {
      const ended = endTurnItem(item);
      if (ended === item) continue;
      observations.push({
        kind: "item", threadId: ownerThreadId, turnId, publicItemId: WorkbenchItemIdSchema.parse(item.id),
        item: ended, lifecycle: "completed", observedAt: endedAt,
      });
    }
    return observations;
  }
}
