/*
 * Exports:
 * - workbenchMcpFailure: a failed `/internal/mcp` reply in the Workbench error envelope, so tool text survives unwrapping whole.
 * - WorkbenchMcpRequestSchema: validate one `mcp tools` listing, `mcp request` enable request, `mcp call` forwarding request, `mcp connect`
 *   thread server request, `mcp register` cli server request, `mcp reload` restart, `mcp authorize` link request, `mcp download` link
 *   download, `mcp events` listing, or `mcp subscribe`/`mcp unsubscribe`/`mcp edit subscription` event subscription change.
 * - WORKBENCH_MCP_COMMANDS: `wb mcp tools`, `wb mcp request`, `wb mcp call`, and deferred `wb mcp authorize`, `wb mcp download`,
 *   `wb mcp connect`, `wb mcp register`, `wb mcp reload`, `wb mcp events`, `wb mcp subscribe`, `wb mcp unsubscribe` and
 *   `wb mcp edit subscription`, the only agent route to MCP server tools and events, shared by CLI and MCP.
 */
import { randomUUID } from "node:crypto";
import { z } from "workbench-shared/schema";
import {
  McpEventNameSchema, McpServerNameSchema, McpServerToolId, McpServerToolNameSchema, McpServerUrlSchema,
} from "workbench-shared/workbench/mcp/mcp-server-settings";
import { WorkbenchEventSubscriptionIdSchema } from "workbench-shared/workbench/thread/thread-event-subscription";
import { WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import {
  CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG, ConfirmBlockUntilUserAvailabilityBodyField, ConfirmBlockUntilUserAvailabilityField, UserAvailability,
} from "workbench-shared/workbench/thread/user-availability";
import { WorkbenchAgentCommandFlags, WorkbenchCommandArgumentError, preservePowerShellTrailingPaths } from "./workbench-agent-command-arguments";
import {
  defineWorkbenchAgentCommand, managedWorkbenchAgentCommandBody, postWorkbenchAgentCommand, type JsonValue,
} from "./workbench-agent-command-definition";

/**
 * Failed replies use the Workbench `{ error }` envelope: the CLI and MCP adapters unwrap a JSON body's `error`/`message`,
 * and an external tool's own text is often JSON with a `message` key that would otherwise replace the whole text.
 */
export function workbenchMcpFailure(text: string, status: number) {
  return Response.json({ error: text }, { status, headers: { "Cache-Control": "no-store" } });
}

const toolArguments = z.record(z.string(), z.unknown());
const justification = z.string().trim().min(1).max(1000);
const link = z.string().trim().min(1).max(8000);
const fileName = z.string().trim().min(1).max(200);
const commandLine = z.string().trim().min(1).max(8192);
const keepName = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u, "Use 1-64 letters, digits, - or _.");
const caller = { cwd: z.string().trim().min(1), threadId: z.string().trim().min(1) };
/** Unmanaged callers have no thread, so they see global servers only. */
const optionalCaller = { cwd: caller.cwd.optional(), threadId: caller.threadId.optional() };
const requestKey = z.string().refine(value => value.startsWith(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX));
/** Body fields of actions that ask the user: who asks, the stable replay key, and whether an away user may be waited for. */
const asksUser = { ...caller, requestKey, ...ConfirmBlockUntilUserAvailabilityBodyField };
const confirmUsage = `[${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`;

const eventName = McpEventNameSchema;
const maxPerHour = z.number().int().min(1).max(10_000);
const DEFAULT_MAX_EVENTS_PER_HOUR = 3;
const eventFilter = z.string().trim().min(1).max(4000);
const deliveryDetails = z.string().trim().min(1).max(4000);
const subscriptionTitle = z.string().trim().min(1).max(80);
const subscriptionId = WorkbenchEventSubscriptionIdSchema;
/** What `mcp edit subscription` may change; each is optional, and one must be given. */
const subscriptionEdit = {
  title: subscriptionTitle.optional().describe("New short action title the user sees for it."),
  deliveryDetails: z.string().trim().max(4000).optional().describe("Text delivered with each later batch; empty clears it."),
  arguments: toolArguments.optional().describe("New subscription arguments, replacing all of them, such as a timer's schedule."),
  maxPerHour: maxPerHour.optional().describe("New most events an hour."),
  keepAwake: z.boolean().optional().describe("Whether it keeps the daemon awake."),
  holdWhilePaused: z.boolean().optional().describe("Whether events arriving while the user has it paused wait for resume instead of dropping."),
  filter: z.string().trim().max(4000).optional().describe("New filter command; empty removes the filter."),
};
const SUBSCRIPTION_EDIT_KEYS = [
  "title", "deliveryDetails", "arguments", "maxPerHour", "keepAwake", "holdWhilePaused", "filter",
] as const satisfies readonly (keyof typeof subscriptionEdit)[];
const editsSomething = [
  (input: Partial<Record<typeof SUBSCRIPTION_EDIT_KEYS[number], unknown>>) => SUBSCRIPTION_EDIT_KEYS.some(key => input[key] !== undefined),
  "Give at least one thing to change.",
] as const;
const subscriptionIds = z.array(subscriptionId).min(1).max(50);

