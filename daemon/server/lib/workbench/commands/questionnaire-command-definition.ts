/*
 * Exports:
 * - WorkbenchRequestUserInputSchema: validate public questionnaire fields with repairable identity, uncapped counts, background asking and
 *   away-user confirmation.
 * - WorkbenchRequestUserInputCommandSchema/WorkbenchRequestUserInputCommandInput: validate one trusted questionnaire request with stable replay identity.
 * - WorkbenchQuestionnaireCommandSchema/WorkbenchQuestionnaireCommandInput: validate one trusted questionnaire ask, wait, cancel or
 *   reaction ask request.
 * - WORKBENCH_QUESTIONNAIRE_COMMANDS: expose request_user_input (a steer-safe, reload-preserved Code Mode long wait, or a background ask
 *   returning at once), request_user_input_wait (the same long wait on a background questionnaire), request_user_input_cancel and the
 *   deferred request_user_reaction.
 */
import { randomUUID } from "node:crypto";

import { z } from "workbench-shared/schema";

import { WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import {
  CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG, ConfirmBlockUntilUserAvailabilityBodyField, ConfirmBlockUntilUserAvailabilityField, UserAvailability,
} from "workbench-shared/workbench/thread/user-availability";
import { WorkbenchAgentCommandFlags, WorkbenchCommandArgumentError, preservePowerShellTrailingPaths } from "./workbench-agent-command-arguments";
import {
  defineWorkbenchAgentCommand,
  postWorkbenchAgentCommand,
} from "./workbench-agent-command-definition";

const QUESTIONNAIRE_PATH = "/api/request-user-input";
const BACKGROUND_FLAG = "--background";

const requiredText = z.string().trim().min(1);
const optionSchema = z.object({
  description: z.string(),
  label: requiredText,
}).strict();
const questionSchema = z.object({
  header: z.string().optional().describe("Short topic label; hidden for a single question."),
  id: requiredText.optional().describe("Answer key for the response; generated when omitted."),
  options: z.array(optionSchema),
  question: requiredText.describe("Full question text; used as the title for a single question."),
}).strict();

const questionsSchema = z.array(questionSchema).min(1);
const questionnaireId = z.number().int().positive();

export const WorkbenchRequestUserInputSchema = z.object({
  questions: questionsSchema,
  background: z.literal(true).optional().describe("Return its id at once instead of waiting; the answer arrives later as a user message."),
  ...ConfirmBlockUntilUserAvailabilityField,
}).strict();

const caller = { callerThreadId: requiredText, cwd: requiredText };

export const WorkbenchRequestUserInputCommandSchema = z.object({
  /** Absent from calls preserved across a reload by daemons that predate other actions. */
  action: z.literal("ask").optional(),
  questions: questionsSchema,
  ...caller,
  requestKey: requiredText
    .refine((value) => value.startsWith(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX))
    .optional(),
  background: z.literal(true).optional(),
  ...ConfirmBlockUntilUserAvailabilityBodyField,
}).strict();

export type WorkbenchRequestUserInputCommandInput = z.infer<typeof WorkbenchRequestUserInputCommandSchema>;

const reactionQuestion = requiredText.describe("The call or claim to confirm, as one question.");

export const WorkbenchQuestionnaireCommandSchema = z.union([
  WorkbenchRequestUserInputCommandSchema,
  z.object({ action: z.literal("wait"), id: questionnaireId, ...caller, ...ConfirmBlockUntilUserAvailabilityBodyField }).strict(),
  z.object({ action: z.literal("cancel"), ids: z.array(questionnaireId).min(1), ...caller }).strict(),
  z.object({
    action: z.literal("react"), question: reactionQuestion, ...caller,
    requestKey: requiredText.refine((value) => value.startsWith(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX)),
  }).strict(),
]);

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
  description: "Ask one or more questions and wait for the user response, or with background get its id at once; options are uncapped, and an empty list requests freeform text.",
  helpGroups: ["questionnaire"],
  inputSchema: WorkbenchRequestUserInputSchema,
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG, BACKGROUND_FLAG], values: ["--questions-json"],
    });
    const source = flags.required("--questions-json");
    let questions: unknown;
    try {
      questions = JSON.parse(source);
    } catch {
      throw new Error("wb request user input requires --questions-json to contain a JSON array.");
    }
    return WorkbenchRequestUserInputSchema.parse({
      questions, ...flags.has(BACKGROUND_FLAG) ? { background: true } : {}, ...UserAvailability.cliInput(flags),
    });
  },
  usage: `wb request user input --questions-json <json-array> [${BACKGROUND_FLAG}] [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  words: ["request", "user", "input"],
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand(QUESTIONNAIRE_PATH, {
      action: "ask",
      callerThreadId: requireCallerThreadId(callerThreadId),
      cwd,
      questions: input.questions,
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
      ...input.background ? { background: true } : {},
      ...UserAvailability.body(input),
    }, input.background ? "native" : "json");
  },
});

const requestUserInputWait = defineWorkbenchAgentCommand({
  description: "Wait for the user's answer to one background questionnaire, which then blocks the thread like an ordinary questionnaire.",
  helpGroups: ["questionnaire"],
  inputSchema: z.object({ id: questionnaireId, ...ConfirmBlockUntilUserAvailabilityField }).strict(),
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], values: ["--id"] });
    const id = flags.required("--id");
    if (!/^\d+$/u.test(id)) throw new WorkbenchCommandArgumentError("argumentMustBeInteger", "--id", "Questionnaire ids must be positive integers.");
    return { id: Number(id), ...UserAvailability.cliInput(flags) };
  },
  usage: `wb request user input wait --id <id> [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  words: ["request", "user", "input", "wait"],
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand(QUESTIONNAIRE_PATH, {
      action: "wait", callerThreadId: requireCallerThreadId(callerThreadId), cwd, id: input.id, ...UserAvailability.body(input),
    }, "json");
  },
});

const requestUserInputCancel = defineWorkbenchAgentCommand({
  description: "Cancel background questionnaires or reaction asks by id.",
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

const requestUserReaction = defineWorkbenchAgentCommand({
  description: "Ask the user to react to one call or claim (perfect, looks good, try again, absolutely not, huh?, defer, optional note) without waiting; returns its id at once.",
  helpGroups: ["questionnaire"],
  inputSchema: z.object({ question: reactionQuestion }).strict(),
  mcpCodeModeEligible: true,
  mcpDeferred: true,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--question"] });
    return { question: flags.required("--question") };
  },
  usage: "wb request user reaction --question <text>",
  words: ["request", "user", "reaction"],
  buildRequest({ question }, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand(QUESTIONNAIRE_PATH, {
      action: "react", callerThreadId: requireCallerThreadId(callerThreadId), cwd, question,
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
    }, "native");
  },
});

export const WORKBENCH_QUESTIONNAIRE_COMMANDS = [requestUserInput, requestUserInputWait, requestUserInputCancel, requestUserReaction] as const;
