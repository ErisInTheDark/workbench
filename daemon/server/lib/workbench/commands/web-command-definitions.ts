/*
 * Exports:
 * - WebCommandRequestSchema/WebCommandRequest: one managed thread's web search or page fetch, as the daemon executes it.
 * - WORKBENCH_WEB_COMMANDS: deferred `wb web search` and `wb web fetch`.
 */
import { z } from "workbench-shared/schema";

import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const query = z.string().trim().min(1).max(500).describe("What to search for.");
const url = z.string().trim().min(1).max(8_192).describe("https page or file url.");
const name = z.string().trim().min(1).max(120).describe("File name to save as; defaults to one derived from the response.");
const caller = { cwd: z.string().trim().min(1), threadId: z.string().trim().min(1) };

export const WebCommandRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("search"), query, ...caller }).strict(),
  z.object({ action: z.literal("fetch"), url, name: name.optional(), ...caller }).strict(),
]);
export type WebCommandRequest = z.infer<typeof WebCommandRequestSchema>;

const search = defineWorkbenchAgentCommand({
  description: "Search the web with the user's chosen search provider. Returns titles, urls, dates and snippets.",
  effects: { idempotent: true, openWorld: true, readOnly: true },
  helpGroups: ["web"],
  mcpDeferred: true,
  words: ["web", "search"],
  usage: "wb web search <query>",
  inputSchema: z.object({ query }).strict(),
  parseCliArgs(args) {
    if (!args.length || args[0]!.startsWith("-")) throw new Error("wb web search requires a query.");
    return { query: args.join(" ") };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/web", { action: "search", query: input.query, ...managedWorkbenchAgentCommandBody(context) }, "tool-result");
  },
});

const fetchPage = defineWorkbenchAgentCommand({
  description: "Download a page or file raw into this thread's files and print its path; refetching a url replaces the earlier copy.",
  effects: { idempotent: true, openWorld: true, readOnly: true },
  helpGroups: ["web"],
  mcpDeferred: true,
  words: ["web", "fetch"],
  usage: "wb web fetch <url> [--name <file name>]",
  inputSchema: z.object({ url, name: name.optional() }).strict(),
  parseCliArgs(args) {
    const [link, ...rest] = args;
    if (!link || link.startsWith("-")) throw new Error("wb web fetch requires a url.");
    const flags = new WorkbenchAgentCommandFlags(rest, { values: ["--name"] });
    const fileName = flags.optional("--name");
    return { url: link, ...(fileName === null ? {} : { name: fileName }) };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/web", {
      action: "fetch", url: input.url, ...(input.name ? { name: input.name } : {}), ...managedWorkbenchAgentCommandBody(context),
    }, "tool-result");
  },
});

export const WORKBENCH_WEB_COMMANDS = [search, fetchPage] as const;
