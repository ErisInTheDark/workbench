/*
 * No production exports. Tests protect that a Codex rollout yields the system prompt, tool list and context messages Codex sent for
 * the session's current prefix: the latest prefix wins after a resume, and unreadable lines never fail the read.
 */
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import WorkbenchTemporaryDirectory from "workbench-shared/WorkbenchTemporaryDirectory";
import { parseCodexSentPrompt, readCodexSentPrompt } from "./codex-sent-prompt";

const line = (type: string, payload: object) => JSON.stringify({ timestamp: "2026-12-05T00:00:00Z", type, payload });
const message = (role: string, text: string) => line("response_item", {
  type: "message", role, content: [{ type: role === "assistant" ? "output_text" : "input_text", text }],
});
const tools = (...names: string[]) => line("response_item", {
  type: "additional_tools", id: "at", role: "developer",
  tools: [
    { type: "namespace", name: "functions", description: "", tools: names.map(name => ({ type: "function", name, description: `${name} spec` })) },
    { type: "namespace", name: "mcp__wbex", description: "", tools: [{ type: "function", name: "thread_state", description: "wb" }] },
  ],
});

test("a rollout yields the system prompt, tools by namespace and the context messages before the first input", () => {
  const sent = parseCodexSentPrompt([
    line("session_meta", { id: "native", base_instructions: { text: "BASE" } }),
    line("event_msg", { type: "task_started" }),
    tools("exec", "view_image"),
    message("developer", "BASE"),
    message("developer", "DEVELOPER"),
    message("user", "<environment_context>cwd</environment_context>"),
    line("world_state", {}),
    message("user", "hello"),
  ], "rollout.jsonl");
  assert.equal(sent?.system, "BASE");
  assert.deepEqual(sent?.tools.map(tool => `${tool.namespace}.${tool.name}`), ["functions.exec", "functions.view_image", "mcp__wbex.thread_state"]);
  assert.match(sent?.tools[0]?.spec ?? "", /exec spec/u);
  assert.deepEqual(sent?.messages, [
    { role: "developer", text: "BASE" },
    { role: "developer", text: "DEVELOPER" },
    { role: "user", text: "<environment_context>cwd</environment_context>" },
  ]);
});

test("a resumed session's latest prefix replaces the earlier one, and unreadable lines are skipped", () => {
  const sent = parseCodexSentPrompt([
    line("session_meta", { id: "native", base_instructions: { text: "BASE" } }),
    tools("exec"),
    message("developer", "OLD"),
    line("turn_context", {}),
    "not json",
    line("response_item", { type: "unknown_shape" }),
    message("assistant", "reply"),
    tools("exec", "wait"),
    message("developer", "NEW"),
    line("turn_context", {}),
  ], "rollout.jsonl");
  assert.deepEqual(sent?.tools.filter(tool => tool.namespace === "functions").map(tool => tool.name), ["exec", "wait"]);
  assert.deepEqual(sent?.messages, [{ role: "developer", text: "NEW" }]);
});

test("a rollout with no recorded prefix yields nothing", () => {
  assert.equal(parseCodexSentPrompt(["garbage", line("event_msg", {})], "rollout.jsonl"), null);
});

test("reading a rollout file streams it into the same result", async context => {
  const temporary = await WorkbenchTemporaryDirectory.create("workbench-codex-sent-prompt-");
  context.after(() => temporary.dispose());
  const file = path.join(temporary.path, "rollout.jsonl");
  await fs.writeFile(file, [line("session_meta", { base_instructions: { text: "BASE" } }), tools("exec"), message("developer", "DEV")].join("\n"), "utf8");
  const sent = await readCodexSentPrompt(file, new AbortController().signal);
  assert.equal(sent?.source, file);
  assert.deepEqual(sent?.messages, [{ role: "developer", text: "DEV" }]);
});
