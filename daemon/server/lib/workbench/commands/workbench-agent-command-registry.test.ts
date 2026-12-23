/*
 * No production exports. Tests protect that every command's input lists as a real MCP object schema, and that asking
 * commands take the one away confirmation field the away error names.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { normalizeObjectSchema } from "@modelcontextprotocol/sdk/server/zod-compat.js";
import { z } from "workbench-shared/schema";
import { ConfirmBlockUntilUserAvailabilityBodyField } from "workbench-shared/workbench/thread/user-availability";
import { listWorkbenchAgentCommands } from "./workbench-agent-command-registry";

test("every command input reduces to an object schema, so no tool silently lists as taking no arguments", () => {
  const unlisted = listWorkbenchAgentCommands([], "agent")
    .filter(command => !normalizeObjectSchema(command.inputSchema))
    .map(command => command.words.join(" "));
  assert.deepEqual(unlisted, []);
});

test("asking commands confirm an away user through the shared tool field, never the request-body key", () => {
  const bodyKey = Object.keys(ConfirmBlockUntilUserAvailabilityBodyField)[0]!;
  const misnamed = listWorkbenchAgentCommands([], "agent")
    .filter(command => command.inputSchema instanceof z.ZodObject && bodyKey in command.inputSchema.shape)
    .map(command => command.words.join(" "));
  assert.deepEqual(misnamed, []);
});
