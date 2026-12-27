/*
 * Exports:
 * - WORKBENCH_SUBAGENT_COMMANDS: typed subagent lifecycle, wait, shell policy and queue command definitions shared by CLI and MCP.
 */
import { z } from "workbench-shared/schema";
import {
  CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG, ConfirmBlockUntilUserAvailabilityField, UserAvailability,
} from "workbench-shared/workbench/thread/user-availability";
import { AGENT_NAME_CLASH_RULE, AGENT_NAME_RULE, ChoosableAgentNameSchema } from "workbench-shared/workbench/thread/agent-name";

import {
  WorkbenchSubagentDequeueInputSchema,
  WorkbenchSubagentQueueInputSchema,
} from "../subagent/subagent-queue-contract";
import { WORKBENCH_TOOL_REFERENCE_INPUT_DESCRIPTION } from "../instructions/tool-reference-markup";
import { MessageTemplateFields, parseMessageTemplateFlags, refineMessageTemplateInput } from "../messages/message-template";
import { SUBAGENT_SHELL_POLICY_MAX_RULES, SubagentShellRuleInputSchema } from "../subagent/subagent-shell-policy";
import { WorkbenchAgentCommandFlags, WorkbenchCommandArgumentError } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const requiredText = z.string().trim().min(1);
/** A stuck child must not hold its parent asleep for hours: the parent rechecks at least this often. */
const SUBAGENT_WAIT_MAX_YIELD_MS = 30 * 60_000;
const targetFields = {
  names: z.array(requiredText).optional(),
  threadIds: z.array(requiredText).optional(),
};
function refineTargets({ names = [], threadIds = [] }: { names?: string[]; threadIds?: string[] }, context: z.RefinementCtx) {
  if (!names.length && !threadIds.length) context.addIssue({ code: "custom", message: "At least one name or thread ID target is required." });
  if (new Set(threadIds).size !== threadIds.length) context.addIssue({ code: "custom", message: "Thread ID targets must be unique." });
  if (new Set(names.map((name) => name.toLocaleLowerCase())).size !== names.length) {
    context.addIssue({ code: "custom", message: "Name targets must be unique ignoring case." });
  }
}

function requireCallerThreadId(callerThreadId: string | null) {
  if (!callerThreadId) throw new Error("A managed Workbench thread identity is required.");
  return callerThreadId;
}

function targetsBody(input: { names?: string[]; threadIds?: string[] }) {
  return {
    ...(input.names?.length ? { names: input.names } : {}),
    ...(input.threadIds?.length ? { threadIds: input.threadIds } : {}),
  };
}

const list = defineWorkbenchAgentCommand({
  description: "List unsettled direct children, or settled history.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["subagent"],
  words: ["subagent", "list"],
  usage: "wb subagent list [--settled [--cursor <cursor>] [--limit <1-20>]]",
  inputSchema: z.object({
    cursor: requiredText.optional(),
    limit: z.number().int().min(1).max(20).optional(),
    settled: z.boolean().default(false),
  }).strict().superRefine(({ cursor, limit, settled }, context) => {
    if (!settled && (cursor || limit !== undefined)) context.addIssue({ code: "custom", message: "cursor and limit require settled history." });
  }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--settled"], values: ["--cursor", "--limit"] });
    const limit = flags.optionalNonNegativeInteger("--limit");
    return {
      cursor: flags.optional("--cursor") ?? undefined,
      limit: limit ?? undefined,
      settled: flags.has("--settled"),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "list",
      callerThreadId: requireCallerThreadId(callerThreadId),
      cwd,
      settled: input.settled,
      ...(input.cursor ? { cursor: input.cursor } : {}),
      ...(input.limit !== undefined ? { limit: input.limit } : {}),
    }, "subagent-list");
  },
});

const folder = requiredText.describe("`<host>[:<folder>]`: another folder of this or another project, on this or another daemon; other projects need `<folder>`. Needs the user's approval, except submodule folders inside this thread's project.");

const profiles = defineWorkbenchAgentCommand({
  description: "List the subagent profiles available to this thread, or to another folder's daemon with folder, with what each shown profile's quota has left against an even pace.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["subagent"],
  words: ["subagent", "profiles"],
  usage: "wb subagent profiles [--all] [--folder <host>[:<folder>]]",
  inputSchema: z.object({
    all: z.boolean().default(false).describe("Also list the user's own profiles."),
    folder: folder.optional(),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--all"], values: ["--folder"] });
    return { all: flags.has("--all"), folder: flags.optional("--folder") ?? undefined };
  },
  buildRequest(input, { callerThreadId, cwd, workbenchOrigin }) {
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "profiles", callerThreadId: requireCallerThreadId(callerThreadId), cwd,
      ...(input.all ? { all: true } : {}),
      ...(input.folder ? { folder: input.folder } : {}),
      ...(workbenchOrigin ? { workbenchOrigin } : {}),
    }, "tool-result");
  },
});