/** The managed caller's identity when there is one; project and thread servers need it, global servers do not. */
function optionalManagedBody(context: Parameters<typeof managedWorkbenchAgentCommandBody>[0]) {
  return context.callerThreadId ? managedWorkbenchAgentCommandBody(context) : {};
}

/** `--arguments-json` as a JSON object, or null when absent. */
function argumentsFlag(flags: WorkbenchAgentCommandFlags) {
  const raw = flags.optional("--arguments-json");
  if (raw === null) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { parsed = null; }
  const input = toolArguments.safeParse(parsed);
  if (!input.success) throw new WorkbenchCommandArgumentError("unexpectedArgument", "--arguments-json", "--arguments-json must be a JSON object.");
  return input.data;
}

/** `--max-per-hour` as a valid limit, or null when absent. */
function maxPerHourFlag(flags: WorkbenchAgentCommandFlags) {
  const raw = flags.optional("--max-per-hour");
  if (raw === null) return null;
  const parsed = maxPerHour.safeParse(Number(raw));
  if (!parsed.success) {
    throw new WorkbenchCommandArgumentError("unexpectedArgument", "--max-per-hour", "--max-per-hour must be a whole number from 1 to 10000.");
  }
  return parsed.data;
}

/** A JSON round trip turns arbitrary validated input into transportable JSON values. */
function jsonArguments(value: Record<string, unknown>) {
  return JSON.parse(JSON.stringify(value)) as { [key: string]: JsonValue };
}

export const WorkbenchMcpRequestSchema = z.discriminatedUnion("action", [
  z.object({
    action: z.literal("tools"), server: McpServerNameSchema.optional(), query: z.string().trim().max(500).optional(),
    includeDisabled: z.boolean().optional(), ...optionalCaller,
  }).strict(),
  z.object({
    action: z.literal("request"), server: McpServerNameSchema, tool: McpServerToolNameSchema, justification, ...asksUser,
  }).strict(),
  z.object({
    action: z.literal("call"), server: McpServerNameSchema, tool: McpServerToolNameSchema, arguments: toolArguments,
    keep: keepName.optional(), keepOnly: z.boolean().optional(), ...optionalCaller,
  }).strict(),
  z.object({ action: z.literal("connect"), server: McpServerNameSchema, url: McpServerUrlSchema, justification, ...asksUser }).strict(),
  z.object({
    action: z.literal("register"), server: McpServerNameSchema, command: commandLine, global: z.boolean().optional(), justification, ...asksUser,
  }).strict(),
  z.object({ action: z.literal("reload"), server: McpServerNameSchema, ...optionalCaller }).strict(),
  z.object({ action: z.literal("download"), server: McpServerNameSchema, url: link, name: fileName.optional(), ...caller }).strict(),
  z.object({ action: z.literal("authorize"), server: McpServerNameSchema, url: link, justification, ...asksUser }).strict(),
  z.object({ action: z.literal("events"), server: McpServerNameSchema, ...caller }).strict(),
  z.object({
    action: z.literal("subscribe"), server: McpServerNameSchema, event: eventName, arguments: toolArguments, maxPerHour, justification,
    keepAwake: z.boolean().optional(), holdWhilePaused: z.boolean().optional(), filter: eventFilter.optional(),
    deliveryDetails: deliveryDetails.optional(), title: subscriptionTitle, ...asksUser,
  }).strict(),
  z.object({
    action: z.literal("unsubscribe"), ids: subscriptionIds.optional(), server: McpServerNameSchema.optional(), ...caller,
  }).strict(),
  z.object({ action: z.literal("editSubscription"), id: subscriptionId, ...subscriptionEdit, ...caller }).strict().refine(...editsSomething),
]);

