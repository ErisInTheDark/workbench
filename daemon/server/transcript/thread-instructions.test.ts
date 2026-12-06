/*
 * Exports: none. Protect the instruction token breakdown (sections split only at real top-level boundaries and account for every
 * token) and the provider-sent analysis: which sent text is Workbench's and which the provider added, and that additions are shown.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { WorkbenchProviderSentPrompt } from "workbench-shared/workbench/provider/provider-thread";
import { analyseSentPrompt, countThreadInstructionTokens, renderThreadInstructions, type ThreadInstructionsFacts } from "./thread-instructions";

const count = (text: string) => text.length;

test("sections split at top-level headings and blocks, never inside code fences, and sum to each instruction total", () => {
  const base = [
    "preamble",
    "## Alpha",
    "alpha body",
    "````md",
    "## not a section",
    "````",
    "<workbench_skills>",
    "<skill name=\"x\" />",
    "</workbench_skills>",
    "# Agent",
    "### nested stays inside Agent",
  ].join("\n");
  const developer = "<project_instructions>\nrules\n</project_instructions>";
  const tokens = countThreadInstructionTokens({ baseInstructions: base, developerInstructions: developer }, null, count);

  assert.deepEqual(tokens.sections.map(section => `${section.source} ${section.heading}`), [
    "base (preamble)", "base ## Alpha", "base <workbench_skills>", "base # Agent", "developer <project_instructions>",
  ]);
  assert.equal(tokens.base + tokens.developer, tokens.instructions);
  for (const source of ["base", "developer"] as const) {
    const sum = tokens.sections.filter(section => section.source === source).reduce((total, section) => total + section.tokens, 0);
    assert.equal(sum, tokens[source], `${source} sections account for every token`);
  }
  assert.equal(tokens.tools, null, "unknown served tools stay unreported rather than zero");
});

test("served tool specs count largest first and total their sum", () => {
  const tokens = countThreadInstructionTokens({ baseInstructions: null, developerInstructions: null }, [
    { name: "small", description: "s", inputSchema: {} },
    { name: "large", description: "a much longer description", inputSchema: { type: "object" } },
  ], count);
  assert.deepEqual(tokens.tools?.specs.map(spec => spec.name), ["large", "small"]);
  assert.equal(tokens.tools?.total, tokens.tools?.specs.reduce((total, spec) => total + spec.tokens, 0));
  assert.equal(tokens.instructions, 0);
});

const rebuilt = { hash: "hash", baseInstructions: "WORKBENCH BASE", developerInstructions: "WORKBENCH DEVELOPER" };
const sent: WorkbenchProviderSentPrompt = {
  source: "rollout.jsonl",
  system: "WORKBENCH BASE",
  messages: [
    { role: "developer", text: "WORKBENCH BASE" },
    { role: "developer", text: "<permissions>sandboxed</permissions>\n\nWORKBENCH DEVELOPER" },
    { role: "user", text: "<environment_context>cwd</environment_context>" },
  ],
  tools: [
    { namespace: "functions", name: "request_user_input", spec: "{\"native\":\"questions\"}", workbench: false },
    { namespace: "mcp__wbex", name: "thread_state", spec: "{\"wb\":1}", workbench: true },
  ],
};

test("sent text is attributed to Workbench only where it carries Workbench's text, and everything else is provider-added", () => {
  const analysis = analyseSentPrompt(sent, rebuilt, count);
  assert.equal(analysis.system?.matchesBase, true);
  assert.deepEqual(analysis.messages.map(entry => [entry.workbench, entry.added]), [
    [["base"], ""],
    [["developer"], "<permissions>sandboxed</permissions>"],
    [[], "<environment_context>cwd</environment_context>"],
  ]);
  assert.deepEqual(analysis.tools.native.map(tool => tool.name), ["request_user_input"]);
  assert.deepEqual(analysis.tools.workbench.map(tool => tool.name), ["thread_state"]);
  const parts = (analysis.system?.tokens ?? 0) + analysis.messages.reduce((sum, entry) => sum + entry.tokens, 0)
    + [...analysis.tools.native, ...analysis.tools.workbench].reduce((sum, tool) => sum + tool.tokens, 0);
  assert.equal(analysis.total, parts, "the sent total accounts for every counted part");
  assert.equal(analyseSentPrompt({ ...sent, system: "CODEX DEFAULT PROMPT" }, rebuilt, count).system?.matchesBase, false);
});

test("the report shows provider additions and native tool specs in full, and says why a provider record is missing", () => {
  const facts: ThreadInstructionsFacts = {
    context: { harness: "codex", model: "model", workflowIds: ["default"] },
    hash: "hash", matches: true, rebuilt,
  };
  const tokens = countThreadInstructionTokens(rebuilt, null, count);
  const shown = renderThreadInstructions("thread", facts, tokens, { analysis: analyseSentPrompt(sent, rebuilt, count) }, { text: false });
  assert.ok(shown.includes("<permissions>sandboxed</permissions>"));
  assert.ok(shown.includes("<environment_context>cwd</environment_context>"));
  assert.ok(shown.includes("{\"native\":\"questions\"}"));
  assert.ok(!shown.includes("{\"wb\":1}"), "Workbench tool specs are counted, not repeated");
  assert.doesNotMatch(shown, /not counted:.*native tools/u);

  const missing = renderThreadInstructions("thread", facts, tokens, { unavailable: "the rollout file is gone" }, { text: false });
  assert.ok(missing.includes("the rollout file is gone"));
  assert.match(missing, /not counted:.*native tools/u);
});

test("the rebuilt instruction text, by far the largest part, prints only when asked for", () => {
  const facts: ThreadInstructionsFacts = { context: { harness: "codex", model: "model", workflowIds: ["default"] }, hash: "hash", matches: true, rebuilt };
  const tokens = countThreadInstructionTokens(rebuilt, null, count);
  const read = { unavailable: "no record" };
  assert.ok(!renderThreadInstructions("thread", facts, tokens, read, { text: false }).includes("WORKBENCH BASE"));
  const full = renderThreadInstructions("thread", facts, tokens, read, { text: true });
  assert.ok(full.includes("WORKBENCH BASE") && full.includes("WORKBENCH DEVELOPER"));
});
