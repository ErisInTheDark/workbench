/*
 * Exports:
 * - ClaudeReadText: a native Read text result, in the shape Claude accepts back as a rewrite.
 * - keepClaudeRead: a Read text result over the kept-result limit cut to its leading lines in the same shape, with a note telling the
 *   agent what it received; null for small, non-text or unrecognised results, which pass through whole.
 */
import { z } from "workbench-shared/schema";
import { COMPACTION_KEPT_RESULT_TOKENS } from "workbench-shared/workbench/thread/thread-compaction-handoff";
import { TOOL_OUTPUT_PREVIEW_TOKENS } from "../../agent/workbench-tool-output-spill";
import { measureGpt5Tokens } from "../../lib/workbench/commands/gpt-5-token-measure";

// Loose: Read carries fields Workbench does not name, and a rewrite must hand every one back.
const ClaudeReadTextSchema = z.object({
  type: z.literal("text"),
  file: z.object({
    content: z.string(),
    numLines: z.number(),
    startLine: z.number(),
    totalLines: z.number(),
  }).passthrough(),
}).passthrough();
export type ClaudeReadText = z.infer<typeof ClaudeReadTextSchema>;

async function measure(text: string) {
  return (await measureGpt5Tokens([text]))[0]!.tokens;
}

/** Only whole leading lines survive, so Read's numbering from `startLine` stays true; one giant line keeps its start. */
function leadingLines(content: string, tokens: number) {
  const budget = Math.floor(content.length * TOOL_OUTPUT_PREVIEW_TOKENS / tokens);
  const cut = content.lastIndexOf("\n", budget);
  return cut > 0 ? content.slice(0, cut) : content.slice(0, budget);
}

export async function keepClaudeRead(
  response: unknown, options: { measure?: (text: string) => Promise<number> } = {},
): Promise<{ output: ClaudeReadText; note: string } | null> {
  const parsed = ClaudeReadTextSchema.safeParse(response);
  if (!parsed.success) return null;
  const read = parsed.data;
  const tokens = await (options.measure ?? measure)(read.file.content);
  if (tokens <= COMPACTION_KEPT_RESULT_TOKENS) return null;
  const content = leadingLines(read.file.content, tokens);
  const numLines = content.split("\n").length;
  const lastLine = read.file.startLine + numLines - 1;
  return {
    output: { ...read, file: { ...read.file, content, numLines } },
    note: `Read kept short: lines ${read.file.startLine}-${lastLine} of ${read.file.totalLines} shown, the whole read was about ${tokens} tokens. `
      + `Context is past its compaction notice, so reads over ${COMPACTION_KEPT_RESULT_TOKENS} tokens return only their start; `
      + "read further with offset and limit.",
  };
}