const mcpTools = defineWorkbenchAgentCommand({
  words: ["mcp", "tools"],
  usage: "wb mcp tools [--server <name>] [--include-disabled] [-- <query>]",
  description: "List enabled tools from user-added MCP servers, or search them. Without a query, lists every enabled tool; with a query, returns the best matches with their input schemas. includeDisabled adds tools the user has not enabled yet, in a separate section.",
  effects: { readOnly: true, openWorld: true },
  helpGroups: ["mcp"],
  mcpCodeModeEligible: true,
  inputSchema: z.object({
    query: z.string().trim().min(1).max(500).optional().describe("Search terms. Omit to list every tool."),
    server: McpServerNameSchema.optional().describe("Limit to one MCP server by name."),
    includeDisabled: z.boolean().optional().describe("Also list offered tools the user has not enabled."),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(
      preservePowerShellTrailingPaths(args, { boolean: ["--include-disabled"], values: ["--server"] }),
      { boolean: ["--include-disabled"], values: ["--server"], trailing: true },
    );
    const query = flags.trailing.join(" ").trim();
    const server = flags.optional("--server");
    return { ...query ? { query } : {}, ...server ? { server } : {}, ...flags.has("--include-disabled") ? { includeDisabled: true } : {} };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "tools", ...input.query ? { query: input.query } : {}, ...input.server ? { server: input.server } : {},
      ...input.includeDisabled ? { includeDisabled: true } : {}, ...optionalManagedBody(context),
    });
  },
});

const mcpRequest = defineWorkbenchAgentCommand({
  words: ["mcp", "request"],
  usage: `wb mcp request --server <name> --tool <name> --justification <text> ${confirmUsage}`,
  description: "Ask the user to enable one disabled MCP server tool and wait for their answer. Explain why the tool is needed in justification.",
  effects: { readOnly: false },
  helpGroups: ["mcp"],
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  inputSchema: z.object({
    server: McpServerNameSchema.describe("MCP server name, as listed by mcp_tools."),
    tool: McpServerToolNameSchema.describe("Tool name on that server."),
    justification: justification.describe("Why the task needs this tool, shown to the user."),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--server", "--tool", "--justification"], boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
    });
    return {
      server: flags.required("--server"), tool: flags.required("--tool"), justification: flags.required("--justification"),
      ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "request", server: input.server, tool: input.tool, justification: input.justification, ...UserAvailability.body(input),
      ...managedWorkbenchAgentCommandBody(context),
      // A stable key lets a reload restore the same pending request instead of asking twice.
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
    });
  },
});

const mcpCall = defineWorkbenchAgentCommand({
  words: ["mcp", "call"],
  usage: "wb mcp call --server <name> --tool <name> [--arguments-json <json>] [--keep <name> [--keep-only]]",
  description: "Run one enabled tool on a user-added MCP server, or any Workbench tool at its current schema on server wb. Find tools and their input schemas with mcp_tools first. keep saves the result as a JSON file and as `@result:<name>` for chat component props; keepOnly returns only its path and shape.",
  effects: { readOnly: false, openWorld: true },
  // Server wb calls reach their Workbench tool before this definition, so only user-added servers' tools run here.
  guardTarget: input => ({ tool: McpServerToolId.format(input.server, input.tool), input: input.arguments }),
  helpGroups: ["mcp"],
  mcpCodeModeEligible: true,
  inputSchema: z.object({
    server: McpServerNameSchema.describe("MCP server name, as listed by mcp_tools."),
    tool: McpServerToolNameSchema.describe("Tool name on that server."),
    arguments: toolArguments.default({}).describe("Tool input matching its input schema."),
    keep: keepName.optional().describe("Save the result under this name for this thread."),
    keepOnly: z.boolean().optional().describe("With keep, return only the saved file's path and shape, not the result."),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--server", "--tool", "--arguments-json", "--keep"], boolean: ["--keep-only"], leadingDashValues: ["--arguments-json"],
    });
    const keep = flags.optional("--keep");
    return {
      server: flags.required("--server"), tool: flags.required("--tool"), arguments: argumentsFlag(flags) ?? {},
      ...keep !== null ? { keep } : {}, ...flags.has("--keep-only") ? { keepOnly: true } : {},
    };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "call", server: input.server, tool: input.tool, arguments: jsonArguments(input.arguments),
      ...input.keep ? { keep: input.keep } : {}, ...input.keepOnly ? { keepOnly: true } : {}, ...optionalManagedBody(context),
    });
  },
});

