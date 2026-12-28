/*
 * No exports. Protect explicit per-provider mode consent (Antigravity fake only) and the compaction route before a scenario reaches
 * the trusted daemon.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseThreadTestArguments } from "./thread-test-arguments";

test("thread scenario requires explicit provider modes and runs warm compaction unless told otherwise", () => {
  const warm = (providers: object) => ({ providers, compaction: "warm" });
  assert.deepEqual(parseThreadTestArguments(["--codex=paid"]), warm({ codex: "paid" }));
  assert.deepEqual(parseThreadTestArguments(["--opencode=fake"]), warm({ opencode: "fake" }));
  assert.deepEqual(parseThreadTestArguments(["--claude=fake"]), warm({ claude: "fake" }));
  assert.deepEqual(parseThreadTestArguments(["--", "--codex=paid", "--opencode=fake"]), warm({ codex: "paid", opencode: "fake" }));
  assert.deepEqual(parseThreadTestArguments(["--opencode=paid", "--codex=fake"]), warm({ codex: "fake", opencode: "paid" }));
  assert.deepEqual(parseThreadTestArguments(["--compaction=cold", "--claude=fake"]), { providers: { claude: "fake" }, compaction: "cold" });
  assert.deepEqual(parseThreadTestArguments(["--antigravity=fake", "--codex=fake"]), warm({ antigravity: "fake", codex: "fake" }));
  for (const args of [
    [], ["--codex"], ["--opencode"], ["--codex", "--paid"], ["--antigravity=paid"],
    ["--codex=free"], ["--codex=paid", "--codex=fake"],
    ["--codex=paid", "--opencode=fake", "--codex=fake"],
    ["--codex=paid", "--", "--opencode=fake"], ["--other=fake"],
    ["--compaction=cold"], ["--codex=fake", "--compaction=hot"], ["--codex=fake", "--compaction=cold", "--compaction=warm"],
  ]) assert.throws(() => parseThreadTestArguments(args), JSON.stringify(args));
});
