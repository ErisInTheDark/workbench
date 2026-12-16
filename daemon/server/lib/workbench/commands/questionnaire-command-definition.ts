/*
 * Exports:
 * - WorkbenchRequestUserInputSchema: validate public questionnaire fields (options as choices, "text" or "reaction") with repairable
 *   identity, uncapped counts, background asking and the message an ask follows.
 * - WorkbenchRequestUserInputCommandSchema/WorkbenchRequestUserInputCommandInput: validate one trusted questionnaire request with stable replay identity.
 * - WorkbenchQuestionnaireCommandSchema/WorkbenchQuestionnaireCommandInput: validate one trusted questionnaire ask, wait or cancel request.
 * - WORKBENCH_QUESTIONNAIRE_COMMANDS: expose request_user_input (a steer-safe, reload-preserved Code Mode long wait, or a background ask
 *   returning at once), request_user_input_wait (the same long wait on a background questionnaire) and request_user_input_cancel.
 */
import { randomUUID } from "node:crypto";

import { z } from "workbench-shared/schema";

import { WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import { ConfirmBlockUntilUserAvailabilityBodyField } from "workbench-shared/workbench/thread/user-availability";
import { WorkbenchAgentCommandFlags, WorkbenchCommandArgumentError, preservePowerShellTrailingPaths } from "./workbench-agent-command-arguments";
import {
  defineWorkbenchAgentCommand,
  postWorkbenchAgentCommand,
} from "./workbench-agent-command-definition";

const QUESTIONNAIRE_PATH = "/api/request-user-input";
const BACKGROUND_FLAG = "--background";
const CONTEXT_FLAG = "--context";

const requiredText = z.string().trim().min(1);
const optionSchema = z.object({
  description: z.string(),
  label: requiredText,
}).strict();
const questionSchema = z.object({
  header: z.string().optional().describe("Short topic label; hidden for a single question."),
  id: requiredText.optional().describe("Answer key for the response; generated when omitted."),
  options: z.union([
    z.array(optionSchema).min(1, "Ask for free text with \"text\", not an empty list."),
    z.literal("text"),
    z.literal("reaction"),
  ]).describe("Choices; \"text\" for a written answer; \"reaction\" for a one-click reaction (perfect, looks good, try again, absolutely not, huh?, defer) with an optional note."),
  question: requiredText.describe("Full question text; used as the title for a single question."),
}).strict();

/** What the daemon receives: options as a list (empty for a written answer), or a reaction question. */
const bodyQuestionSchema = z.object({
  header: z.string().optional(),
  id: requiredText.optional(),
  options: z.array(optionSchema),
  question: requiredText,
  reaction: z.literal(true).optional(),
}).strict();

const questionnaireId = z.number().int().positive();

const contextRef = requiredText.max(200);

export const WorkbenchRequestUserInputSchema = z.object({
  questions: z.array(questionSchema).min(1),
  background: z.literal(true).optional().describe("Return its id at once instead of waiting; the answer arrives later as a user message."),
  context: contextRef.optional()
    .describe("Ref of your message this ask follows, as thread_recall prints it; defaults to your latest message. A background ask links back to it."),
}).strict();

const caller = { callerThreadId: requiredText, cwd: requiredText };
/** Ignored: only calls preserved across a reload from before an away user stopped refusing agent asks still carry it. */
const preservedConfirmation = ConfirmBlockUntilUserAvailabilityBodyField;

export const WorkbenchRequestUserInputCommandSchema = z.object({
  /** Absent from calls preserved across a reload by daemons that predate other actions. */
  action: z.literal("ask").optional(),
  questions: z.array(bodyQuestionSchema).min(1),
  ...caller,
  requestKey: requiredText
    .refine((value) => value.startsWith(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX))
    .optional(),
  background: z.literal(true).optional(),
  context: contextRef.optional(),
  ...preservedConfirmation,
}).strict();

export type WorkbenchRequestUserInputCommandInput = z.infer<typeof WorkbenchRequestUserInputCommandSchema>;

export const WorkbenchQuestionnaireCommandSchema = z.union([
  WorkbenchRequestUserInputCommandSchema,
  z.object({ action: z.literal("wait"), id: questionnaireId, ...caller, ...preservedConfirmation }).strict(),
  z.object({ action: z.literal("cancel"), ids: z.array(questionnaireId).min(1), ...caller }).strict(),
]);

/** The tool's `options` forms as the body's: a reaction question takes the fixed reaction set once the daemon builds it. */
function bodyQuestion({ options, ...question }: z.infer<typeof questionSchema>): z.infer<typeof bodyQuestionSchema> {
  return options === "reaction" ? { ...question, options: [], reaction: true }
    : { ...question, options: options === "text" ? [] : options };
}

export type WorkbenchQuestionnaireCommandInput = z.infer<typeof WorkbenchQuestionnaireCommandSchema>;

function requireCallerThreadId(callerThreadId: string | null) {
  if (!callerThreadId) throw new Error("A managed Workbench thread identity is required.");
  return callerThreadId;
}

function parseQuestionnaireIds(args: string[]) {
  const flags = new WorkbenchAgentCommandFlags(preservePowerShellTrailingPaths(args, { values: [] }), { trailing: true });
  if (!flags.trailing.length) throw new WorkbenchCommandArgumentError("missingArgument", "--", "At least one questionnaire id is required.");
  if (flags.trailing.some((value) => !/^\d+$/u.test(value))) {
    throw new WorkbenchCommandArgumentError("argumentMustBeInteger", "--", "Questionnaire ids must be positive integers.");
  }
  return flags.trailing.map(Number);
}

const requestUserInput = defineWorkbenchAgentCommand({
  description: "Ask one or more questions and wait for the user response, or with background get its id at once; options are uncapped.",
  helpGroups: ["questionnaire"],
  inputSchema: WorkbenchRequestUserInputSchema,
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: [BACKGROUND_FLAG], values: ["--questions-json", CONTEXT_FLAG] });
    const source = flags.required("--questions-json");
    let questions: unknown;
    try {
      questions = JSON.parse(source);
    } catch {
      throw new Error("wb request user input requires --questions-json to contain a JSON array.");
    }
    const context = flags.optional(CONTEXT_FLAG);
    return WorkbenchRequestUserInputSchema.parse({
      questions, ...flags.has(BACKGROUND_FLAG) ? { background: true } : {}, ...context ? { context } : {},
    });
  },
  usage: `wb request user input --questions-json <json-array> [${BACKGROUND_FLAG}] [${CONTEXT_FLAG} <ref>]`,
  words: ["request", "user", "input"],
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand(QUESTIONNAIRE_PATH, {
      action: "ask",
      callerThreadId: requireCallerThreadId(callerThreadId),
      cwd,
      questions: input.questions.map(bodyQuestion),
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
      ...input.background ? { background: true } : {},
      ...input.context ? { context: input.context } : {},
    }, input.background ? "native" : "json");
  },
});

