/*
 * No production exports. Tests protect naming a quota source without repeating its harness, saying which harness reaches
 * it otherwise, and showing purchased credits at a glance. Keywords: rate limit, label, test.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { formatRateLimitCredits, formatRateLimitIdentity } from "./rate-limit-display.ts";

test("rate-limit identity suppresses duplicate provider names and names the harness that reaches another source", () => {
  assert.deepEqual(formatRateLimitIdentity("codex", "codex", null), { name: "Codex", via: null });
  assert.deepEqual(formatRateLimitIdentity("codex", "codex", "codex"), { name: "Codex", via: null });
  assert.deepEqual(formatRateLimitIdentity("codex", "account", "Team quota"), { name: "Team quota", via: "Codex" });
  assert.deepEqual(formatRateLimitIdentity("opencode", "opencode-go", "OpenCode Go"), { name: "OpenCode Go", via: null });
  assert.deepEqual(formatRateLimitIdentity("opencode", "synthetic", "Synthetic"), { name: "Synthetic", via: "OpenCode" });
});

test("an unrounded credit balance compacts, and no balance shows nothing", () => {
  const large = formatRateLimitCredits(58442.5994037500) ?? "";
  assert.match(large, / extra credits$/u);
  assert.doesNotMatch(large, /\d{4}|5994/u, "the provider's raw precision never shows");
  assert.equal(formatRateLimitCredits(0), null);
  assert.equal(formatRateLimitCredits(null), null);
});
