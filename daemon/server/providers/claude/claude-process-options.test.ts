/* Exports: none. Protect that only Workbench's launch window caps Claude Code, never one inherited from the user's environment. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { claudeEnvironment } from "./claude-process-options";

test("an inherited window cap never reaches Claude; Workbench's launch window does", () => {
  const view = { CLAUDE_CODE_AUTO_COMPACT_WINDOW: "200000" };
  assert.equal(claudeEnvironment(undefined, view).CLAUDE_CODE_AUTO_COMPACT_WINDOW, undefined);
  assert.equal(claudeEnvironment(undefined, view, 1_000_000).CLAUDE_CODE_AUTO_COMPACT_WINDOW, "1000000");
});
