/*
 * Exports:
 * - WorkbenchCompactionRequestSchema: validate one managed caller's compaction tool call.
 * - COMPACTION_HANDOFF_TOOLS/COMPACTION_RECOVERY_TOOLS: tools revealed to an agent building a handoff or recovering context.
 * - WORKBENCH_COMPACTION_COMMANDS: deferred tools an agent builds its compaction handoff with: start, include tool results, note, finish.
 */
import { z } from "zod";
import { ProviderKeySchema } from "workbench-shared/workbench/provider/provider-key";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import {
  defineWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand, type WorkbenchAgentCommandContext,
} from "./workbench-agent-command-definition";

const StartSchema = z.object({}).strict();
const IncludeSchema = z.object({
  results: z.array(z.string().trim().min(1)).min(1).max(50).describe("Transcript item ids, as `wb transcript` prints them."),
}).strict();
const NoteSchema = z.object({ text: z.string().trim().min(1).max(20_000) }).strict();
const FinishSchema = z.object({
  narrativeFrom: z.string().trim().min(1).optional().describe("Recall record id the narrative starts at; omit for the latest brief."),
}).strict();

export const WorkbenchCompactionRequestSchema = z.object({
  cwd: z.string().trim().min(1),
  harness: ProviderKeySchema,
  threadId: z.string().trim().min(1),
  compaction: z.discriminatedUnion("action", [
    StartSchema.extend({ action: z.literal("start") }),
    IncludeSchema.extend({ action: z.literal("include") }),
    NoteSchema.extend({ action: z.literal("note") }),
    FinishSchema.extend({ action: z.literal("finish") }),
  ]),
}).strict();

function request(action: "start" | "include" | "note" | "finish", input: object, context: WorkbenchAgentCommandContext) {
  return postWorkbenchAgentCommand("/internal/compaction", { compaction: { action, ...input }, ...managedWorkbenchAgentCommandBody(context) });
}

const shared = { helpGroups: ["thread"], mcpDeferred: true } as const;

/** Building a handoff takes the other compaction tools and the transcript tools that find result ids. */
export const COMPACTION_HANDOFF_TOOLS = [
  "compaction_include", "compaction_note", "compaction_finish", "transcript_read", "transcript_search", "transcript_show",
] as const;
/** Recovering context takes the transcript tools and the finish that ends recovery. */
export const COMPACTION_RECOVERY_TOOLS = ["transcript_read", "transcript_search", "transcript_show", "compaction_finish"] as const;

const start = defineWorkbenchAgentCommand({
  ...shared,
  description: "Start compacting this thread's context; returns how to build the handoff.",
  mcpRevealsTools: COMPACTION_HANDOFF_TOOLS,
  words: ["compaction", "start"],
  usage: "wb compaction start",
  inputSchema: StartSchema,
  parseCliArgs(args) { new WorkbenchAgentCommandFlags(args, {}); return {}; },
  buildRequest: (input, context) => request("start", input, context),
});

const include = defineWorkbenchAgentCommand({
  ...shared,
  description: "Carry these transcript items' tool results verbatim into the compaction handoff.",
  words: ["compaction", "include"],
  usage: "wb compaction include --result <item-id>...",
  inputSchema: IncludeSchema,
  parseCliArgs(args) { return { results: new WorkbenchAgentCommandFlags(args, { repeatable: ["--result"] }).repeated("--result") }; },
  buildRequest: (input, context) => request("include", input, context),
});

const note = defineWorkbenchAgentCommand({
  ...shared,
  description: "Add one note to the compaction handoff.",
  words: ["compaction", "note"],
  usage: "wb compaction note --text <text>",
  inputSchema: NoteSchema,
  parseCliArgs(args) { return { text: new WorkbenchAgentCommandFlags(args, { values: ["--text"] }).required("--text") }; },
  buildRequest: (input, context) => request("note", input, context),
});

const finish = defineWorkbenchAgentCommand({
  ...shared,
  description: "Finish compaction; the thread continues on a fresh session that opens with the handoff.",
  words: ["compaction", "finish"],
  usage: "wb compaction finish [--narrative-from <recall-ref>]",
  inputSchema: FinishSchema,
  parseCliArgs(args) {
    const narrativeFrom = new WorkbenchAgentCommandFlags(args, { values: ["--narrative-from"] }).optional("--narrative-from");
    return narrativeFrom ? { narrativeFrom } : {};
  },
  buildRequest: (input, context) => request("finish", input, context),
});

export const WORKBENCH_COMPACTION_COMMANDS = [start, include, note, finish] as const;
