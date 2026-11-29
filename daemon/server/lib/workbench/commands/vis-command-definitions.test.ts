/* No production exports. Protect parity between CLI and MCP markup checks and check views, and that a check's overrides reach the page as the JSON text it holds. */
import assert from "node:assert/strict";
import { test } from "node:test";
import { visCheckView, WORKBENCH_VIS_COMMANDS } from "./vis-command-definitions";

const context = { callerHarness: "codex", callerThreadId: "thread", cwd: ".", knownToolIds: new Set<string>(), workbenchOrigin: null, workbenchRoot: false };

test("a vis screenshot's view sends the same request from CLI and MCP, and the page gets each override as JSON text", async () => {
  const command = WORKBENCH_VIS_COMMANDS.find(entry => entry.words.join(" ") === "vis screenshot");
  assert.ok(command);
  const controls = { "closed record": "line", open: true, picks: { a: 1 } };
  const fromCli = await command.buildRequestFromCli(
    ["--controls-json", JSON.stringify(controls), "--color-scheme", "dark", "--as-user", "mock.tsx"], context,
  );
  assert.deepEqual(fromCli, await command.buildRequestFromJson({ path: "mock.tsx", controls, colorScheme: "dark", asUser: true }, context));
  assert.deepEqual(visCheckView({ controls, colorScheme: "dark", asUser: true }), {
    controls: { "closed record": "\"line\"", open: "true", picks: "{\"a\":1}" }, colorScheme: "dark", asUser: true,
  });
  await assert.rejects(command.buildRequestFromCli(["--color-scheme", "sepia", "mock.tsx"], context), /light or dark/u);
  await assert.rejects(command.buildRequestFromCli(["--controls-json", "[1]", "mock.tsx"], context), /control id/u);
});

test("vis markup test sends the same request from CLI and MCP", async () => {
  const command = WORKBENCH_VIS_COMMANDS.find(entry => entry.words.join(" ") === "vis test");
  assert.ok(command);
  const markup = '<TrelloCard labels={[1, 3]} content="hello" />';
  assert.deepEqual(
    await command.buildRequestFromCli(["--markup", markup], context),
    await command.buildRequestFromJson({ markup }, context),
  );
  await assert.rejects(command.buildRequestFromJson({ markup: "" }, context));
});