const create = defineWorkbenchAgentCommand({
  description: "Create and start a direct child, then print its thread ID. folder places it in another folder or project; use that folder's profiles.",
  helpGroups: ["subagent"],
  mcpWorkdir: true,
  words: ["subagent", "create"],
  usage: "wb subagent create --profile <profile-id> --name <name> --title <title> (--message <message> | --message-file <file> [--arg <key>=<value>]...) "
    + "--user-visible-simple-version <text> [--folder <host>[:<folder>]]",
  inputSchema: z.object({
    folder: folder.optional(),
    message: requiredText.describe(WORKBENCH_TOOL_REFERENCE_INPUT_DESCRIPTION).optional(),
    ...MessageTemplateFields,
    name: ChoosableAgentNameSchema.describe(`A person-like name, not ${AGENT_NAME_CLASH_RULE} among your subagents: ${AGENT_NAME_RULE}.`),
    profileId: requiredText,
    title: requiredText,
    userVisibleSimpleVersion: requiredText.describe("One or two plain sentences summarising the task for the user, without technical detail."),
  }).strict().superRefine(refineMessageTemplateInput),
  templateInput: "message",
  toolReferenceInput: ["message"],
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      values: ["--profile", "--name", "--title", "--message", "--message-file", "--user-visible-simple-version", "--folder"],
      repeatable: ["--arg"],
    });
    return {
      folder: flags.optional("--folder") ?? undefined,
      ...parseMessageTemplateFlags(flags),
      name: flags.required("--name"),
      profileId: flags.required("--profile"),
      title: flags.required("--title"),
      userVisibleSimpleVersion: flags.required("--user-visible-simple-version"),
    };
  },
  buildRequest(input, { callerThreadId, cwd, workbenchOrigin }) {
    const { folder: target, messageFile, messageArgs: _args, ...rest } = input;
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "create", callerThreadId: requireCallerThreadId(callerThreadId), cwd, ...rest,
      ...(messageFile ? { template: true } : {}),
      ...(target ? { folder: target } : {}),
      ...(workbenchOrigin ? { workbenchOrigin } : {}),
    }, "subagent-create");
  },
});

const wait = defineWorkbenchAgentCommand({
  description: "Wait until a selected child needs attention, waits for Git claims, or ends its turn, or a selected task slice resolves; return normally when the yield time elapses without stopping children.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["subagent"],
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  mcpSteerInterruptible: true,
  mcpWaitsFor: () => "subagents",
  mcpWaitTimeout: false,
  words: ["subagent", "wait"],
  usage: "wb subagent wait (--id <id> | --name <name> | --slice <slice-id>) [...] --yield-ms <milliseconds>",
  inputSchema: z.object({
    ...targetFields,
    sliceIds: z.array(z.uuid()).optional().describe("Task slices this thread handed to the user, as `task slice` printed them."),
    yield_ms: z.number().int().positive().max(SUBAGENT_WAIT_MAX_YIELD_MS).describe("Return after this many milliseconds if no child is ready; children keep working. Inspect progress or call again."),
  }).strict().superRefine(({ sliceIds = [], ...targets }, context) => {
    if (new Set(sliceIds).size !== sliceIds.length) context.addIssue({ code: "custom", message: "Slice targets must be unique." });
    if (!sliceIds.length || targets.names?.length || targets.threadIds?.length) refineTargets(targets, context);
  }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { repeatable: ["--id", "--name", "--slice"], values: ["--yield-ms"] });
    flags.required("--yield-ms");
    return {
      names: flags.repeated("--name"), threadIds: flags.repeated("--id"), sliceIds: flags.repeated("--slice"),
      yield_ms: flags.optionalNonNegativeInteger("--yield-ms")!,
    };
  },
  buildRequest(input, { callerThreadId, cwd, workbenchOrigin }) {
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "wait", callerThreadId: requireCallerThreadId(callerThreadId), cwd, ...targetsBody(input),
      ...(input.sliceIds?.length ? { sliceIds: input.sliceIds } : {}),
      yieldUntil: Date.now() + input.yield_ms,
      ...(workbenchOrigin ? { workbenchOrigin } : {}),
    }, "subagent-wait");
  },
});

