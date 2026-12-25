/*
 * Exports:
 * - SUBAGENT_SHELL_POLICY_MAX_RULES: most rules one parent's policy holds.
 * - SUBAGENT_SHELL_POLICY_STOP_MARKER: stable policy-stop text shared by execution and audit.
 * - SubagentShellRuleInputSchema/SubagentShellRuleInput: one rule as a parent writes it; its pattern must compile.
 * - SubagentShellRule: one stored rule of a parent's policy, in the parent's order.
 * - SubagentShellLimitRule: one rule resolved for one child, in match order, with the label its stops report.
 * - compileShellPattern: a parent's or auditor's command pattern as a case-insensitive regex, or a readable rejection.
 * - resolveSubagentShellRules: order a parent's rules for one child's profile, most specific first.
 * - matchSubagentShellRule: the rule capping one command, if any.
 * - SubagentShellPolicyStop/renderSubagentShellPolicyStops: commands a policy stopped, as the note its parent reads.
 * - renderSubagentShellPolicyStopReason: the error a stopped command's child reads.
 * - renderSubagentShellPolicy: a parent's stored policy as text.
 */
import { z } from "workbench-shared/schema";
import { formatDuration } from "workbench-shared/workbench/format-duration";

export const SUBAGENT_SHELL_POLICY_MAX_RULES = 50;
export const SUBAGENT_SHELL_POLICY_STOP_MARKER = "Stopped by your parent's shell policy";
const MAX_LIMIT_MS = 24 * 60 * 60_000;
const NOTE_COMMAND_CHARS = 200;

export function compileShellPattern(pattern: string) {
  try {
    return new RegExp(pattern, "i");
  } catch (error) {
    throw new Error(`Invalid pattern ${JSON.stringify(pattern)}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

export const SubagentShellRuleInputSchema = z.object({
  timeoutMs: z.number().int().positive().max(MAX_LIMIT_MS).describe("Longest a matching child command may run, in milliseconds."),
  pattern: z.string().trim().min(1).max(500).optional().describe("Case-insensitive JS regex over the command; omit to match every command."),
  profileId: z.string().trim().min(1).max(200).optional().describe("Only children created with this profile; omit for every child."),
}).strict().superRefine((rule, context) => {
  if (rule.pattern === undefined) return;
  try {
    compileShellPattern(rule.pattern);
  } catch (error) {
    context.addIssue({ code: "custom", path: ["pattern"], message: error instanceof Error ? error.message : String(error) });
  }
});
export type SubagentShellRuleInput = z.infer<typeof SubagentShellRuleInputSchema>;

export interface SubagentShellRule {
  profileId: string | null;
  pattern: string | null;
  limitMs: number;
}

export interface SubagentShellLimitRule {
  pattern: string | null;
  limitMs: number;
  label: string;
}

function describeRule(rule: SubagentShellRule) {
  const parts = [
    ...rule.profileId === null ? [] : [`profile ${rule.profileId}`],
    ...rule.pattern === null ? [] : [`pattern /${rule.pattern}/`],
  ];
  return parts.length ? parts.join(" + ") : "default";
}

/** Profile and pattern together beat a pattern, which beats a profile alone, which beats the default; ties keep the parent's order. */
function specificity(rule: SubagentShellRule) {
  return (rule.pattern === null ? 2 : 0) + (rule.profileId === null ? 1 : 0);
}

export function resolveSubagentShellRules(rules: readonly SubagentShellRule[], profileId: string): SubagentShellLimitRule[] {
  return rules
    .map((rule, position) => ({ rule, position }))
    .filter(({ rule }) => rule.profileId === null || rule.profileId === profileId)
    .sort((left, right) => specificity(left.rule) - specificity(right.rule) || left.position - right.position)
    .map(({ rule }) => ({ pattern: rule.pattern, limitMs: rule.limitMs, label: describeRule(rule) }));
}

export function matchSubagentShellRule(rules: readonly SubagentShellLimitRule[], command: string) {
  return rules.find(rule => rule.pattern === null || compileShellPattern(rule.pattern).test(command)) ?? null;
}

export function renderSubagentShellPolicyStopReason(rule: Pick<SubagentShellLimitRule, "label" | "limitMs">) {
  return `${SUBAGENT_SHELL_POLICY_STOP_MARKER} after ${formatDuration(rule.limitMs)} (rule: ${rule.label}).`;
}

export interface SubagentShellPolicyStop {
  command: string;
  limitMs: number;
  label: string;
}

function clip(command: string) {
  const line = command.replace(/\s+/gu, " ").trim();
  return line.length > NOTE_COMMAND_CHARS ? `${line.slice(0, NOTE_COMMAND_CHARS)}…` : line;
}

export function renderSubagentShellPolicyStops(stops: readonly SubagentShellPolicyStop[]) {
  if (!stops.length) return null;
  const lines = stops.map(stop => `- \`${clip(stop.command)}\` after ${formatDuration(stop.limitMs)} (rule: ${stop.label})`);
  return [`Shell policy stopped ${stops.length} command${stops.length === 1 ? "" : "s"}:`, ...lines].join("\n");
}

export function renderSubagentShellPolicy(rules: readonly SubagentShellRule[]) {
  if (!rules.length) return "No shell policy: children's commands run until they end or their own timeout_ms.";
  return [
    "Shell policy for your children (most specific matching rule caps each command):",
    ...rules.map(rule => `- ${describeRule(rule)}: ${formatDuration(rule.limitMs)}`),
  ].join("\n");
}
