/*
 * Exports:
 * - WORKBENCH_USER_FILE_MESSAGE_PATH: the route answering a rendered user file message.
 * - WORKBENCH_MESSAGE_COMMANDS: attributed message sending (text or template), sender-filtered long waits, and Markdown files shown to the user.
 */
import { z } from "workbench-shared/schema";
import { randomUUID } from "node:crypto";
import { WorkbenchMessageWaitTargetsSchema } from "workbench-shared/workbench/thread/thread-message";
import { WORKBENCH_TOOL_REFERENCE_INPUT_DESCRIPTION } from "../instructions/tool-reference-markup";
import { MessageTemplateFields, parseMessageTemplateFlags, refineMessageTemplateInput } from "../messages/message-template";

import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import {
  defineWorkbenchAgentCommand,
  postWorkbenchAgentCommand,
} from "./workbench-agent-command-definition";

export const WORKBENCH_USER_FILE_MESSAGE_PATH = "/internal/user-file-message";

const requiredText = z.string().trim().min(1);
const messageInputSchema = z.object({
  message: requiredText.describe(WORKBENCH_TOOL_REFERENCE_INPUT_DESCRIPTION).optional(),
  ...MessageTemplateFields,
  name: requiredText.optional(),
  parent: z.boolean().optional(),
  threadId: requiredText.optional(),
  userVisibleSimpleVersion: requiredText.describe("One or two plain sentences summarising the message for the user, without technical detail."),
}).strict().superRefine((input, context) => {
  if ([Boolean(input.name), Boolean(input.parent), Boolean(input.threadId)].filter(Boolean).length !== 1) {
    context.addIssue({ code: "custom", message: "Exactly one of name, parent, or threadId is required." });
  }
  refineMessageTemplateInput(input, context);
});

const userFileInputSchema = z.object({
  messageFile: MessageTemplateFields.messageFile.unwrap(),
  messageArgs: MessageTemplateFields.messageArgs,
}).strict();
/** The input after its template rendered into `markdown`. */
const RenderedUserFileSchema = z.object({ markdown: z.string() }).passthrough();

function requireCallerThreadId(callerThreadId: string | null) {
  if (!callerThreadId) throw new Error("A managed Workbench thread identity is required.");
  return callerThreadId;
}

/** Set once any template rendered; schemas require the text or its template. */
function renderedText(value: string | undefined) {
  if (!value) throw new Error("The message text is missing.");
  return value;
}

const message = defineWorkbenchAgentCommand({
  description: "Message one Workbench thread, steering an active turn or starting an idle one. A user's thread that is stopped or due for compaction holds it for the user's next turn instead, returning held. A compacting thread queues it until compaction ends, returning queued.",
  helpGroups: ["message"],
  words: ["message", "agent"],
  usage: "wb message agent (--thread <id> | --name <name> | --parent) (--message <message> | --message-file <file> [--arg <key>=<value>]...) "
    + "--user-visible-simple-version <text>",
  inputSchema: messageInputSchema,
  templateInput: "message",
  toolReferenceInput: ["message"],
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: ["--parent"],
      values: ["--thread", "--name", "--message", "--message-file", "--user-visible-simple-version"],
      repeatable: ["--arg"],
    });
    return {
      ...parseMessageTemplateFlags(flags),
      name: flags.optional("--name") ?? undefined,
      parent: flags.has("--parent") || undefined,
      threadId: flags.optional("--thread") ?? undefined,
      userVisibleSimpleVersion: flags.required("--user-visible-simple-version"),
    };
  },
  buildRequest(input, { callerThreadId, cwd, workbenchOrigin }) {
    return postWorkbenchAgentCommand("/api/message", {
      callerThreadId: requireCallerThreadId(callerThreadId),
      cwd,
      message: renderedText(input.message),
      ...(input.messageFile ? { template: true } : {}),
      ...(input.name ? { name: input.name } : {}),
      ...(input.parent ? { parent: true } : {}),
      ...(input.threadId ? { threadId: input.threadId } : {}),
      userVisibleSimpleVersion: input.userVisibleSimpleVersion,
      ...(workbenchOrigin ? { workbenchOrigin } : {}),
    });
  },
});

const wait = defineWorkbenchAgentCommand({
  description: "Wait for the first new message from any selected thread ID or subagent name. Workbench Long Wait; user steers interrupt it.",
  effects: { idempotent: true, readOnly: true },
  helpGroups: ["message"],
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  mcpSteerInterruptible: true,
  words: ["message", "wait"],
  usage: "wb message wait (--thread <id> | --name <name>) [...]",
  inputSchema: WorkbenchMessageWaitTargetsSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { repeatable: ["--thread", "--name"] });
    return { names: flags.repeated("--name"), threadIds: flags.repeated("--thread") };
  },
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/message/wait", {
      callerThreadId: requireCallerThreadId(callerThreadId),
      cwd,
      waitId: randomUUID(),
      ...(input.names?.length ? { names: input.names } : {}),
      ...(input.threadIds?.length ? { threadIds: input.threadIds } : {}),
    });
  },
});

const userFile = defineWorkbenchAgentCommand({
  description: "Show the user a Markdown file rendered as your message, word for word, without it entering your context; the result only confirms delivery.",
  helpGroups: ["message"],
  mcpDeferred: true,
  words: ["message", "user", "file"],
  usage: "wb message user file --message-file <file> [--arg <key>=<value>]...",
  inputSchema: userFileInputSchema,
  templateInput: "markdown",
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--message-file"], repeatable: ["--arg"] });
    const { messageFile, messageArgs } = parseMessageTemplateFlags(flags);
    return { messageFile: messageFile ?? flags.required("--message-file"), ...(messageArgs ? { messageArgs } : {}) };
  },
  buildRequest(input) {
    const { markdown } = RenderedUserFileSchema.parse(input);
    return postWorkbenchAgentCommand(WORKBENCH_USER_FILE_MESSAGE_PATH, { markdown }, "tool-result");
  },
});

export const WORKBENCH_MESSAGE_COMMANDS = [message, wait, userFile] as const;
