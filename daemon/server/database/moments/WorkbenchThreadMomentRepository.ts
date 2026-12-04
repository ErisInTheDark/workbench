/*
 * Exports:
 * - ThreadMomentItemProjector: reads stored items of one thread as projected transcript items.
 * - ThreadMomentChanges: moments one write added or replaced, and the ids it removed.
 * - default WorkbenchThreadMomentRepository: record a thread's moments from its stored items, turn endings and stops, read them
 *   in transcript order, and backfill history from before moments existed one bounded step at a time.
 */
import type Database from "better-sqlite3";

import type { WorkbenchProjectedTranscriptItem } from "workbench-shared/workbench/database/transcript/workbench-transcript-item-projection";
import { isWorkbenchCompactionContinueInput, isWorkbenchCompactionRequestInput } from "workbench-shared/workbench/thread/thread-compaction-handoff";
import { isThreadItemVisible } from "workbench-shared/workbench/thread/thread-item-visibility";
import {
  compareThreadMoments, summarizeThreadMoment, type ThreadMoment, type ThreadMomentKind,
} from "workbench-shared/workbench/thread/thread-moments";
import { isNarrativeUserMessage, narrativeRecords } from "../history/history-narrative.ts";
import type { HistoryNarrativeKind } from "../history/history-query-contract.ts";

export type ThreadMomentItemProjector = (threadId: string, itemIds: number[]) => Array<{
  root: { id: number; public_id: string };
  item: WorkbenchProjectedTranscriptItem;
}>;

export interface ThreadMomentChanges {
  moments: ThreadMoment[];
  removedIds: number[];
}

interface CandidateRow { id: number; publicId: string; turnId: string; harness: string; inputKind: string | null }
interface StoredRow { id: number; item_id: number; plan_index: number | null; kind: ThreadMomentKind; summary: string }
interface DesiredMoment { itemId: number; turnId: string; kind: ThreadMomentKind; planIndex: number | null; summary: string }
interface TurnEndRow { id: number; kind: ThreadMomentKind; summary: string; turnId: string; turnIndex: number; harness: string }
interface BackfillRow { thread_id: string; after_item_id: number; until_item_id: number; turn_limit: number }

const MOMENT_ITEM_TYPES = "('userMessage', 'assistantMessage', 'questionnaire')";
const NARRATIVE_KINDS: ReadonlySet<HistoryNarrativeKind> = new Set(["user-message", "user-steer", "questionnaire", "plan"]);
const BACKFILL_ITEMS = 100;
/** A turn's ending sits at its last visible item; hidden trailing items are few. */
const TURN_END_ITEMS = 16;
const OPENER_SCAN_ITEMS = 8;
const NO_CHANGES: ThreadMomentChanges = { moments: [], removedIds: [] };

function slot(itemId: number, planIndex: number | null) {
  return `${itemId}:${planIndex ?? ""}`;
}

/** The first thing the user typed into a questionnaire themselves; null when every answer is an offered option. */
function typedAnswer(item: WorkbenchProjectedTranscriptItem) {
  if (item.type !== "questionnaire" || !("request" in item)) return null;
  for (const question of item.request.questions) {
    const labels = new Set(question.options.map(option => option.label));
    const typed = (item.response.answers[question.id]?.answers ?? []).map(answer => answer.trim())
      .find(answer => answer && !labels.has(answer));
    if (typed) return typed;
  }
  return null;
}

export default class WorkbenchThreadMomentRepository {
  readonly #database: Database.Database;
  readonly #project: ThreadMomentItemProjector;

  constructor(database: Database.Database, project: ThreadMomentItemProjector) {
    this.#database = database;
    this.#project = project;
  }

