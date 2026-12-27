/*
 * Exports:
 * - ClassifyCommandRequestSchema/ClassifyCommandRequest: one typed classification, as the daemon executes it.
 * - WORKBENCH_CLASSIFY_COMMANDS: deferred `wb classify`.
 */
import { z } from "workbench-shared/schema";

import { SystemOneQuestionsSchema, SystemOneStateSchema } from "../../../approval-review/systemone-client";
import { WorkbenchAgentCommandFlags } from "./workbench-agent-command-arguments";
import { defineWorkbenchAgentCommand, postWorkbenchAgentCommand } from "./workbench-agent-command-definition";

const state = SystemOneStateSchema.describe("Content every question judges: text, or JSON whose fields questions can name as `path.to[0].field`.");
const questions = SystemOneQuestionsSchema.describe(
  "Questions by id: noul {instructions, criteria?: {true, false}} gives a yes probability; choice {instructions, criteria: {option: description}};"
  + " score {instructions, criteria: [level descriptions, low to high]}. Instructions and descriptions may be text or JSON.",
);

export const ClassifyCommandRequestSchema = z.object({ state, questions }).strict();
export type ClassifyCommandRequest = z.infer<typeof ClassifyCommandRequestSchema>;

function parseJson(flag: string, source: string): unknown {
  try {
    return JSON.parse(source);
  } catch {
    throw new Error(`wb classify requires ${flag} to contain JSON.`);
  }
}

const classify = defineWorkbenchAgentCommand({
  description: "Ask a fast typed-judgment model (Jev, through the user's auto-approve reviewer credentials) atomic questions about one state; returns calibrated answers.",
  effects: { idempotent: true, openWorld: true, readOnly: true },
  helpGroups: ["classify"],
  mcpDeferred: true,
  words: ["classify"],
  usage: "wb classify --questions-json <json-object> (--state <text> | --state-json <json>)",
  inputSchema: ClassifyCommandRequestSchema,
  parseCliArgs(args) {
    const flags = new WorkbenchAgentCommandFlags(args, { values: ["--questions-json", "--state", "--state-json"] });
    const text = flags.optional("--state");
    const json = flags.optional("--state-json");
    if ((text === null) === (json === null)) throw new Error("wb classify requires exactly one of --state or --state-json.");
    return ClassifyCommandRequestSchema.parse({
      state: json === null ? text : parseJson("--state-json", json),
      questions: parseJson("--questions-json", flags.required("--questions-json")),
    });
  },
  buildRequest(input) {
    return postWorkbenchAgentCommand("/internal/classify", input, "tool-result");
  },
});

export const WORKBENCH_CLASSIFY_COMMANDS = [classify] as const;
