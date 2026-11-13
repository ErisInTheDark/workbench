/*
 * Exports:
 * - TurnWorkProgress: where one paced recording step stopped.
 * - TURN_WORK_VERSION / TURN_SEGMENTS_VERSION: the current measurement rule, and the oldest whose mode work still holds.
 * - default WorkbenchTurnWorkRepository: record each ended turn's work and edited files per mode once, from its stored
 *   items, so run statistics never recompute timelines.
 */
import type Database from "better-sqlite3";
import { analyseTurnWork } from "../../transcript/turn-work.ts";
import WorkbenchThreadTimelineRepository from "../history/WorkbenchThreadTimelineRepository.ts";

/** Bump when the measurement rule changes: older rows are measured again while their items remain. */
export const TURN_WORK_VERSION = 3;
/**
 * The oldest rule whose user inputs and mode work still hold, so turns whose items expired keep counting; rows older than
 * `TURN_WORK_VERSION` have no edited files.
 */
export const TURN_SEGMENTS_VERSION = 2;

export interface TurnWorkProgress {
  /** Pass back as `after` to continue the walk. */
  cursor: number;
  recorded: number;
  /** No unrecorded turn is left past the cursor. */
  done: boolean;
  /** Storage position of the oldest turn this step passed that is still running; a later walk must start before it. */
  firstLive: number | null;
}

/** A turn its thread has moved past, or settled around, is over whatever its state still says. */
const LIVE = `turn.state IN ('admitted', 'inProgress') AND retention.settled_at IS NULL AND NOT EXISTS (
  SELECT 1 FROM thread_turns later
  WHERE later.thread_id = turn.thread_id AND later.turn_index > turn.turn_index AND later.state <> 'admitted')`;
const UNEXPIRED = "NOT EXISTS (SELECT 1 FROM thread_turn_payload_retention expired WHERE expired.turn_id = turn.id)";

export default class WorkbenchTurnWorkRepository {
  constructor(private readonly database: Database.Database) {}

  /** Records the listed turns whose work is unrecorded or measured by an older rule; returns how many it recorded. */
  record(turnIds: readonly string[], now: number) {
    if (!turnIds.length) return 0;
    const timeline = new WorkbenchThreadTimelineRepository(this.database);
    const writeTurn = this.database.prepare(`
      INSERT INTO thread_turn_work (turn_id, user_inputs, recorded_at, work_version) VALUES (?, ?, ?, ${TURN_WORK_VERSION})
      ON CONFLICT(turn_id) DO UPDATE SET
        user_inputs = excluded.user_inputs, recorded_at = excluded.recorded_at, work_version = excluded.work_version
      WHERE thread_turn_work.work_version < excluded.work_version`);
    const readRoot = this.database.prepare(`
      SELECT thread.project_root FROM thread_turns turn JOIN workbench_threads thread ON thread.id = turn.thread_id WHERE turn.id = ?
    `).pluck();
    const clearSegments = this.database.prepare("DELETE FROM thread_turn_mode_work WHERE turn_id = ?");
    const clearEdits = this.database.prepare("DELETE FROM thread_turn_mode_edits WHERE turn_id = ?");
    const insertSegment = this.database.prepare(
      "INSERT INTO thread_turn_mode_work (turn_id, position, mode, work_ms) VALUES (?, ?, ?, ?)",
    );
    const insertEdit = this.database.prepare("INSERT INTO thread_turn_mode_edits (turn_id, position, path) VALUES (?, ?, ?)");
    return this.database.transaction(() => {
      let recorded = 0;
      for (const turnId of turnIds) {
        const facts = timeline.readTurn(turnId);
        if (!facts) continue;
        const root = readRoot.get(turnId) as string | undefined;
        if (root === undefined) continue;
        const work = analyseTurnWork(facts, root);
        if (!writeTurn.run(turnId, work.userInputs, now).changes) continue;
        clearSegments.run(turnId);
        clearEdits.run(turnId);
        work.segments.forEach((segment, position) => {
          insertSegment.run(turnId, position, segment.mode, segment.workMs);
          for (const path of segment.editedPaths) insertEdit.run(turnId, position, path);
        });
        recorded += 1;
      }
      return recorded;
    })();
  }

  /**
   * Records at most `maxTurns` unrecorded turns past `after`, in storage order. Live turns wait until they end;
   * expired turns have no items left to measure.
   */
  recordPending(after: number, maxTurns: number, now: number): TurnWorkProgress {
    const pending = this.database.prepare(`
      SELECT turn.rowid AS cursor, turn.id
      FROM thread_turns turn
      LEFT JOIN workbench_thread_retention retention ON retention.thread_id = turn.thread_id
      WHERE turn.rowid > @after AND NOT (${LIVE}) AND ${UNEXPIRED}
        AND NOT EXISTS (SELECT 1 FROM thread_turn_work work WHERE work.turn_id = turn.id AND work.work_version >= ${TURN_WORK_VERSION})
      ORDER BY turn.rowid LIMIT @maxTurns
    `).all({ after, maxTurns }) as Array<{ cursor: number; id: string }>;
    const done = pending.length < maxTurns;
    const cursor = pending.at(-1)?.cursor ?? after;
    const firstLive = this.database.prepare(`
      SELECT MIN(turn.rowid) FROM thread_turns turn
      LEFT JOIN workbench_thread_retention retention ON retention.thread_id = turn.thread_id
      WHERE turn.rowid > @after AND (@until IS NULL OR turn.rowid <= @until) AND ${LIVE} AND ${UNEXPIRED}
    `).pluck().get({ after, until: done ? null : cursor }) as number | null;
    return { cursor, recorded: this.record(pending.map(({ id }) => id), now), done, firstLive };
  }
}
