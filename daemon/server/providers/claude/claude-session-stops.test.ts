/* No production exports. Tests protect which session log line a task slice reports as the provider's stop. */
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { readClaudeSessionLatestStop } from "./claude-session-stops";

const at = (seconds: number) => new Date(Date.UTC(2026, 10, 20, 12, 0, seconds)).toISOString();
const assistant = (seconds: number, message: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: "assistant", uuid: `a${seconds}`, timestamp: at(seconds), message, ...extra });

function log(lines: readonly string[]) {
  return {
    locate: async () => "session.jsonl",
    lines: () => createInterface({ input: Readable.from(lines.map(line => `${line}\n`)) }),
  };
}

const since = Date.parse(at(10));
const refusal = (category: string, explanation: string) => ({ stop_reason: "refusal", stop_details: { type: "refusal", category, explanation } });

test("the newest main-conversation refusal since the turn began is the stop, with its category and explanation", async () => {
  const stop = await readClaudeSessionLatestStop(log([
    assistant(5, refusal("bio", "before this turn")),
    assistant(12, refusal("cyber", "first")),
    assistant(14, { stop_reason: "end_turn" }),
    assistant(15, refusal("cyber", "a subagent's"), { isSidechain: true }),
    "not json",
    assistant(16, refusal("cyber", "latest")),
  ]), "session", since, new AbortController().signal);
  assert.deepEqual(stop, { provider: "Claude", category: "cyber", explanation: "latest" });
});

test("a refusal without stop details still reports the stop, and no refusal or no log reports none", async () => {
  assert.deepEqual(
    await readClaudeSessionLatestStop(log([assistant(12, { stop_reason: "refusal" })]), "session", since, new AbortController().signal),
    { provider: "Claude", category: null, explanation: null },
  );
  assert.equal(await readClaudeSessionLatestStop(log([assistant(12, { stop_reason: "end_turn" })]), "session", since, new AbortController().signal), null);
  assert.equal(await readClaudeSessionLatestStop({ ...log([]), locate: async () => null }, "session", since, new AbortController().signal), null);
});
