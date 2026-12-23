/*
 * Exports:
 * - WORKBENCH_ACT_COMMANDS: `act` definitions a personal agent uses to act for the user on this daemon's threads, shared by CLI and MCP.
 */
import { z } from "workbench-shared/schema";
import { DELEGATED_MANAGE_OPERATIONS as MANAGE_OPERATIONS } from "workbench-shared/workbench/thread/thread-grants";
import {
  CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG, ConfirmBlockUntilUserAvailabilityField, UserAvailability,
} from "workbench-shared/workbench/thread/user-availability";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const requiredText = z.string().trim().min(1);
const ASKS = "Asks you unless this thread holds that action's grant.";

function caller(callerThreadId: string | null) {
  if (!callerThreadId) throw new Error("A managed Workbench thread identity is required.");
  return callerThreadId;
}

/** One action's command: its input names the action's fields; the request wraps them as `{ action, ...input }`, which the daemon validates. */
function act(options: {
  word: string; description: string; usage: string; input: z.ZodRawShape;
  parse(flags: WorkbenchAgentCommandFlags): Record<string, unknown>;
  flags: ConstructorParameters<typeof WorkbenchAgentCommandFlags>[1];
}) {
  const inputSchema = z.object({ ...options.input, ...ConfirmBlockUntilUserAvailabilityField }).strict();
  return defineWorkbenchAgentCommand({
    description: `${options.description} ${ASKS}`,
    helpGroups: ["thread"],
    mcpDeferred: true,
    words: ["act", options.word],
    usage: `${options.usage} [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
    inputSchema,
    parseCliArgs(args) {
      const flags = new WorkbenchAgentCommandFlags(args, {
        ...options.flags, boolean: [...options.flags?.boolean ?? [], CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG],
      });
      return inputSchema.parse({ ...options.parse(flags), ...UserAvailability.cliInput(flags) });
    },
    buildRequest(input, { callerThreadId, cwd }) {
      const { confirm_block_until_user_availability: confirmed, ...request } = input as z.infer<typeof inputSchema>;
      return postWorkbenchAgentCommand("/api/act", {
        callerThreadId: caller(callerThreadId), cwd, request: { action: options.word, ...request },
        ...UserAvailability.body({ confirm_block_until_user_availability: confirmed }),
      });
    },
  });
}

const answer = act({
  word: "answer", description: "Answer a thread's waiting or background questionnaire for the user, by request key from thread_show.",
  usage: "wb act answer --thread <id> --request <key> --answers-json <json>",
  input: { threadId: requiredText, requestKey: requiredText, answers: z.record(z.string(), z.array(z.string()).max(32)) },
  flags: { values: ["--thread", "--request", "--answers-json"] },
  parse: flags => ({
    threadId: flags.required("--thread"), requestKey: flags.required("--request"),
    answers: z.record(z.string(), z.array(z.string())).parse(JSON.parse(flags.required("--answers-json"))),
  }),
});

const approve = act({
  word: "approve", description: "Decide a thread's pending approval or permission request for the user, by request key from thread_show.",
  usage: "wb act approve --thread <id> --request <key> --decision approve|always|deny",
  input: { threadId: requiredText, requestKey: requiredText, decision: z.enum(["approve", "always", "deny"]) },
  flags: { values: ["--thread", "--request", "--decision"] },
  parse: flags => ({
    threadId: flags.required("--thread"), requestKey: flags.required("--request"),
    decision: z.enum(["approve", "always", "deny"]).parse(flags.required("--decision")),
  }),
});

const message = act({
  word: "message", description: "Send a thread a message as the user, marked as sent through you.",
  usage: "wb act message --thread <id> --message <text>",
  input: { threadId: requiredText, message: requiredText },
  flags: { values: ["--thread", "--message"] },
  parse: flags => ({ threadId: flags.required("--thread"), message: flags.required("--message") }),
});

const review = act({
  word: "review", description: "Accept or rescind a thread's pending Git arc proposal for the user.",
  usage: "wb act review --thread <id> --proposal <id> (--accept [--title <title>] [--description <text>] | --rescind)",
  input: {
    threadId: requiredText, proposalId: requiredText, verdict: z.enum(["accept", "rescind"]),
    title: requiredText.optional(), description: z.string().optional(),
  },
  flags: { values: ["--thread", "--proposal", "--title", "--description"], boolean: ["--accept", "--rescind"] },
  parse: flags => {
    if (flags.has("--accept") === flags.has("--rescind")) throw new Error("Pass exactly one of --accept or --rescind.");
    const title = flags.optional("--title");
    const description = flags.optional("--description");
    return {
      threadId: flags.required("--thread"), proposalId: flags.required("--proposal"), verdict: flags.has("--accept") ? "accept" : "rescind",
      ...title ? { title } : {}, ...description !== undefined ? { description } : {},
    };
  },
});

const manage = act({
  word: "manage", description: "Archive, restore, settle or stop a thread, or mark it done or needing attention, for the user.",
  usage: `wb act manage --thread <id> --operation ${MANAGE_OPERATIONS.join("|")}`,
  input: { threadId: requiredText, operation: z.enum(MANAGE_OPERATIONS) },
  flags: { values: ["--thread", "--operation"] },
  parse: flags => ({ threadId: flags.required("--thread"), operation: z.enum(MANAGE_OPERATIONS).parse(flags.required("--operation")) }),
});

const launch = act({
  word: "launch", description: "Start a new task in a project, or a new chat, for the user, with its first message marked as sent through you.",
  usage: "wb act launch (--project <id> | --chat) --message <text>",
  input: { projectId: requiredText.optional(), chat: z.literal(true).optional(), message: requiredText },
  flags: { values: ["--project", "--message"], boolean: ["--chat"] },
  parse: flags => {
    const projectId = flags.optional("--project");
    if (Boolean(projectId) === flags.has("--chat")) throw new Error("Pass exactly one of --project or --chat.");
    return { ...projectId ? { projectId } : { chat: true }, message: flags.required("--message") };
  },
});

export const WORKBENCH_ACT_COMMANDS = [answer, approve, message, review, manage, launch] as const;
