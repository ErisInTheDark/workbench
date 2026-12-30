/*
 * No production exports. Regression wards for reading Codex's wire limits into keyed, ms-timed windows, and whether
 * credits carry turns past them.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { codexAccountLimits, codexRateLimitSnapshot } from "./codex-rate-limits";

const wire = (limitId: string | null, extra: object = {}) => ({
  limitId, limitName: null, normalModelSlug: null,
  primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1_000 },
  secondary: { usedPercent: 62, windowDurationMins: 10_080, resetsAt: 2_000 },
  credits: { hasCredits: true, unlimited: false, balance: "58442.5994037500" },
  individualLimit: null, spendControlReached: null, planType: "pro", rateLimitReachedType: null,
  ...extra,
});

test("windows are keyed by what they are and timed in ms", () => {
  const snapshot = codexRateLimitSnapshot(wire("codex"));
  assert.deepEqual(snapshot?.windows.map(({ key, label, resetsAt }) => ({ key, label, resetsAt })), [
    { key: "5h", label: "5h", resetsAt: 1_000_000 },
    { key: "weekly", label: "Weekly", resetsAt: 2_000_000 },
  ]);
  assert.equal(snapshot?.extraCredits, 58442.5994037500);
});

test("credits carry turns past spent windows only while the account has them", () => {
  assert.equal(codexRateLimitSnapshot(wire("codex"))?.extraUsage, true);
  assert.equal(codexRateLimitSnapshot(wire("codex", { credits: { hasCredits: false, unlimited: true, balance: null } }))?.extraUsage, true);
  assert.equal(codexRateLimitSnapshot(wire("codex", { credits: { hasCredits: false, unlimited: false, balance: "0" } }))?.extraUsage, false);
  assert.equal(codexRateLimitSnapshot(wire("codex", { credits: null }))?.extraUsage, false);
});

test("an unfamiliar window length keeps its own key, and a reported limit caps", () => {
  const snapshot = codexRateLimitSnapshot(wire("codex", {
    primary: { usedPercent: 10, windowDurationMins: 1_440, resetsAt: null }, secondary: null, rateLimitReachedType: "rate_limit_reached",
  }));
  assert.deepEqual(snapshot?.windows.map(({ key, label }) => ({ key, label })), [{ key: "1440m", label: "1d" }]);
  assert.equal(snapshot?.capped, true);
});

test("named buckets each become a source read by the signed-in account, without duplicating the default", () => {
  const identity = { fingerprint: "a".repeat(16), label: "me@example.com" };
  const limits = codexAccountLimits({ rateLimits: wire("codex"), rateLimitsByLimitId: { codex: wire("codex"), other: wire("other") } }, identity);
  assert.deepEqual(limits.sources.map(({ rateLimits, identity: owner }) => [rateLimits.limitId, owner]), [["codex", identity], ["other", identity]]);
  assert.equal(limits.preferredLimitId, "codex");
  assert.deepEqual(codexAccountLimits({ rateLimits: wire(null), rateLimitsByLimitId: null }, null).sources.map(({ rateLimits }) => rateLimits.limitId), ["codex"]);
});