const mcpConnect = defineWorkbenchAgentCommand({
  words: ["mcp", "connect"],
  usage: `wb mcp connect --name <name> --url <url> --justification <text> ${confirmUsage}`,
  description: "Ask the user to let this thread use an MCP server you started, by its URL, and wait for their answer. Once approved its tools work with mcp_tools and mcp_call until your turn ends.",
  effects: { readOnly: false, openWorld: true },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  inputSchema: z.object({
    name: McpServerNameSchema.describe("Server name to call it by; must not match an existing server."),
    url: McpServerUrlSchema.describe("The server's streamable-HTTP MCP endpoint, such as http://127.0.0.1:4100/mcp."),
    justification: justification.describe("What the server is for, shown to the user."),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--name", "--url", "--justification"], boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
    });
    return {
      name: flags.required("--name"), url: flags.required("--url"), justification: flags.required("--justification"),
      ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "connect", server: input.name, url: input.url, justification: input.justification, ...UserAvailability.body(input),
      ...managedWorkbenchAgentCommandBody(context),
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
    });
  },
});

const mcpRegister = defineWorkbenchAgentCommand({
  words: ["mcp", "register"],
  usage: `wb mcp register --name <name> --command <command line> [--global] --justification <text> ${confirmUsage}`,
  description: "Ask the user to add a cli MCP server you wrote, by the command line that starts it, and wait for their answer. Once approved it stays like a server the user added, with every tool enabled: mcp_tools and mcp_call reach it now and in later turns.",
  effects: { readOnly: false, openWorld: true },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  inputSchema: z.object({
    name: McpServerNameSchema.describe("Server name to call it by; must not match an existing server."),
    command: commandLine.describe("Command line that starts the stdio server, program first, such as `node tools/mcp.mjs --verbose`; quote arguments containing spaces."),
    global: z.boolean().optional().describe("Offer it in every project, run from the home folder. Omit to add it to this project, run from its folder."),
    justification: justification.describe("What the server is for, shown to the user."),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--name", "--command", "--justification"], boolean: ["--global", CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
    });
    return {
      name: flags.required("--name"), command: flags.required("--command"), justification: flags.required("--justification"),
      ...flags.has("--global") ? { global: true } : {}, ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "register", server: input.name, command: input.command, justification: input.justification,
      ...input.global ? { global: true } : {},
      ...UserAvailability.body(input),
      ...managedWorkbenchAgentCommandBody(context),
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
    });
  },
});

const mcpReload = defineWorkbenchAgentCommand({
  words: ["mcp", "reload"],
  usage: "wb mcp reload --server <name>",
  description: "Restart a Workbench-run MCP server, such as a cli server after its script changed: its process stops and starts again on its next use. Remote servers reconnect.",
  effects: { readOnly: false },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  inputSchema: z.object({ server: McpServerNameSchema.describe("MCP server name, as listed by mcp_tools.") }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--server"] });
    return { server: flags.required("--server") };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", { action: "reload", server: input.server, ...optionalManagedBody(context) });
  },
});

const mcpAuthorize = defineWorkbenchAgentCommand({
  words: ["mcp", "authorize"],
  usage: `wb mcp authorize --server <name> --url <link> --justification <text> ${confirmUsage}`,
  description: "Ask the user to open a link an MCP server sent in an mcp_call reply, such as its sign-in page, and wait until they say they finished or declined. Pass the link exactly as the server returned it.",
  effects: { readOnly: false, openWorld: true },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  inputSchema: z.object({
    server: McpServerNameSchema.describe("MCP server name whose reply contained the link."),
    url: link.describe("The link exactly as the server returned it."),
    justification: justification.describe("What the user is opening it for, shown to the user."),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--server", "--url", "--justification"], boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
    });
    return {
      server: flags.required("--server"), url: flags.required("--url"), justification: flags.required("--justification"),
      ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "authorize", server: input.server, url: input.url, justification: input.justification, ...UserAvailability.body(input),
      ...managedWorkbenchAgentCommandBody(context),
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
    });
  },
});

const mcpDownload = defineWorkbenchAgentCommand({
  words: ["mcp", "download"],
  usage: "wb mcp download --server <name> --url <link> [--name <file name>]",
  description: "Download a file link an MCP server sent in an mcp_call reply, such as an export URL, and print the local path it was saved to; the file is deleted when this thread settles. Pass the link exactly as the server returned it; name sets the saved file name.",
  effects: { readOnly: true, openWorld: true },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  inputSchema: z.object({
    server: McpServerNameSchema.describe("MCP server name whose reply contained the link."),
    url: link.describe("The link exactly as the server returned it."),
    name: fileName.optional().describe("File name to save as, such as the document title the server reported."),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--server", "--url", "--name"] });
    const name = flags.optional("--name");
    return { server: flags.required("--server"), url: flags.required("--url"), ...name ? { name } : {} };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "download", server: input.server, url: input.url, ...input.name ? { name: input.name } : {},
      ...managedWorkbenchAgentCommandBody(context),
    });
  },
});