const stop = defineWorkbenchAgentCommand({
  description: "Stop one or more direct child threads, with their working or listening subagents; their MCP events wait until they resume.",
  effects: { destructive: true },
  helpGroups: ["subagent"],
  words: ["subagent", "stop"],
  usage: "wb subagent stop (--id <id> | --name <name>) [...] [--settle]",
  inputSchema: z.object({
    ...targetFields,
    settle: z.boolean().default(false).describe("Then settle each stopped child, reporting each outcome."),
  }).strict().superRefine(refineTargets),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--settle"], repeatable: ["--id", "--name"] });
    return { names: flags.repeated("--name"), threadIds: flags.repeated("--id"), settle: flags.has("--settle") };
  },
  buildRequest(input, { callerThreadId, cwd, workbenchOrigin }) {
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "stop", callerThreadId: requireCallerThreadId(callerThreadId), cwd, ...targetsBody(input),
      ...(input.settle ? { settle: true } : {}),
      ...(workbenchOrigin ? { workbenchOrigin } : {}),
    }, input.settle ? "subagent-settle" : "native");
  },
});

const settle = defineWorkbenchAgentCommand({
  description: "Settle one or more completed or stopped direct children, first stopping any waiting for your message, reporting each outcome and how many children each profile still has working. handover first moves each child's Git claims, saved stash and todos to you.",
  helpGroups: ["subagent"],
  words: ["subagent", "settle"],
  usage: "wb subagent settle (--id <id> | --name <name>) [...] [--handover]",
  inputSchema: z.object({
    ...targetFields,
    handover: z.boolean().default(false).describe("Adopt each child's Git claims and saved stash and move its todos to you before settling."),
  }).strict().superRefine(refineTargets),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--handover"], repeatable: ["--id", "--name"] });
    return { names: flags.repeated("--name"), threadIds: flags.repeated("--id"), handover: flags.has("--handover") };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "settle", callerThreadId: requireCallerThreadId(callerThreadId), cwd, ...targetsBody(input),
      ...(input.handover ? { handover: true } : {}),
    }, "subagent-settle");
  },
});

const forward = defineWorkbenchAgentCommand({
  description: "Forward direct children to the user, or take them back: forwarded children list under you in the user's sidebar and work with the user directly; you may only message them, settle them once done, and take them back.",
  helpGroups: ["subagent"],
  words: ["subagent", "forward"],
  usage: "wb subagent forward (--id <id> | --name <name>) [...] (--on | --off [--confirm-adopt-children])",
  inputSchema: z.object({
    ...targetFields,
    forwarded: z.boolean().describe("true forwards them to the user; false takes them back."),
    confirm_adopt_children: z.literal(true).optional()
      .describe("Taking back a child with its own subagents moves them to you; set only after a call was refused for that."),
  }).strict().superRefine(refineTargets).superRefine((input, context) => {
    if (input.confirm_adopt_children && input.forwarded) context.addIssue({ code: "custom", message: "confirm_adopt_children needs forwarded false." });
  }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: ["--on", "--off", "--confirm-adopt-children"], repeatable: ["--id", "--name"] });
    if (flags.has("--on") === flags.has("--off")) throw new Error("Pass exactly one of --on or --off.");
    return {
      names: flags.repeated("--name"), threadIds: flags.repeated("--id"), forwarded: flags.has("--on"),
      ...(flags.has("--confirm-adopt-children") ? { confirm_adopt_children: true as const } : {}),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "forward", callerThreadId: requireCallerThreadId(callerThreadId), cwd, ...targetsBody(input), forwarded: input.forwarded,
      ...(input.confirm_adopt_children ? { confirmAdoptChildren: true } : {}),
    });
  },
});

const approval = defineWorkbenchAgentCommand({
  description: "Answer one direct child's pending approval or permission request (outside-sandbox, MCP or network): forward it to the user on this thread and wait for their decision, or deny it.",
  helpGroups: ["subagent"],
  words: ["subagent", "approval"],
  usage: `wb subagent approval (--id <id> | --name <name>) (--forward [--justification <text>] [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}] | --deny [--feedback <text>])`,
  inputSchema: z.object({
    name: requiredText.optional(),
    threadId: requiredText.optional(),
    decision: z.enum(["forward", "deny"]),
    justification: requiredText.optional().describe("Forward only: replaces the child's reason; otherwise the user sees `<name>: <its reason>`."),
    feedback: requiredText.optional().describe("Deny only: told to the child."),
    ...ConfirmBlockUntilUserAvailabilityField,
  }).strict().superRefine((input, context) => {
    if (Boolean(input.name) === Boolean(input.threadId)) context.addIssue({ code: "custom", message: "Name exactly one subagent by name or thread ID." });
    if (input.justification && input.decision !== "forward") context.addIssue({ code: "custom", message: "justification needs forward." });
    if (input.feedback && input.decision !== "deny") context.addIssue({ code: "custom", message: "feedback needs deny." });
    if (input.confirm_block_until_user_availability && input.decision !== "forward") {
      context.addIssue({ code: "custom", message: "confirm_block_until_user_availability needs forward." });
    }
  }),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: ["--forward", "--deny", CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], values: ["--id", "--name", "--justification", "--feedback"],
    });
    if (flags.has("--forward") === flags.has("--deny")) {
      throw new WorkbenchCommandArgumentError("missingArgument", "--forward | --deny", "Choose exactly one of --forward or --deny.");
    }
    return {
      name: flags.optional("--name") ?? undefined,
      threadId: flags.optional("--id") ?? undefined,
      decision: flags.has("--forward") ? "forward" as const : "deny" as const,
      justification: flags.optional("--justification") ?? undefined,
      feedback: flags.optional("--feedback") ?? undefined,
      ...UserAvailability.cliInput(flags),
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "approval", callerThreadId: requireCallerThreadId(callerThreadId), cwd,
      ...targetsBody({ names: input.name ? [input.name] : [], threadIds: input.threadId ? [input.threadId] : [] }),
      decision: input.decision,
      ...(input.justification ? { justification: input.justification } : {}),
      ...(input.feedback ? { feedback: input.feedback } : {}),
      ...UserAvailability.body(input),
    });
  },
});

