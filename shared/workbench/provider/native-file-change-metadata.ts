/*
 * Exports:
 * - NativeFileChangeMetadata: Workbench-owned evidence recorded on provider-native file tool items (Claude Edit/Write, agy edit_file/write_file).
 * - readNativeFileChangeMetadata: defensively read that evidence from stored item metadata.
 * - readAntigravityEdits: the target/replacement pairs of an agy `edit_file` call's arguments.
 */
import type { JsonValue } from "../thread/workbench-thread-items.ts";

export interface NativeFileChangeMetadata {
  /** Effective change the provider applied, as unified hunks or whole-file content for a created file. */
  fileChange?: { kind: "add" | "update"; diff: string };
  /** Per edit of an agy `edit_file`, the 1-based line its replacement starts at in the file after the edit; null when not found. */
  editLineStarts?: (number | null)[];
  /** Set when Workbench denied the call because no active claim covered its path. */
  workbenchFailureKind?: "unclaimed";
}

const record = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;

/** `edit_file` takes one `Target`/`Replacement` pair, or several as `Edits`. */
export function readAntigravityEdits(args: unknown): { target: string; replacement: string }[] {
  const input = record(args);
  const list = Array.isArray(input?.Edits) ? input.Edits.map(record) : [input];
  return list.flatMap(edit => edit && typeof edit.Target === "string" && typeof edit.Replacement === "string"
    ? [{ target: edit.Target, replacement: edit.Replacement }] : []);
}

const lineStart =(value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;

export function readNativeFileChangeMetadata(value: JsonValue | undefined): NativeFileChangeMetadata {
  const metadata = record(value);
  const change = record(metadata?.fileChange);
  return {
    ...(change && (change.kind === "add" || change.kind === "update") && typeof change.diff === "string"
      ? { fileChange: { kind: change.kind, diff: change.diff } } : {}),
    ...(Array.isArray(metadata?.editLineStarts) ? { editLineStarts: metadata.editLineStarts.map(lineStart) } : {}),
    ...(metadata?.workbenchFailureKind === "unclaimed" ? { workbenchFailureKind: "unclaimed" as const } : {}),
  };
}
