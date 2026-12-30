/*
 * No production exports. Regression wards for what counts as an account's usage cap (extra usage included) and when it lifts, for which
 * source and windows a model spends, and for how much of a wider window an allowance inside it may still take.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkbenchAccountLimits, WorkbenchRateLimitWindow, type WorkbenchRateLimitSnapshot } from "./provider-account.ts";

const window = (usedPercent: number, resetsAt: number | null, extra: Partial<WorkbenchRateLimitWindow> = {}): WorkbenchRateLimitWindow =>
  ({ key: "5h", label: "5h", usedPercent, durationMins: 300, resetsAt, refill: null, ...extra });

function snapshot(windows: WorkbenchRateLimitWindow[], extra: Partial<WorkbenchRateLimitSnapshot> = {}): WorkbenchRateLimitSnapshot {
  return { limitId: "codex", limitName: null, windows, extraCredits: null, extraUsage: false, capped: false, stale: false, ...extra };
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

const fable = (usedPercent: number, resetsAt: number | null = 40) =>
  window(usedPercent, resetsAt, { key: "weekly-fable", label: "Fable", durationMins: 10_080, models: "Fable", within: { key: "weekly", percent: 50 } });

test("a spent model allowance caps only the models that spend it", () => {
  const rateLimits = snapshot([window(40, 10), window(60, 40, { key: "weekly" }), fable(100)]);
  assert.equal(WorkbenchAccountLimits.usageCap({ rateLimits }, { model: "claude-sonnet-5" }), null);
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits }, { model: "claude-fable-5-2" }), { resumeAt: 40 });
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits }), { resumeAt: 40 }, "an unknown model may be the one it stops");
  const everyone = snapshot([window(100, 10), fable(100)]);
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: everyone }, { model: "claude-sonnet-5" }), { resumeAt: 10 }, "its own windows still cap it");
});

test("an allowance's open share of the wider window is never more than that window has left", () => {
  const weekly = (usedPercent: number) => window(usedPercent, 40, { key: "weekly" });
  assert.equal(WorkbenchRateLimitWindow.openShare(fable(20), weekly(22)), 40);
  assert.equal(WorkbenchRateLimitWindow.openShare(fable(60), weekly(88)), 12);
  assert.equal(WorkbenchRateLimitWindow.openShare(fable(100), weekly(64)), 0);
  assert.equal(WorkbenchRateLimitWindow.openShare(window(30, 10), weekly(10)), 70, "a window within none is counted whole");
});

const extraWindow = (usedPercent: number) => window(usedPercent, null, { key: "extra", label: "Extra usage", durationMins: 43_200, extra: true });

test("extra usage lets turns past exhausted included windows, but never past the provider's own refusal", () => {
  const spent = [window(100, 10), extraWindow(20)];
  assert.equal(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot(spent, { extraUsage: true }) }), null);
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot(spent, { extraUsage: true, capped: true }) }), { resumeAt: 10 });
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot(spent) }), { resumeAt: 10 }, "without extra usage the window caps");
});

test("a spent extra-usage allowance caps nothing by itself", () => {
  assert.equal(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot([window(30, 10), extraWindow(100)]) }), null);
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot([window(100, 10), extraWindow(100)]) }), { resumeAt: 10 });
});

test("a cap reported without any reset time is still a cap", () => {
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot([window(100, null)]) }), { resumeAt: null });
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot([], { capped: true }) }), { resumeAt: null });
});
