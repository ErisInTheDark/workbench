/*
 * No production exports. Protect which rule of a parent's shell policy caps a child's command.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  matchSubagentShellRule,
  resolveSubagentShellRules,
  SubagentShellRuleInputSchema,
  type SubagentShellRule,
} from "./subagent-shell-policy";

const rule = (limitMs: number, pattern: string | null = null, profileId: string | null = null): SubagentShellRule => ({ limitMs, pattern, profileId });

test("the most specific matching rule caps a command whatever order the parent wrote", () => {
  const rules = [rule(120_000), rule(60_000, null, "planner"), rule(900_000, "pnpm (test|typecheck)"), rule(300_000, "pnpm test", "planner")];
  const worker = resolveSubagentShellRules(rules, "worker");
  assert.equal(matchSubagentShellRule(worker, "PNPM Test -- foo")?.limitMs, 900_000);
  assert.equal(matchSubagentShellRule(worker, "Get-ChildItem -Recurse")?.limitMs, 120_000);
  const planner = resolveSubagentShellRules(rules, "planner");
  assert.equal(matchSubagentShellRule(planner, "pnpm test")?.limitMs, 300_000);
  assert.equal(matchSubagentShellRule(planner, "pnpm typecheck")?.limitMs, 900_000);
  assert.equal(matchSubagentShellRule(planner, "rg foo")?.limitMs, 60_000);
});

test("equally specific rules keep the parent's order and unmatched commands stay uncapped", () => {
  const resolved = resolveSubagentShellRules([rule(1_000, "git"), rule(2_000, "git status")], "any");
  assert.equal(matchSubagentShellRule(resolved, "git status")?.limitMs, 1_000);
  assert.equal(matchSubagentShellRule(resolved, "pnpm test"), null);
});

test("a rule whose pattern does not compile is rejected when written", () => {
  assert.equal(SubagentShellRuleInputSchema.safeParse({ timeoutMs: 1_000, pattern: "(" }).success, false);
  assert.equal(SubagentShellRuleInputSchema.safeParse({ timeoutMs: 1_000, pattern: "pnpm (test)" }).success, true);
});
