/*
 * Exports:
 * - ThreadInstructionOverlayCommand: read one thread's pins, replace its base layers and prefix fingerprint (keeping what the agent's
 *   context was told: skills and revealed tools), merge skill layers by path, record the skills the agent was told about or the tools
 *   revealed to it, or start a fresh context that refreezes its skill list and has been shown nothing.
 * - StoredThreadInstructionOverlays: the stored JSON as written; its owner validates it.
 * - default WorkbenchThreadInstructionOverlayStore: own each thread's pinned instruction layers and prefix fingerprint in SQLite.
 */
import type Database from "better-sqlite3";

export type ThreadInstructionOverlayCommand =
  | { kind: "read"; threadId: string }
  | { kind: "pinBase"; threadId: string; layers: readonly object[]; prefix: object | null; at: number }
  | { kind: "pinSkills"; threadId: string; skills: Readonly<Record<string, object>>; at: number }
  | { kind: "noteSkills"; threadId: string; skills: readonly object[]; at: number }
  | { kind: "noteRevealedTools"; threadId: string; tools: readonly string[]; at: number }
  | { kind: "freshContext"; threadId: string; at: number };

export interface StoredThreadInstructionOverlays {
  base: unknown;
  skills: Readonly<Record<string, unknown>>;
  prefix: unknown;
}

type Row = { base_json: string | null; skills_json: string; prefix_json: string | null };

/** What the agent's context was told outlives the prefix re-pinned around it. */
const CONTEXT_FIELDS = ["knownSkills", "revealedTools"] as const;

function parse(json: string | null): unknown {
  if (json === null) return null;
  try {
    return JSON.parse(json);
  } catch {
    return null;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export default class WorkbenchThreadInstructionOverlayStore {
  constructor(private readonly database: Database.Database) {}

  execute(command: ThreadInstructionOverlayCommand): StoredThreadInstructionOverlays | null {
    if (command.kind === "pinBase") {
      const current = asRecord(this.read(command.threadId)?.prefix);
      const carried = Object.fromEntries(CONTEXT_FIELDS.flatMap(field => current[field] === undefined ? [] : [[field, current[field]]]));
      const prefix = command.prefix ? { ...command.prefix, ...carried } : null;
      this.database.prepare(`INSERT INTO workbench_thread_instruction_overlays (thread_id, base_json, skills_json, prefix_json, updated_at)
        VALUES (?, ?, '{}', ?, ?) ON CONFLICT(thread_id) DO UPDATE SET
          base_json = excluded.base_json, prefix_json = excluded.prefix_json, updated_at = excluded.updated_at`)
        .run(command.threadId, JSON.stringify(command.layers), prefix ? JSON.stringify(prefix) : null, command.at);
      return null;
    }
    if (command.kind === "noteSkills" || command.kind === "noteRevealedTools") {
      const [field, value] = command.kind === "noteSkills" ? ["knownSkills", command.skills] : ["revealedTools", command.tools];
      this.database.prepare(`UPDATE workbench_thread_instruction_overlays
        SET prefix_json = json_set(prefix_json, '$.${field}', json(?)), updated_at = ?
        WHERE thread_id = ? AND json_valid(coalesce(prefix_json, ''))`)
        .run(JSON.stringify(value), command.at, command.threadId);
      return null;
    }
    if (command.kind === "freshContext") {
      this.database.prepare(`UPDATE workbench_thread_instruction_overlays
        SET prefix_json = json_set(json_remove(prefix_json, '$.knownSkills', '$.revealedTools'), '$.refreezeSkills', json('true')), updated_at = ?
        WHERE thread_id = ? AND json_valid(coalesce(prefix_json, ''))`)
        .run(command.at, command.threadId);
      return null;
    }
    if (command.kind === "pinSkills") {
      const current = this.read(command.threadId);
      const skills = { ...current?.skills, ...command.skills };
      this.database.prepare(`INSERT INTO workbench_thread_instruction_overlays (thread_id, base_json, skills_json, prefix_json, updated_at)
        VALUES (?, NULL, ?, NULL, ?) ON CONFLICT(thread_id) DO UPDATE SET skills_json = excluded.skills_json, updated_at = excluded.updated_at`)
        .run(command.threadId, JSON.stringify(skills), command.at);
      return null;
    }
    return this.read(command.threadId);
  }

  private read(threadId: string): StoredThreadInstructionOverlays | null {
    const row = this.database.prepare("SELECT base_json, skills_json, prefix_json FROM workbench_thread_instruction_overlays WHERE thread_id = ?")
      .get(threadId) as Row | undefined;
    return row ? { base: parse(row.base_json), skills: asRecord(parse(row.skills_json)), prefix: parse(row.prefix_json) } : null;
  }
}
