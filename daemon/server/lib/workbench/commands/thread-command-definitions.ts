/*
 * Exports:
 * - WORKBENCH_THREAD_COMMANDS: thread refresh, recall, summary, list, show and attachment definitions shared by CLI and MCP.
 * - THREAD_LIST_STATUSES/ThreadListStatus/THREAD_LIST_HAS/THREAD_LIST_PRIORITIES: the statuses (`draft`: an unsent new thread),
 *   counted details and sidebar priorities `thread list` filters by.
 */
import { z } from "workbench-shared/schema";
import { parseCommandTimestamp } from "./transcript-command-definitions";

export const THREAD_LIST_STATUSES = [
  "needs-attention", "working", "waiting", "proposed-commit", "done", "stopped", "draft", "settled", "archived",
] as const;
export type ThreadListStatus = typeof THREAD_LIST_STATUSES[number];
export const THREAD_LIST_HAS = [
  "questionnaires", "approvals", "todos", "feedback", "proposals", "claims", "stash", "held-messages", "task-slices", "drafts",
] as const;
export const THREAD_LIST_PRIORITIES = ["pinned", "main", "snoozed"] as const;

import { WORKBENCH_THREAD_RECALL_KINDS } from "workbench-shared/types";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import {
  defineWorkbenchAgentCommand,
  getWorkbenchAgentCommand,
  managedWorkbenchAgentCommandBody,
  postWorkbenchAgentCommand,
  queryWorkbenchAgentCommandPath,
} from "./workbench-agent-command-definition";

const requiredText = z.string().trim().min(1);
function requireCallerThreadId(callerThreadId: string | null) {
  if (!callerThreadId) throw new Error("A managed Workbench thread identity is required.");
  return callerThreadId;
}

function targetThreadId(explicitThreadId: string | undefined, callerThreadId: string | null) {
  return explicitThreadId ?? requireCallerThreadId(callerThreadId);
}

/** Recall query parameters naming the calling thread; the daemon strips them before reading history. */
function recallCaller(callerThreadId: string | null, cwd: string) {
  return { caller: callerThreadId, cwd: callerThreadId ? cwd : null };
}

const refresh = defineWorkbenchAgentCommand({
  description: "Refresh this managed thread by interrupting the current turn and starting its lifecycle-owned replacement.",
  helpGroups: ["thread"],
  words: ["thread", "refresh"],
  usage: "wb thread refresh",
  inputSchema: z.object({}).strict(),
  parseCliArgs(args) { new WorkbenchAgentCommandFlags(args, {}); return {}; },
  buildRequest(_input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/thread-resume", { callerThreadId: requireCallerThreadId(callerThreadId), cwd }, "thread-refresh");
  },
});

const recallKinds = z.array(z.enum(WORKBENCH_THREAD_RECALL_KINDS)).optional();

