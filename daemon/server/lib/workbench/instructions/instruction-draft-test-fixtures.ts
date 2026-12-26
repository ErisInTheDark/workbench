/*
 * Exports:
 * - withInstructionDrafts: run a test with a draft reader whose folder holds `accepted` paths (null: not yet accepted).
 */
import path from "node:path";

import { setInstructionDraftReader, type InstructionDraftView } from "./instruction-drafts";

export async function withInstructionDrafts(
  folder: string,
  accepted: Readonly<Record<string, string | null>>,
  run: () => Promise<void>,
) {
  const view: InstructionDraftView = {
    holds: relativePath => Object.hasOwn(accepted, relativePath),
    readAccepted: async relativePath => accepted[relativePath] ?? null,
    heldUnder: directory => Object.keys(accepted).filter(held => !directory || held.startsWith(`${directory}/`)),
  };
  const disconnect = setInstructionDraftReader(async candidate => path.resolve(candidate) === path.resolve(folder) ? view : null);
  try {
    await run();
  } finally {
    disconnect();
  }
}
