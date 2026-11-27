/*
 * Exports:
 * - WorkbenchRequestUserInputSchema: validate public questionnaire fields with repairable identity, uncapped counts and away-user confirmation.
 * - WorkbenchRequestUserInputCommandSchema/WorkbenchRequestUserInputCommandInput: validate one trusted questionnaire request with stable replay identity.
 * - WORKBENCH_QUESTIONNAIRE_COMMANDS: expose the steer-safe, reload-preserved request_user_input Code Mode long wait.
 */
import { randomUUID } from "node:crypto";

import { z } from "workbench-shared/schema";

import { WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import {
  CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG, ConfirmBlockUntilUserAvailabilityBodyField, ConfirmBlockUntilUserAvailabilityField, UserAvailability,
} from "workbench-shared/workbench/thread/user-availability";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import {
  defineWorkbenchAgentCommand,
  postWorkbenchAgentCommand,
} from "./workbench-agent-command-definition";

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

export const WorkbenchRequestUserInputSchema = z.object({
  questions: questionsSchema,
  ...ConfirmBlockUntilUserAvailabilityField,
}).strict();

export const WorkbenchRequestUserInputCommandSchema = z.object({
  questions: questionsSchema,
  callerThreadId: requiredText,
  cwd: requiredText,
  requestKey: requiredText
    .refine((value) => value.startsWith(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX))
    .optional(),
  ...ConfirmBlockUntilUserAvailabilityBodyField,
}).strict();

export type WorkbenchRequestUserInputCommandInput = z.infer<typeof WorkbenchRequestUserInputCommandSchema>;

function requireCallerThreadId(callerThreadId: string | null) {
  if (!callerThreadId) throw new Error("A managed Workbench thread identity is required.");
  return callerThreadId;
}

const requestUserInput = defineWorkbenchAgentCommand({
  description: "Ask one or more questions and wait for the user response; options are uncapped, and an empty list requests freeform text.",
  helpGroups: ["questionnaire"],
  inputSchema: WorkbenchRequestUserInputSchema,
  mcpCodeModeEligible: true,
  mcpRuntimeDrainPolicy: "preserve-across-reload",
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, {
      boolean: [CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG], values: ["--questions-json"],
    });
    const source = flags.required("--questions-json");
    let questions: unknown;
    try {
      questions = JSON.parse(source);
    } catch {
      throw new Error("wb request user input requires --questions-json to contain a JSON array.");
    }
    return WorkbenchRequestUserInputSchema.parse({ questions, ...UserAvailability.cliInput(flags) });
  },
  usage: `wb request user input --questions-json <json-array> [${CONFIRM_BLOCK_UNTIL_USER_AVAILABILITY_FLAG}]`,
  words: ["request", "user", "input"],
  buildRequest(input, { callerThreadId, cwd }) {
    return postWorkbenchAgentCommand("/api/request-user-input", {
      callerThreadId: requireCallerThreadId(callerThreadId),
      cwd,
      questions: input.questions,
      requestKey: `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}${randomUUID()}`,
      ...UserAvailability.body(input),
    }, "json");
  },
});

export const WORKBENCH_QUESTIONNAIRE_COMMANDS = [requestUserInput] as const;