const shellPolicy = defineWorkbenchAgentCommand({
  description: "Show, replace or clear (rules: []) the shell policy capping how long your children's commands and rg searches run; patterns see an rg search as `wb rg -- <args>`. Your own are never capped. The most specific matching rule caps each command: profile and pattern, then pattern, then profile, then the rule with neither. A child's own timeout_ms can only shorten its cap. Applies to current and future children.",
  helpGroups: ["subagent"],
  mcpDeferred: true,
  words: ["subagent", "shell", "policy"],
  usage: "wb subagent shell policy [--rules-json <json-array>]",
  inputSchema: z.object({
    rules: z.array(SubagentShellRuleInputSchema).max(SUBAGENT_SHELL_POLICY_MAX_RULES).optional().describe("Replaces the whole policy; omit to show it."),
  }).strict(),
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--rules-json"] });
    const rules = flags.optional("--rules-json");
    if (rules === null) return {};
    let parsed: unknown;
    try {
      parsed = JSON.parse(rules);
    } catch {
      throw new WorkbenchCommandArgumentError("unexpectedArgument", "--rules-json", "--rules-json must be a JSON array of rules.");
    }
    return { rules: z.array(SubagentShellRuleInputSchema).parse(parsed) };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/subagents", {
      action: "shellPolicy", callerThreadId: requireCallerThreadId(callerThreadId), cwd,
      ...(input.rules ? { rules: input.rules } : {}),
    });
  },
});

/** Split the leading `<queue>` operand from the flag grammar. */
function splitQueueOperand(args: string[]) {
  const [queue, ...rest] = args;
  if (!queue || queue.startsWith("-")) throw new WorkbenchCommandArgumentError("missingArgument", "<queue>", "A queue name operand is required first.");
  return { queue, rest };
}

const queue = defineWorkbenchAgentCommand({
  description: "Parent-declared turn queue for contended work. With description: join (or resume/move when queued) and long-wait until you hold it; hold lasts until subagent_dequeue. Without: show queue info (a parent call declares the queue). after/before place relative to a member or \"parent\"; parent-only name moves that member. Workbench Long Wait; steers interrupt it but keep your place.",
  helpGroups: ["subagent"],
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  mcpSteerInterruptible: true,
  words: ["subagent", "queue"],
  usage: "wb subagent queue <queue> [--description <work>] [--after <member> | --before <member>] [--name <member>]",
  inputSchema: WorkbenchSubagentQueueInputSchema,
  parseCliArgs(args) {
    const { queue, rest } = splitQueueOperand(args);
    const flags = new WorkbenchAgentCommandFlags(rest, { values: ["--description", "--after", "--before", "--name"] });
    return {
      queue,
      after: flags.optional("--after") ?? undefined,
      before: flags.optional("--before") ?? undefined,
      description: flags.optional("--description") ?? undefined,
      name: flags.optional("--name") ?? undefined,
    };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/subagent-queue", {
      action: "queue", callerThreadId: requireCallerThreadId(callerThreadId), cwd, ...input,
    });
  },
});

const dequeue = defineWorkbenchAgentCommand({
  description: "Leave a subagent queue, handing your hold to the next member. Parent-only name removes that member instead.",
  helpGroups: ["subagent"],
  words: ["subagent", "dequeue"],
  usage: "wb subagent dequeue <queue> [--name <member>]",
  inputSchema: WorkbenchSubagentDequeueInputSchema,
  parseCliArgs(args) {
    const { queue, rest } = splitQueueOperand(args);
    const flags = new WorkbenchAgentCommandFlags(rest, { values: ["--name"] });
    return { queue, name: flags.optional("--name") ?? undefined };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/subagent-queue", {
      action: "dequeue", callerThreadId: requireCallerThreadId(callerThreadId), cwd, ...input,
    });
  },
});

export const WORKBENCH_SUBAGENT_COMMANDS = [list, profiles, create, wait, stop, settle, forward, approval, shellPolicy, queue, dequeue] as const;
