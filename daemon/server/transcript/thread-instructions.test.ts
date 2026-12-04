/* Exports: none. Protect the instruction token breakdown: sections split only at real top-level boundaries and account for every token. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { countThreadInstructionTokens } from "./thread-instructions";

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
