/*
 * Exports:
 * - InstructionSourceView: what an instruction read sees: `accepted` is what agents receive, `worktree` every saved edit
 *   (authoring tools such as token counts).
 * - InstructionDraftView: one folder's files that live Git arc claims hold, with their accepted text; paths folder-relative.
 * - InstructionDraftReader: the daemon's source of a folder's draft view; null outside Git.
 * - setInstructionDraftReader: connect the daemon's reader; returns its disconnect.
 * - readInstructionDrafts: a folder's draft view; null with no reader, outside Git, or when the read fails (logged), so
 *   instructions then apply as saved.
 */
import { logProcess } from "workbench-shared/process/process-log";

export type InstructionSourceView = "accepted" | "worktree";

export interface InstructionDraftView {
  holds(relativePath: string): boolean;
  /** Null when acceptance has no such file. */
  readAccepted(relativePath: string): Promise<string | null>;
  /** Held files anywhere beneath `relativeDirectory` ("" for the whole folder). */
  heldUnder(relativeDirectory: string): string[];
}

export type InstructionDraftReader = (folder: string) => Promise<InstructionDraftView | null>;

/** Process-wide like the reload source observer: the library mirror has many callers and must read one way for all. */
const REGISTRY_KEY = Symbol.for("workbench.instruction-draft-reader");

function registry() {
  const owner = globalThis as typeof globalThis & { [REGISTRY_KEY]?: { reader: InstructionDraftReader | null } };
  return owner[REGISTRY_KEY] ??= { reader: null };
}

export function setInstructionDraftReader(reader: InstructionDraftReader) {
  registry().reader = reader;
  return () => {
    if (registry().reader === reader) registry().reader = null;
  };
}

export async function readInstructionDrafts(folder: string): Promise<InstructionDraftView | null> {
  const { reader } = registry();
  if (!reader) return null;
  try {
    return await reader(folder);
  } catch (error) {
    logProcess({ source: "GIT", subject: "instruction drafts", status: "degraded", detail: folder, error });
    return null;
  }
}
