/*
 * No production exports. Tests protect reading `agy usage --json`: signed-out and broken runs are told apart, remaining fractions
 * become used percent, an untouched bucket's epoch reset reads as not started, Gemini windows meter only Gemini models, and the
 * account email comes from agy's log; a collapsed context reads as agy's own compaction.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { antigravityAccountLimits, antigravitySelfCompacted, readAntigravityUsage } from "./antigravity-usage";

test("only a large context collapsing below half reads as agy's own compaction", () => {
  assert.equal(antigravitySelfCompacted(400_000, 60_000), true);
  assert.equal(antigravitySelfCompacted(400_000, 250_000), false, "ordinary shrinking is no compaction");
  assert.equal(antigravitySelfCompacted(20_000, 4_000), false, "a small session's churn is no compaction");
  assert.equal(antigravitySelfCompacted(null, 4_000), false, "a first report has nothing to fall from");
});

const report = JSON.stringify({
  status: "SUCCESS",
  command: { name: "usage", data: { groups: [
    { name: "Gemini models", buckets: [
      { id: "gemini-5h", window: "5h", remaining_fraction: 0.25, reset_time: "2026-12-29T10:00:00Z" },
      { id: "gemini-week", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
    ] },
    { name: "Claude and GPT models", buckets: [{ id: "3p-5h", window: "5h", remaining_fraction: 0.5 }] },
  ] } },
});

test("signed-out and failing runs are told apart", () => {
  assert.deepEqual(readAntigravityUsage({ exitCode: 1, stdout: "", stderr: "Please sign in first." }), { kind: "signedOut" });
  assert.equal(readAntigravityUsage({ exitCode: 2, stdout: "", stderr: "boom" }).kind, "unreadable");
  assert.equal(readAntigravityUsage({ exitCode: 0, stdout: "not json", stderr: "" }).kind, "unreadable");
});

test("quota groups map into account limits, Gemini preferred and scoped to Gemini models", () => {
  const usage = readAntigravityUsage({ exitCode: 0, stdout: report, stderr: "" },
    "I1229 server_oauth.go:88] applyAuthResult: email=me@example.com, authMethod=oauth");
  assert.equal(usage.kind, "usage");
  if (usage.kind !== "usage") return;
  assert.equal(usage.email, "me@example.com");
  const [gemini, other] = usage.groups;
  assert.deepEqual(gemini.windows.map(window => [window.usedPercent, window.resetsAt, window.models]), [
    [75, Date.parse("2026-12-29T10:00:00Z"), "Gemini"],
    [0, null, "Gemini"],
  ]);
  assert.equal(other.windows[0].models, undefined, "another family is never held by Gemini's quota");
  const limits = antigravityAccountLimits(usage);
  assert.equal(limits.preferredLimitId, `antigravity-${gemini.key}`);
  assert.equal(limits.sources.length, 2);
  assert.equal(limits.sources[0].identity?.label, "me@example.com");
});