  /** Every moment of the thread, oldest first. */
  read(threadId: string): ThreadMoment[] {
    // A thread shows every turn by the rules of the harness it runs now, so a plan in a message an earlier harness
    // wrote and this one hides is nowhere to jump to.
    const harness = this.#database.prepare("SELECT harness_id FROM thread_turns WHERE thread_id = ? ORDER BY turn_index DESC LIMIT 1")
      .pluck().get(threadId) as string | undefined;
    const items = (this.#database.prepare(`
      SELECT m.id, m.kind, m.summary, i.public_id AS itemId, tr.turn_index AS turnIndex, i.item_position AS itemPosition,
        i.type, a.phase
      FROM thread_moments m JOIN thread_items i ON i.id = m.item_id JOIN thread_turns tr ON tr.id = m.turn_id
      LEFT JOIN thread_item_assistant_messages a ON a.item_id = i.id
      WHERE m.thread_id = ? AND m.item_id IS NOT NULL
    `).all(threadId) as Array<ThreadMoment & { type: string; phase: string | null }>).flatMap(({ type, phase, ...moment }) => (
      !harness || isThreadItemVisible(harness, { type: type === "assistantMessage" ? "agentMessage" : type, phase }) ? [moment] : []
    ));
    const turnEnds = this.#database.prepare(`${this.#turnEnds} WHERE m.thread_id = ? AND m.item_id IS NULL`).all(threadId) as TurnEndRow[];
    return [...items, ...turnEnds.flatMap(row => this.#placeTurnEnd(row))].sort(compareThreadMoments);
  }

  /** Ids of the moments these items hold, read before the items are deleted and take them along. */
  idsOfItems(itemIds: readonly number[]): number[] {
    return this.#database.prepare("SELECT id FROM thread_moments WHERE item_id IN (SELECT value FROM json_each(?))")
      .pluck().all(JSON.stringify(itemIds)) as number[];
  }

  /** Make the moments of these stored items match what the items now show. */
  recordItems(threadId: string, itemIds: readonly number[]): ThreadMomentChanges {
    if (!itemIds.length) return NO_CHANGES;
    const ids = JSON.stringify(itemIds);
    const candidates = this.#database.prepare(`
      SELECT i.id, i.public_id AS publicId, i.turn_id AS turnId, tr.harness_id AS harness, u.input_kind AS inputKind
      FROM thread_items i
      JOIN thread_turns tr ON tr.id = i.turn_id
      LEFT JOIN thread_item_user_messages u ON u.item_id = i.id
      WHERE i.thread_id = ? AND i.id IN (SELECT value FROM json_each(?)) AND i.type IN ${MOMENT_ITEM_TYPES}
    `).all(threadId, ids) as CandidateRow[];
    const projected = new Map(this.#project(threadId, candidates.map(({ id }) => id)).map(({ root, item }) => [root.id, item]));
    const openers = new Map<string, string | null>();
    const desired = new Map<string, DesiredMoment>();
    for (const row of candidates) {
      const item = projected.get(row.id);
      if (!item) continue;
      if (item.type === "userMessage") {
        if (isWorkbenchCompactionRequestInput(item.content) || isWorkbenchCompactionContinueInput(item.content)) continue;
        if (!openers.has(row.turnId)) openers.set(row.turnId, this.#turnOpener(threadId, row.turnId));
      }
      const answer = typedAnswer(item);
      for (const record of narrativeRecords({
        harness: row.harness, hiddenChecklists: [], inputKind: row.inputKind, item, opensTurn: openers.get(row.turnId) === row.publicId,
        publicId: row.publicId, threadId, turnId: row.turnId,
      }, NARRATIVE_KINDS)) {
        const planIndex = record.kind === "plan" ? Number(record.ref.slice(record.ref.lastIndexOf(":plan") + 5)) : null;
        const kind: ThreadMomentKind | null = record.kind === "user-message" ? "userMessage"
          : record.kind === "user-steer" ? "userSteer"
            : record.kind === "plan" ? "plan"
              : record.kind === "questionnaire" && answer !== null ? "questionnaireAnswer" : null;
        if (!kind) continue;
        desired.set(slot(row.id, planIndex), {
          itemId: row.id, turnId: row.turnId, kind, planIndex,
          summary: summarizeThreadMoment(kind === "questionnaireAnswer" ? answer! : record.text),
        });
      }
    }
    const stored = this.#database.prepare(`
      SELECT id, item_id, plan_index, kind, summary FROM thread_moments WHERE item_id IN (SELECT value FROM json_each(?))
    `).all(ids) as StoredRow[];
    const storedBySlot = new Map(stored.map(row => [slot(row.item_id, row.plan_index), row]));
    const removedIds = stored.filter(row => !desired.has(slot(row.item_id, row.plan_index))).map(({ id }) => id);
    if (removedIds.length) {
      this.#database.prepare("DELETE FROM thread_moments WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(removedIds));
    }
    const changedIds: number[] = [];
    for (const [key, moment] of desired) {
      const existing = storedBySlot.get(key);
      if (existing?.kind === moment.kind && existing.summary === moment.summary) continue;
      if (existing) {
        this.#database.prepare("UPDATE thread_moments SET kind = ?, summary = ? WHERE id = ?").run(moment.kind, moment.summary, existing.id);
        changedIds.push(existing.id);
      } else {
        changedIds.push(Number(this.#database.prepare(`
          INSERT INTO thread_moments (thread_id, turn_id, kind, item_id, plan_index, summary) VALUES (?, ?, ?, ?, ?, ?)
        `).run(threadId, moment.turnId, moment.kind, moment.itemId, moment.planIndex, moment.summary).lastInsertRowid));
      }
    }
    const moments = changedIds.length ? this.#database.prepare(
      `${this.#itemMoments} WHERE m.id IN (SELECT value FROM json_each(?))`,
    ).all(JSON.stringify(changedIds)) as ThreadMoment[] : [];
    return { moments, removedIds };
  }

  /**
   * A turn that just ended is a moment when it ended completed while its thread was marked completed, when it was
   * interrupted for a thread its user stopped, or when it failed. Steers, compactions and process ends interrupt turns
   * without stopping the thread, and are no moment.
   */
  recordTurnEnd(threadId: string, turnId: string, state: "completed" | "interrupted" | "failed"): ThreadMomentChanges {
    const lifecycle = this.#database.prepare(`
      SELECT lifecycle_kind AS kind, agent_status AS agentStatus, turn_id AS turnId FROM workbench_thread_lifecycle WHERE thread_id = ?
    `).get(threadId) as { kind: string; agentStatus: string | null; turnId: string | null } | undefined;
    const kind: ThreadMomentKind | null = state === "failed" ? "stopped"
      : state === "interrupted" ? lifecycle?.kind === "stopped" ? "stopped" : null
        : lifecycle?.agentStatus === "completed" && (lifecycle.kind === "working" || lifecycle.kind === "completed")
          && (lifecycle.turnId === null || lifecycle.turnId === turnId) ? "completed" : null;
    return kind ? this.#writeTurnEnd(threadId, turnId, kind) : NO_CHANGES;
  }

  /**
   * The thread was stopped while this turn ran. Stopping interrupts the turn before the thread is marked stopped, so a
   * turn that already settled interrupted takes its ending here; one still running takes it when it settles.
   */
  recordStop(threadId: string, turnId: string): ThreadMomentChanges {
    const state = this.#database.prepare("SELECT state FROM thread_turns WHERE id = ? AND thread_id = ?").pluck().get(turnId, threadId);
    return state === "interrupted" ? this.#writeTurnEnd(threadId, turnId, "stopped") : NO_CHANGES;
  }

  #writeTurnEnd(threadId: string, turnId: string, kind: ThreadMomentKind): ThreadMomentChanges {
    // Only a stored turn of this thread takes the moment; an ending named before its turn row exists records nothing.
    this.#database.prepare(`
      INSERT INTO thread_moments (thread_id, turn_id, kind, summary)
      SELECT thread_id, id, ?, '' FROM thread_turns WHERE id = ? AND thread_id = ?
      ON CONFLICT (turn_id) WHERE item_id IS NULL DO UPDATE SET kind = excluded.kind
    `).run(kind, turnId, threadId);
    const rows = this.#database.prepare(`${this.#turnEnds} WHERE m.turn_id = ? AND m.item_id IS NULL`).all(turnId) as TurnEndRow[];
    return { moments: rows.flatMap(row => this.#placeTurnEnd(row)), removedIds: [] };
  }

  /**
   * One bounded step through history that predates moments: a batch of one thread's items, or, once those are read,
   * its old turn endings from turn state. `preferred` threads go first. Null when nothing is left.
   */
  backfillStep(preferred: readonly string[] = []): { threadId: string; changes: ThreadMomentChanges } | null {
    const pending = (this.#database.prepare(`
      SELECT * FROM thread_moment_backfills WHERE thread_id IN (SELECT value FROM json_each(?)) LIMIT 1
    `).get(JSON.stringify(preferred)) ?? this.#database.prepare(`
      SELECT backfill.* FROM thread_moment_backfills backfill
      JOIN workbench_threads thread ON thread.id = backfill.thread_id ORDER BY thread.activity_at DESC LIMIT 1
    `).get()) as BackfillRow | undefined;
    if (!pending) return null;
    const threadId = pending.thread_id;
    return this.#database.transaction(() => {
      const itemIds = this.#database.prepare(`
        SELECT id FROM thread_items WHERE thread_id = ? AND id > ? AND id <= ? AND type IN ${MOMENT_ITEM_TYPES} ORDER BY id LIMIT ?
      `).pluck().all(threadId, pending.after_item_id, pending.until_item_id, BACKFILL_ITEMS) as number[];
      if (itemIds.length) {
        this.#database.prepare("UPDATE thread_moment_backfills SET after_item_id = ? WHERE thread_id = ?").run(itemIds.at(-1), threadId);
        return { threadId, changes: this.recordItems(threadId, itemIds) };
      }
      // No lifecycle history exists for old turns. Nearly every old interruption sits beside a compaction, which moves
      // a thread to a fresh session; only the others can have been a stop.
      this.#database.prepare(`
        INSERT OR IGNORE INTO thread_moments (thread_id, turn_id, kind, summary)
        SELECT turn.thread_id, turn.id, CASE turn.state WHEN 'completed' THEN 'completed' ELSE 'stopped' END, ''
        FROM thread_turns turn
        WHERE turn.thread_id = @threadId AND turn.turn_index < @turnLimit AND (
          turn.state IN ('completed', 'failed')
          OR (turn.state = 'interrupted' AND NOT EXISTS (
            SELECT 1 FROM thread_turns beside JOIN thread_items compaction ON compaction.turn_id = beside.id
            WHERE beside.thread_id = turn.thread_id AND beside.turn_index IN (turn.turn_index, turn.turn_index + 1)
              AND compaction.type = 'contextCompaction'
          ))
        )
      `).run({ threadId, turnLimit: pending.turn_limit });
      this.#database.prepare("DELETE FROM thread_moment_backfills WHERE thread_id = ?").run(threadId);
      const turnEnds = this.#database.prepare(`${this.#turnEnds} WHERE m.thread_id = ? AND m.item_id IS NULL`).all(threadId) as TurnEndRow[];
      return { threadId, changes: { moments: turnEnds.flatMap(row => this.#placeTurnEnd(row)), removedIds: [] } };
    })();
  }

  readonly #itemMoments = `
    SELECT m.id, m.kind, m.summary, i.public_id AS itemId, tr.turn_index AS turnIndex, i.item_position AS itemPosition
    FROM thread_moments m JOIN thread_items i ON i.id = m.item_id JOIN thread_turns tr ON tr.id = m.turn_id`;

  readonly #turnEnds = `
    SELECT m.id, m.kind, m.summary, m.turn_id AS turnId, tr.turn_index AS turnIndex, tr.harness_id AS harness
    FROM thread_moments m JOIN thread_turns tr ON tr.id = m.turn_id`;

  /** The public id of the turn's first user-visible user message, which opens it; later ones are steers. */
  #turnOpener(threadId: string, turnId: string) {
    const ids = this.#database.prepare("SELECT id FROM thread_items WHERE turn_id = ? AND type = 'userMessage' ORDER BY item_position, id")
      .pluck().all(turnId) as number[];
    // The opener is nearly always the turn's first message, so a turn of hundreds is never projected whole to find it.
    for (let from = 0; from < ids.length; from += OPENER_SCAN_ITEMS) {
      const opener = this.#project(threadId, ids.slice(from, from + OPENER_SCAN_ITEMS)).find(({ item }) => isNarrativeUserMessage(item));
      if (opener) return opener.root.public_id;
    }
    return null;
  }

  /** A turn's ending at the last item of the turn its harness shows; none while the turn holds no such item. */
  #placeTurnEnd(row: TurnEndRow): ThreadMoment[] {
    const last = (this.#database.prepare(`
      SELECT i.public_id AS itemId, i.item_position AS itemPosition, i.type, a.phase
      FROM thread_items i LEFT JOIN thread_item_assistant_messages a ON a.item_id = i.id
      WHERE i.turn_id = ? ORDER BY i.item_position DESC LIMIT ?
    `).all(row.turnId, TURN_END_ITEMS) as Array<{ itemId: string; itemPosition: number; type: string; phase: string | null }>)
      .find(item => isThreadItemVisible(row.harness, { type: item.type === "assistantMessage" ? "agentMessage" : item.type, phase: item.phase }));
    return last ? [{
      id: row.id, kind: row.kind, summary: row.summary, itemId: last.itemId, turnIndex: row.turnIndex, itemPosition: last.itemPosition,
    }] : [];
  }
}