const mcpEvents = defineWorkbenchAgentCommand({
  words: ["mcp", "events"],
  usage: "wb mcp events --server <name>",
  description: "List the MCP events a user-added server, or Workbench itself as server wb, offers, with each one's delivery modes and argument schema, which ones are always allowed, and this thread's subscriptions to that server.",
  effects: { readOnly: true, openWorld: true },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  inputSchema: z.object({ server: McpServerNameSchema.describe("MCP server name, as listed by mcp_tools.") }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--server"] });
    return { server: flags.required("--server") };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", { action: "events", server: input.server, ...managedWorkbenchAgentCommandBody(context) });
  },
});

const mcpSubscribe = defineWorkbenchAgentCommand({
  words: ["mcp", "subscribe"],
  usage: `wb mcp subscribe --server <name> --event <name> --title <text> [--arguments-json <json>] [--max-per-hour <n>] [--keep-awake] [--hold-while-paused] [--filter <command>] [--delivery-details <text>] --justification <text> ${confirmUsage}`,
  description: "Subscribe this thread to one MCP event a user-added server, or Workbench itself as server wb, offers, asking the user first unless they always allow it, and wait for their answer. Each batch of events then starts or steers this thread as an untrusted message, until mcp_unsubscribe, the thread settles, the event ends itself, or more than maxPerHour events arrive in an hour, which removes the subscription.",
  effects: { readOnly: false, openWorld: true },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  inputSchema: z.object({
    server: McpServerNameSchema.describe("MCP server name, as listed by mcp_tools."),
    event: eventName.describe("Event name, as listed by mcp_events."),
    title: subscriptionTitle.describe("Short action title the user sees for it, such as \"Hourly status report\"; subscribing again replaces it."),
    arguments: toolArguments.default({}).describe("Subscription arguments matching the event's argument schema, such as a channel to watch."),
    maxPerHour: maxPerHour.default(DEFAULT_MAX_EVENTS_PER_HOUR)
      .describe("Most events an hour this subscription may deliver; set it from how often the event should fire."),
    keepAwake: z.boolean().default(false)
      .describe("Keep the daemon awake for these events; otherwise they wait for its next wake, and a server that cannot replay loses them."),
    holdWhilePaused: z.boolean().default(false)
      .describe("Keep events arriving while the user has it paused and deliver them on resume; otherwise they drop. Set it when missing an event matters."),
    filter: eventFilter.optional()
      .describe("Shell command run as this thread on each batch, which WB_EVENTS_FILE names as JSON: exit 0 sleeps through the batch, reported at your next input; anything else wakes you with its output."),
    deliveryDetails: deliveryDetails.optional()
      .describe("Your own text delivered with each batch, such as what to do when it fires; mcp_edit_subscription changes it. Subscribing again without it keeps it."),
    justification: justification.describe("What the subscription is for, shown to the user."),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--server", "--event", "--title", "--arguments-json", "--max-per-hour", "--filter", "--delivery-details", "--justification"],
      boolean: ["--keep-awake", "--hold-while-paused", CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
      leadingDashValues: ["--arguments-json"],
    });
    const limit = maxPerHourFlag(flags);
    const filter = flags.optional("--filter");
    const details = flags.optional("--delivery-details");
    return {
      server: flags.required("--server"), event: flags.required("--event"), title: flags.required("--title"), arguments: argumentsFlag(flags) ?? {},
      maxPerHour: limit ?? DEFAULT_MAX_EVENTS_PER_HOUR, keepAwake: flags.has("--keep-awake"), holdWhilePaused: flags.has("--hold-while-paused"),
      ...filter === null ? {} : { filter }, ...details === null ? {} : { deliveryDetails: details },
      justification: flags.required("--justification"), ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "subscribe", server: input.server, event: input.event, title: input.title, arguments: jsonArguments(input.arguments),
      maxPerHour: input.maxPerHour, keepAwake: input.keepAwake, holdWhilePaused: input.holdWhilePaused, ...input.filter ? { filter: input.filter } : {},
      ...input.deliveryDetails ? { deliveryDetails: input.deliveryDetails } : {}, justification: input.justification,
      ...UserAvailability.body(input),
      ...managedWorkbenchAgentCommandBody(context),
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
    });
  },
});

