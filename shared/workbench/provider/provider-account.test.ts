/*
 * No production exports. Regression wards for what counts as an account's usage cap and when it lifts, and for which
 * source a model spends.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkbenchAccountLimits, type WorkbenchRateLimitSnapshot, type WorkbenchRateLimitWindow } from "./provider-account.ts";

const window = (usedPercent: number, resetsAt: number | null, extra: Partial<WorkbenchRateLimitWindow> = {}): WorkbenchRateLimitWindow =>
  ({ key: "5h", label: "5h", usedPercent, durationMins: 300, resetsAt, refill: null, ...extra });

function snapshot(windows: WorkbenchRateLimitWindow[], extra: Partial<WorkbenchRateLimitSnapshot> = {}): WorkbenchRateLimitSnapshot {
  return { limitId: "codex", limitName: null, windows, extraCredits: null, capped: false, stale: false, ...extra };
}

const go = { fingerprint: "a".repeat(16), label: null };
const commandCode = { fingerprint: "b".repeat(16), label: null };
const sourced = (limitId: string) => snapshot([window(10, 20)], { limitId });
const openCodeLimits: WorkbenchAccountLimits = {
  sources: [{ rateLimits: sourced("opencode-go"), identity: go }, { rateLimits: sourced("commandcode"), identity: commandCode }],
  preferredLimitId: "opencode-go",
  limitIdByModelProvider: { "opencode-go": "opencode-go", commandcode: "commandcode" },
};

test("a model spends the quota of its own provider, with that source's account", () => {
  const selected = WorkbenchAccountLimits.select(openCodeLimits, { model: "commandcode/vendor/model-with/slashes" });
  assert.equal(selected?.limitId, "commandcode");
  assert.equal(selected?.identity, commandCode);
  assert.equal(WorkbenchAccountLimits.select(openCodeLimits, { model: "opencode-go/kimi" })?.identity, go);
});

test("models of providers without reported quota, or with a disconnected source, show none", () => {
  assert.equal(WorkbenchAccountLimits.select(openCodeLimits, { model: "anthropic/claude" }), null);
  assert.equal(WorkbenchAccountLimits.select(openCodeLimits, { model: "" }), null);
  const goOnly = { ...openCodeLimits, sources: openCodeLimits.sources.slice(0, 1) };
  assert.equal(WorkbenchAccountLimits.select(goOnly, { model: "commandcode/model" }), null);
});

test("model-independent limits keep the preferred source, else the first", () => {
  const limits: WorkbenchAccountLimits = {
    sources: [{ rateLimits: sourced("codex"), identity: go }, { rateLimits: sourced("other"), identity: go }],
    preferredLimitId: "other", limitIdByModelProvider: null,
  };
  assert.equal(WorkbenchAccountLimits.select(limits, { model: "gpt" })?.limitId, "other");
  assert.equal(WorkbenchAccountLimits.select({ ...limits, preferredLimitId: "missing" })?.limitId, "codex");
  assert.equal(WorkbenchAccountLimits.select({ ...limits, sources: [] }), null);
});

test("below every window is no cap", () => {
  assert.equal(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot([window(99, 10), window(10, 20, { key: "weekly" })]) }), null);
});

test("quota returns only once the latest exhausted window resets", () => {
  const rateLimits = snapshot([window(100, 10), window(100, 20, { key: "weekly" }), window(50, 30, { key: "monthly" })]);
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits }), { resumeAt: 20 });
});

test("a cap reported without any reset time is still a cap", () => {
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot([window(100, null)]) }), { resumeAt: null });
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot([], { capped: true }) }), { resumeAt: null });
});
