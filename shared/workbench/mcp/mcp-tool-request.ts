/*
 * Exports:
 * - MCP_TOOL_REQUEST_QUESTION_ID/MCP_TOOL_REQUEST_APPROVE/MCP_TOOL_REQUEST_ALWAYS/MCP_TOOL_REQUEST_DENY: the fixed decision an MCP
 *   permission request carries; tool calls, subscribe, delegate and git requests offer Always, which enables the tool or grants the asking thread.
 * - McpToolRequestDecision: approve once, always or deny.
 * - mcpToolRequestQuestions: the questionnaire questions an attempted tool call, sign-in, connect, register, subscribe, delegate or git request is stored as.
 * - mcpToolRequestResponse: the response a decision answers with.
 * - mcpToolRequestDecision: the decision a response carries; anything unrecognised denies.
 * - isMcpToolRequestApproved: whether a response approves the request, once or always.
 */
import type { WorkbenchUserInputResponse } from "../../types.ts";

export const MCP_TOOL_REQUEST_QUESTION_ID = "decision";
export const MCP_TOOL_REQUEST_APPROVE = "Approve";
export const MCP_TOOL_REQUEST_ALWAYS = "Always allow";
export const MCP_TOOL_REQUEST_DENY = "Deny";

export type McpToolRequestDecision = "approve" | "always" | "deny";

const DECISIONS = {
  enable: {
    header: "MCP tool", approve: "Run this call once, without enabling the tool.", deny: "Don't run this call.",
    always: "Run this call and let agents call this tool from now on.",
  },
  authorize: { header: "MCP sign-in", approve: "I finished; the agent retries.", deny: "I did not sign in." },
  connect: { header: "MCP server", approve: "Let this thread use the server until its turn ends.", deny: "Don't connect." },
  register: { header: "MCP server", approve: "Add the server with every tool enabled; it stays until removed.", deny: "Don't add it." },
  subscribe: {
    header: "MCP event", approve: "Subscribe this thread with these arguments.", deny: "Don't subscribe.",
    always: "Subscribe now, and let this thread subscribe to this event without asking.",
  },
  delegate: {
    header: "Act for you", approve: "Let this agent do this once.", deny: "Don't let it.",
    always: "Do it now, and let this thread take this kind of action for you without asking.",
  },
  git: {
    header: "Git", approve: "Let this agent do this once.", deny: "Don't let it.",
    always: "Do it now, and let this thread do this without asking.",
  },
} as const;

export function mcpToolRequestQuestions(reason: string, kind: keyof typeof DECISIONS = "enable") {
  const decision: { header: string; approve: string; deny: string; always?: string } = DECISIONS[kind];
  return [{
    id: MCP_TOOL_REQUEST_QUESTION_ID, header: decision.header, question: reason,
    options: [
      { label: MCP_TOOL_REQUEST_APPROVE, description: decision.approve },
      ...decision.always ? [{ label: MCP_TOOL_REQUEST_ALWAYS, description: decision.always }] : [],
      { label: MCP_TOOL_REQUEST_DENY, description: decision.deny },
    ],
  }];
}

const LABELS = { approve: MCP_TOOL_REQUEST_APPROVE, always: MCP_TOOL_REQUEST_ALWAYS, deny: MCP_TOOL_REQUEST_DENY } as const;

export function mcpToolRequestResponse(decision: McpToolRequestDecision): WorkbenchUserInputResponse {
  return { answers: { [MCP_TOOL_REQUEST_QUESTION_ID]: { answers: [LABELS[decision]] } } };
}

export function mcpToolRequestDecision(response: WorkbenchUserInputResponse | null | undefined): McpToolRequestDecision {
  const answers = response?.answers[MCP_TOOL_REQUEST_QUESTION_ID]?.answers ?? [];
  if (answers.length !== 1) return "deny";
  return answers[0] === MCP_TOOL_REQUEST_APPROVE ? "approve" : answers[0] === MCP_TOOL_REQUEST_ALWAYS ? "always" : "deny";
}

export function isMcpToolRequestApproved(response: WorkbenchUserInputResponse | null | undefined) {
  return mcpToolRequestDecision(response) !== "deny";
}
