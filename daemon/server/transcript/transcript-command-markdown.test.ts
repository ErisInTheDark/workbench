/*
 * Exports: none. Tests protect continuation commands re-running through their own action's CLI options.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { HistoryQuerySchema } from "../database/history/history-query-contract";
import { WORKBENCH_TRANSCRIPT_COMMANDS } from "../lib/workbench/commands/transcript-command-definitions";
import { transcriptCommandArgs } from "./transcript-command-markdown";

const continuations = [
  { action: "projects", cursor: "next" },
  { action: "threads", query: "title", cursor: "next" },
  { action: "turns", cursor: "next" },
  { action: "search", query: "needle", cursor: "next" },
  { action: "read", before: "item-1" },
  { action: "read", after: "item-1", kinds: ["tool"] },
  { action: "show", item: "item-1", cursor: "next" },
] as const;

for (const continuation of continuations) {
  test(`a ${continuation.action} continuation is accepted by its own command`, () => {
    const query = HistoryQuerySchema.parse({ threads: ["wb-id"], ...continuation });
    const command = WORKBENCH_TRANSCRIPT_COMMANDS.find(candidate => candidate.words[1] === continuation.action);
    const args = transcriptCommandArgs(query);
    assert.notEqual(command?.readCliInput(args), null, args.join(" "));
  });
}