const recallSearch = defineWorkbenchAgentCommand({
  aliases: [["thread", "context", "search"]],
  description: "Search visible narrative history: words in any order, \"quoted phrases\", -exclusions. Hits rank by terms matched and print their --around command.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["thread", "thread-recall"],
  mcpCodeModeEligible: true,
  mcpFullOutput: true,
  words: ["thread", "recall", "search"],
  usage: "wb thread recall search [--thread <id>] --query <words> [--kind <kind>...] [--limit <count>] [--cursor <cursor>]",
  inputSchema: z.object({
    cursor: requiredText.optional(),
    kinds: recallKinds,
    limit: z.number().int().min(1).max(50).optional(),
    query: requiredText,
    threadId: requiredText.optional(),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { repeatable: ["--kind", "--query"], values: ["--thread", "--limit", "--cursor"], leadingDashValues: ["--query"] });
    const limit = flags.optionalNonNegativeInteger("--limit");
    const query = flags.repeated("--query").join(" ");
    if (!query) throw new Error("--query is required.");
    return {
      cursor: flags.optional("--cursor") ?? undefined,
      kinds: recallKinds.parse(flags.repeated("--kind")),
      limit: limit ?? undefined,
      query,
      threadId: flags.optional("--thread") ?? undefined,
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    // The caller travels beside the target so a thread on another daemon can be reached through a network grant.
    return postWorkbenchAgentCommand(queryWorkbenchAgentCommandPath(
      `/api/thread-context/${encodeURIComponent(targetThreadId(input.threadId, callerThreadId))}`, recallCaller(callerThreadId, cwd),
    ), {
      action: "search", query: input.query,
      ...(input.kinds?.length ? { kinds: input.kinds } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
      ...(input.cursor ? { cursor: input.cursor } : {}),
    }, "tool-result");
  },
});

const recall = defineWorkbenchAgentCommand({
  aliases: [["thread", "context"]],
  description: "Read filtered history newest-first, walk --before/--after/--around a ref, or read one --turn, recovering it if retention expired it.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["thread", "thread-recall"],
  mcpCodeModeEligible: true,
  mcpFullOutput: true,
  words: ["thread", "recall"],
  usage: "wb thread recall [--thread <id>] [--turn <id>] [--kind <kind>...] [--before <ref> | --after <ref> | --around <ref>]",
  inputSchema: z.object({
    after: requiredText.optional(),
    around: requiredText.optional(),
    before: requiredText.optional(),
    kinds: recallKinds,
    threadId: requiredText.optional(),
    turn: requiredText.optional(),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { repeatable: ["--kind"], values: ["--thread", "--turn", "--before", "--after", "--around"] });
    return {
      after: flags.optional("--after") ?? undefined,
      around: flags.optional("--around") ?? undefined,
      before: flags.optional("--before") ?? undefined,
      kinds: recallKinds.parse(flags.repeated("--kind")),
      threadId: flags.optional("--thread") ?? undefined,
      turn: flags.optional("--turn") ?? undefined,
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return getWorkbenchAgentCommand(queryWorkbenchAgentCommandPath(
      `/api/thread-context/${encodeURIComponent(targetThreadId(input.threadId, callerThreadId))}`,
      {
        after: input.after ?? null, around: input.around ?? null, before: input.before ?? null, kind: input.kinds ?? [], turn: input.turn ?? null,
        ...recallCaller(callerThreadId, cwd),
      },
    ), "tool-result");
  },
});

const summary = defineWorkbenchAgentCommand({
  description: "Read sidebar facts (title, status, project, host) of threads on this or any reachable daemon; needs no network approval.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["thread"],
  mcpCodeModeEligible: true,
  words: ["thread", "summary"],
  usage: "wb thread summary --thread <id>...",
  inputSchema: z.object({ threadIds: z.array(requiredText).min(1).max(64) }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { repeatable: ["--thread"] });
    return { threadIds: flags.repeated("--thread") };
  },
  buildRequest({ threadIds }, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/thread-summary", { callerThreadId: requireCallerThreadId(callerThreadId), cwd, threadIds });
  },
});

const listInput = z.object({
  query: z.string().trim().min(1).max(500).optional(),
  statuses: z.array(z.enum(THREAD_LIST_STATUSES)).min(1).optional(),
  has: z.array(z.enum(THREAD_LIST_HAS)).min(1).optional(),
  priorities: z.array(z.enum(THREAD_LIST_PRIORITIES)).min(1).optional(),
  subagents: z.boolean().optional(),
  projectIds: z.array(requiredText).min(1).max(64).optional(),
  allProjects: z.boolean().optional(),
  since: z.number().int().nonnegative().optional(),
  until: z.number().int().nonnegative().optional(),
  limit: z.number().int().min(1).max(50).optional(),
  cursor: requiredText.optional(),
}).strict();

const list = defineWorkbenchAgentCommand({
  description: "List this daemon's threads and unsent new-thread drafts with sidebar status, counts, snooze, pins and drafts as your app shows them, most urgent first, or threads ranked by --query words like app search (titles and messages, \"phrases\", -exclusions). Defaults to open top-level threads of your project.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["thread"],
  mcpDeferred: true,
  words: ["thread", "list"],
  usage: `wb thread list [--query <words>] [--status ${THREAD_LIST_STATUSES.join("|")}]... [--has ${THREAD_LIST_HAS.join("|")}]... [--priority ${THREAD_LIST_PRIORITIES.join("|")}]... [--subagents] [--since <t>] [--until <t>] [--limit <n>] [--cursor <c>]`,
  machineScopeUsage: `wb thread list [--query <words>] [--status ${THREAD_LIST_STATUSES.join("|")}]... [--has ${THREAD_LIST_HAS.join("|")}]... [--priority ${THREAD_LIST_PRIORITIES.join("|")}]... [--subagents] [--project <id>... | --all-projects] [--since <t>] [--until <t>] [--limit <n>] [--cursor <c>]`,
  // Cross-project listings are machine maintenance, like other cross-project reads.
  machineScopeInput: ["allProjects", "projectIds"],
  inputSchema: listInput,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      repeatable: ["--query", "--status", "--has", "--priority", "--project"], values: ["--since", "--until", "--limit", "--cursor"],
      boolean: ["--subagents", "--all-projects"], leadingDashValues: ["--query"],
    });
    const query = flags.repeated("--query").join(" ");
    const statuses = flags.repeated("--status");
    const has = flags.repeated("--has");
    const priorities = flags.repeated("--priority");
    const projectIds = flags.repeated("--project");
    const limit = flags.optionalNonNegativeInteger("--limit");
    const since = parseCommandTimestamp(flags.optional("--since"));
    const until = parseCommandTimestamp(flags.optional("--until"));
    return listInput.parse({
      ...query ? { query } : {}, ...statuses.length ? { statuses } : {}, ...has.length ? { has } : {}, ...priorities.length ? { priorities } : {},
      ...flags.has("--subagents") ? { subagents: true } : {}, ...projectIds.length ? { projectIds } : {},
      ...flags.has("--all-projects") ? { allProjects: true } : {}, ...since !== undefined ? { since } : {}, ...until !== undefined ? { until } : {},
      ...limit !== null ? { limit } : {}, ...flags.optional("--cursor") ? { cursor: flags.optional("--cursor") } : {},
    });
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/thread-list", { ...input, callerThreadId: requireCallerThreadId(callerThreadId), cwd });
  },
});

