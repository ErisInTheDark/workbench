/*
 * Exports:
 * - TurnProfileSnapshot: a frozen selection and whether it was captured or inherited.
 * - default WorkbenchTurnProfileRepository: own applied turn profiles, the latest one a provider applied, and one-time native-history
 *   filling.
 */
import type Database from "better-sqlite3";
import { isDeepStrictEqual } from "node:util";
import type { WorkbenchComposerProfileTargetSelection } from "workbench-shared/types";
import { WorkbenchComposerProfileSelectionSchema } from "workbench-shared/workbench/thread/composer-profile-selection";
import { decodeProfileRow, profileRow } from "./composer-profile-storage.ts";

export interface TurnProfileSnapshot {
  profile: WorkbenchComposerProfileTargetSelection;
  profileSource: "captured" | "inherited";
  turnId: string;
}

type ProfileRow = ReturnType<typeof profileRow> & { turn_id: string; source: TurnProfileSnapshot["profileSource"] };

export default class WorkbenchTurnProfileRepository {
  constructor(private readonly database: Database.Database) {}

  record(threadId: string, turnId: string, selection: WorkbenchComposerProfileTargetSelection) {
    const profile = WorkbenchComposerProfileSelectionSchema.parse(selection);
    this.database.transaction(() => {
      const turn = this.database.prepare("SELECT thread_id, harness_id FROM thread_turns WHERE id = ?")
        .get(turnId) as { thread_id: string; harness_id: string } | undefined;
      if (!turn || turn.thread_id !== threadId || turn.harness_id !== profile.settings.harness) {
        throw new Error("Applied profile does not belong to the admitted turn.");
      }
      const existing = this.database.prepare("SELECT * FROM workbench_turn_profiles WHERE turn_id = ?")
        .get(turnId) as ProfileRow | undefined;
      if (existing?.source === "captured") {
        if (!isDeepStrictEqual(profileRow(decodeProfileRow(existing)), profileRow(profile))) {
          throw new Error("An admitted turn's applied profile cannot change.");
        }
        return;
      }
      this.#write(turnId, profile, "captured");
    })();
  }

  read(threadId: string, turnIds: readonly string[]): TurnProfileSnapshot[] {
    if (!turnIds.length) return [];
    const rows = this.database.prepare(`SELECT p.* FROM workbench_turn_profiles p
      JOIN thread_turns t ON t.id = p.turn_id
      WHERE t.thread_id = ? AND t.id IN (SELECT value FROM json_each(?)) ORDER BY t.turn_index`)
      .all(threadId, JSON.stringify(turnIds)) as ProfileRow[];
    return rows.map(row => ({ turnId: row.turn_id, profile: decodeProfileRow(row), profileSource: row.source }));
  }

  /** The profile the thread's newest turn on `harness` applied; null when none ran there. */
  latest(threadId: string, harness: string): WorkbenchComposerProfileTargetSelection | null {
    const row = this.database.prepare(`SELECT p.* FROM workbench_turn_profiles p
      JOIN thread_turns t ON t.id = p.turn_id
      WHERE t.thread_id = ? AND t.harness_id = ? ORDER BY t.turn_index DESC LIMIT 1`)
      .get(threadId, harness) as ProfileRow | undefined;
    return row ? decodeProfileRow(row) : null;
  }

  fillImported(threadId: string, turnIds: readonly string[]) {
    if (!turnIds.length) return;
    this.database.transaction(() => {
      const missing = this.database.prepare(`SELECT t.id, t.turn_index FROM thread_turns t
        LEFT JOIN workbench_turn_profiles p ON p.turn_id = t.id
        WHERE t.thread_id = ? AND t.id IN (SELECT value FROM json_each(?)) AND p.turn_id IS NULL
        ORDER BY t.turn_index DESC`).all(threadId, JSON.stringify(turnIds)) as Array<{ id: string; turn_index: number }>;
      const successor = this.database.prepare(`SELECT p.* FROM thread_turns t
        JOIN workbench_turn_profiles p ON p.turn_id = t.id
        WHERE t.thread_id = ? AND t.turn_index > ? ORDER BY t.turn_index LIMIT 1`);
      const current = this.database.prepare("SELECT * FROM workbench_thread_profiles WHERE thread_id = ?");
      for (const turn of missing) {
        const row = (successor.get(threadId, turn.turn_index) ?? current.get(threadId)) as ProfileRow | undefined;
        if (row) this.#write(turn.id, decodeProfileRow(row), "inherited");
      }
    })();
  }

  #write(turnId: string, profile: WorkbenchComposerProfileTargetSelection, source: TurnProfileSnapshot["profileSource"]) {
    const row = { turn_id: turnId, source, ...profileRow(profile) };
    const columns = Object.keys(row);
    this.database.prepare(`INSERT INTO workbench_turn_profiles (${columns.join(", ")})
      VALUES (${columns.map(column => `@${column}`).join(", ")})
      ON CONFLICT(turn_id) DO UPDATE SET ${columns.filter(column => column !== "turn_id")
        .map(column => `${column} = excluded.${column}`).join(", ")}`).run(row);
  }
}