const requestUserInputWait = defineWorkbenchAgentCommand({
  description: "Wait for the user's answer to one background questionnaire, which then blocks the thread like an ordinary questionnaire.",
  helpGroups: ["questionnaire"],
  inputSchema: z.object({ id: questionnaireId }).strict(),
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  parseCliArgs(args) {
    const id = new WorkbenchAgentCommandFlags(args, { values: ["--id"] }).required("--id");
    if (!/^\d+$/u.test(id)) throw new WorkbenchCommandArgumentError("argumentMustBeInteger", "--id", "Questionnaire ids must be positive integers.");
    return { id: Number(id) };
  },
  usage: "wb request user input wait --id <id>",
  words: ["request", "user", "input", "wait"],
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand(QUESTIONNAIRE_PATH, {
      action: "wait", callerThreadId: requireCallerThreadId(callerThreadId), cwd, id: input.id,
    }, "json");
  },
});

const requestUserInputCancel = defineWorkbenchAgentCommand({
  description: "Cancel background questionnaires by id.",
  effects: { destructive: true, readOnly: false },
  helpGroups: ["questionnaire"],
  inputSchema: z.object({ ids: z.array(questionnaireId).min(1) }).strict(),
  mcpCodeModeEligible: true,
  parseCliArgs: args => ({ ids: parseQuestionnaireIds(args) }),
  usage: "wb request user input cancel -- <id>...",
  words: ["request", "user", "input", "cancel"],
  buildRequest({ ids }, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand(QUESTIONNAIRE_PATH, { action: "cancel", callerThreadId: requireCallerThreadId(callerThreadId), cwd, ids });
  },
});

export const WORKBENCH_QUESTIONNAIRE_COMMANDS = [requestUserInput, requestUserInputWait, requestUserInputCancel] as const;
