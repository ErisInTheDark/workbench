/*
 * Exports:
 * - HtmlCommandRequestSchema/HtmlCommandRequest: one html outline, text search or section read, as the daemon executes it.
 * - WORKBENCH_HTML_COMMANDS: deferred, CLI-open `wb html outline`, `wb html find` and `wb html read`.
 */
import { z } from "workbench-shared/schema";

import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, postWorkbenchAgentCommand, type WorkbenchAgentCommandContext } from "./workbench-agent-command-definition";

const target = z.string().trim().min(1).max(32_768)
  .describe("Html file path, relative to cwd, or an https url; a url is fetched once per thread and reused.");
const pattern = z.string().min(1).max(1_000).describe("Text to find, case-insensitive; a JavaScript regex with regex.");
const regex = z.boolean().describe("Treat pattern as a regex.");
const findLimit = z.number().int().min(1).max(50).describe("Most matches to show; default 20.");
const sections = z.array(z.string().trim().regex(/^s\d+$/u, "Section refs look like s3.")).max(50)
  .describe("Section refs from outline; omit for the whole main content.");
const format = z.enum(["markdown", "text"]).describe("Default markdown.");
const offset = z.number().int().nonnegative().describe("First character to show, for paging.");
const readLimit = z.number().int().min(1).max(100_000).describe("Most characters to show; default 20000.");

const caller = { cwd: z.string().trim().min(1), threadId: z.string().trim().min(1).nullable() };

export const HtmlCommandRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("outline"), target, ...caller }).strict(),
  z.object({ action: z.literal("find"), target, pattern, regex: regex.optional(), limit: findLimit.optional(), ...caller }).strict(),
  z.object({
    action: z.literal("read"), target, sections: sections.optional(), format: format.optional(), offset: offset.optional(),
    limit: readLimit.optional(), ...caller,
  }).strict(),
]);
export type HtmlCommandRequest = z.infer<typeof HtmlCommandRequestSchema>;

/** Html reads need no thread, but url targets save their page among the calling thread's files. */
function callerBody({ callerThreadId, cwd }: WorkbenchAgentCommandContext) {
  return { cwd, threadId: callerThreadId };
}

function splitOperands(args: string[], count: number, usage: string) {
  const operands = args.slice(0, count);
  if (operands.length < count || operands.some(operand => operand.startsWith("-"))) throw new Error(`Usage: ${usage}`);
  return { operands, rest: args.slice(count) };
}

function readInteger(flags: WorkbenchAgentCommandFlags, flag: string) {
  const value = flags.optionalNonNegativeInteger(flag);
  return value === null ? undefined : value;
}

const outline = defineWorkbenchAgentCommand({
  description: "List an html page's headings as section refs with their sizes, skipping navigation and other page chrome.",
  cliOpen: true,
  effects: { idempotent: true, openWorld: true, readOnly: true },
  helpGroups: ["html"],
  mcpDeferred: true,
  words: ["html", "outline"],
  usage: "wb html outline <path|url>",
  inputSchema: z.object({ target }).strict(),
  parseCliArgs(args) {
    const { operands, rest } = splitOperands(args, 1, "wb html outline <path|url>");
    new WorkbenchAgentCommandFlags(rest, {});
    return { target: operands[0]! };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/html", { action: "outline", target: input.target, ...callerBody(context) }, "tool-result");
  },
});

const find = defineWorkbenchAgentCommand({
  description: "Find text in an html page's visible content; each match names its section ref and shows an excerpt.",
  cliOpen: true,
  effects: { idempotent: true, openWorld: true, readOnly: true },
  helpGroups: ["html"],
  mcpDeferred: true,
  words: ["html", "find"],
  usage: "wb html find <path|url> <pattern> [--regex] [--limit <n>]",
  inputSchema: z.object({ target, pattern, regex: regex.optional(), limit: findLimit.optional() }).strict(),
  parseCliArgs(args) {
    const { operands, rest } = splitOperands(args, 2, "wb html find <path|url> <pattern> [--regex] [--limit <n>]");
    const flags = new WorkbenchAgentCommandFlags(rest, { boolean: ["--regex"], values: ["--limit"] });
    const limit = readInteger(flags, "--limit");
    return { target: operands[0]!, pattern: operands[1]!, ...flags.has("--regex") ? { regex: true } : {}, ...limit === undefined ? {} : { limit } };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/html", {
      action: "find", target: input.target, pattern: input.pattern,
      ...input.regex ? { regex: true } : {}, ...input.limit ? { limit: input.limit } : {}, ...callerBody(context),
    }, "tool-result");
  },
});

const read = defineWorkbenchAgentCommand({
  description: "Convert only the chosen sections of an html page, or its main content, to markdown or text, paged by characters.",
  cliOpen: true,
  effects: { idempotent: true, openWorld: true, readOnly: true },
  helpGroups: ["html"],
  mcpDeferred: true,
  mcpFullOutput: true,
  words: ["html", "read"],
  usage: "wb html read <path|url> [--section <ref>]... [--format markdown|text] [--offset <chars>] [--limit <chars>]",
  inputSchema: z.object({
    target, sections: sections.optional(), format: format.optional(), offset: offset.optional(), limit: readLimit.optional(),
  }).strict(),
  parseCliArgs(args) {
    const { operands, rest } = splitOperands(args, 1, "wb html read <path|url> [options]");
    const flags = new WorkbenchAgentCommandFlags(rest, { repeatable: ["--section"], values: ["--format", "--offset", "--limit"] });
    const chosen = flags.repeated("--section");
    const formatValue = flags.optional("--format");
    const start = readInteger(flags, "--offset");
    const limit = readInteger(flags, "--limit");
    return {
      target: operands[0]!,
      ...chosen.length ? { sections: chosen } : {},
      ...formatValue === null ? {} : { format: format.parse(formatValue) },
      ...start === undefined ? {} : { offset: start },
      ...limit === undefined ? {} : { limit },
    };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/html", {
      action: "read", target: input.target,
      ...input.sections?.length ? { sections: input.sections } : {},
      ...input.format ? { format: input.format } : {},
      ...input.offset ? { offset: input.offset } : {},
      ...input.limit ? { limit: input.limit } : {},
      ...callerBody(context),
    }, "tool-result");
  },
});

export const WORKBENCH_HTML_COMMANDS = [outline, find, read] as const;