const mcpUnsubscribe = defineWorkbenchAgentCommand({
  words: ["mcp", "unsubscribe"],
  usage: "wb mcp unsubscribe (--id <id>... | --server <name>)",
  description: "Remove this thread's MCP event subscriptions: these ids, or every one to a server.",
  effects: { readOnly: false },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  inputSchema: z.object({
    ids: subscriptionIds.optional().describe("Subscription ids, as mcp_subscribe and mcp_events print them."),
    server: McpServerNameSchema.optional().describe("Instead of ids, every subscription to this server."),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--server"], repeatable: ["--id"] });
    const ids = flags.repeated("--id");
    const server = flags.optional("--server");
    if ((ids.length > 0) === (server !== null)) {
      throw new WorkbenchCommandArgumentError("unexpectedArgument", "--id", "Give --id one or more times, or --server.");
    }
    return ids.length ? { ids } : { server: server! };
  },
  buildRequest(input, context) {
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "unsubscribe", ...input.ids ? { ids: input.ids } : {}, ...input.server ? { server: input.server } : {},
      ...managedWorkbenchAgentCommandBody(context),
    });
  },
});

const mcpEditSubscription = defineWorkbenchAgentCommand({
  words: ["mcp", "edit", "subscription"],
  usage: "wb mcp edit subscription --id <id> [--title <text>] [--delivery-details <text>] [--arguments-json <json>] [--max-per-hour <n>] [--keep-awake | --no-keep-awake] [--hold-while-paused | --drop-while-paused] [--filter <command>]",
  description: "Change one of this thread's MCP event subscriptions in place, keeping its id and whatever is not given; the user is not asked.",
  effects: { readOnly: false, openWorld: true },
  helpGroups: ["mcp"],
  mcpDeferred: true,
  mcpCodeModeEligible: true,
  inputSchema: z.object({
    id: subscriptionId.describe("Subscription id, as mcp_subscribe and mcp_events print it."),
    ...subscriptionEdit,
  }).strict().refine(...editsSomething),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--id", "--title", "--delivery-details", "--arguments-json", "--max-per-hour", "--filter"],
      boolean: ["--keep-awake", "--no-keep-awake", "--hold-while-paused", "--drop-while-paused"],
      leadingDashValues: ["--arguments-json"],
    });
    const title = flags.optional("--title");
    const details = flags.optional("--delivery-details");
    const filter = flags.optional("--filter");
    const given = argumentsFlag(flags);
    const limit = maxPerHourFlag(flags);
    if (flags.has("--keep-awake") && flags.has("--no-keep-awake")) {
      throw new WorkbenchCommandArgumentError("unexpectedArgument", "--no-keep-awake", "Give --keep-awake or --no-keep-awake, not both.");
    }
    if (flags.has("--hold-while-paused") && flags.has("--drop-while-paused")) {
      throw new WorkbenchCommandArgumentError("unexpectedArgument", "--drop-while-paused", "Give --hold-while-paused or --drop-while-paused, not both.");
    }
    return {
      id: flags.required("--id"),
      ...title === null ? {} : { title }, ...details === null ? {} : { deliveryDetails: details }, ...filter === null ? {} : { filter },
      ...given === null ? {} : { arguments: given },...limit === null ? {} : { maxPerHour: limit },
      ...flags.has("--keep-awake") ? { keepAwake: true } : flags.has("--no-keep-awake") ? { keepAwake: false } : {},
      ...flags.has("--hold-while-paused") ? { holdWhilePaused: true } : flags.has("--drop-while-paused") ? { holdWhilePaused: false } : {},
    };
  },
  buildRequest(input, context) {
    const { arguments: args, ...rest } = input;
    return postWorkbenchAgentCommand("/internal/mcp", {
      action: "editSubscription", ...rest, ...args ? { arguments: jsonArguments(args) } : {}, ...managedWorkbenchAgentCommandBody(context),
    }, "tool-result");
  },
});

export const WORKBENCH_MCP_COMMANDS = [
  mcpTools, mcpRequest, mcpCall, mcpAuthorize, mcpDownload, mcpConnect, mcpRegister, mcpReload, mcpEvents, mcpSubscribe, mcpUnsubscribe,
  mcpEditSubscription,
] as const;