const show = defineWorkbenchAgentCommand({
  description: "Show threads' or unsent new-thread drafts' status rows on this daemon: status, waiting and background questionnaires with their questions and request keys, pending approvals, goal, todos, task slices, Git arc proposals, subscriptions, grants, skills, running shells, and from your app its snooze, folder, unsent draft, half-filled answers and their attachments.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["thread"],
  mcpDeferred: true,
  words: ["thread", "show"],
  usage: "wb thread show --thread <id>...",
  inputSchema: z.object({ threadIds: z.array(requiredText).min(1).max(10) }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { repeatable: ["--thread"] });
    return { threadIds: flags.repeated("--thread") };
  },
  buildRequest({ threadIds }, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/thread-show", { threadIds, callerThreadId: requireCallerThreadId(callerThreadId), cwd });
  },
});

const attachmentInput = z.object({ threadId: requiredText, attachmentId: requiredText }).strict();
const attachment = defineWorkbenchAgentCommand({
  description: "Copy one draft attachment `thread show` lists into your thread's files and print its path.",
  effects: { idempotent: true, readOnly: false },
  helpGroups: ["thread"],
  mcpDeferred: true,
  words: ["thread", "attachment"],
  usage: "wb thread attachment --thread <thread-or-draft-id> --attachment <id>",
  inputSchema: attachmentInput,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--thread", "--attachment"] });
    return attachmentInput.parse({ threadId: flags.optional("--thread"), attachmentId: flags.optional("--attachment") });
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/thread-attachment", { ...input, callerThreadId: requireCallerThreadId(callerThreadId), cwd });
  },
});

export const WORKBENCH_THREAD_COMMANDS = [refresh, recallSearch, recall, summary, list, show, attachment] as const;
