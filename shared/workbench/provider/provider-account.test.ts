/*
 * No production exports. Regression wards for what counts as an account's usage cap and when it lifts, and for which
 * snapshot a model spends.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { WorkbenchAccountLimits, type WorkbenchRateLimitSnapshot, type WorkbenchRateLimitWindow } from "./provider-account.ts";

function snapshot(windows: Partial<Pick<WorkbenchRateLimitSnapshot, "primary" | "secondary" | "tertiary" | "rateLimitReachedType">>): WorkbenchRateLimitSnapshot {
  return {
    limitId: null, limitName: null, primary: null, secondary: null, credits: null, individualLimit: null,
    spendControlReached: null, planType: null, rateLimitReachedType: null, ...windows,
  };
}
const window = (usedPercent: number, resetsAt: number | null): WorkbenchRateLimitWindow => ({ usedPercent, windowDurationMins: 300, resetsAt });

const go ={ fingerprint: "a".repeat(16), label: null };
const commandCode = { fingerprint: "b".repeat(16), label: null };
function sourced(limitId: string) {
  return { ...snapshot({ primary: window(10, 20) }), limitId };
}
const openCodeLimits: WorkbenchAccountLimits = {
  preferredLimitId: "opencode-go",
  rateLimits: sourced("opencode-go"),
  rateLimitsByLimitId: { "opencode-go": sourced("opencode-go"), commandcode: sourced("commandcode") },
  identity: go,
  identitiesByLimitId: { "opencode-go": go, commandcode: commandCode },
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
  const goOnly = { ...openCodeLimits, rateLimitsByLimitId: { "opencode-go": sourced("opencode-go") } };
  assert.equal(WorkbenchAccountLimits.select(goOnly, { model: "commandcode/model" }), null);
});

test("model-independent limits keep the preferred snapshot, whatever the model", () => {
  const limits: WorkbenchAccountLimits = {
    preferredLimitId: "other", rateLimits: sourced("codex"),
    rateLimitsByLimitId: { codex: sourced("codex"), other: sourced("other") }, identity: go,
  };
  assert.equal(WorkbenchAccountLimits.select(limits, { model: "gpt" })?.limitId, "other");
  assert.equal(WorkbenchAccountLimits.select({ ...limits, preferredLimitId: "missing" })?.limitId, "codex");
  assert.equal(WorkbenchAccountLimits.select({ ...limits, preferredLimitId: null })?.rateLimits, limits.rateLimits);
});

test("below every window is no cap", () => {
  assert.equal(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot({ primary: window(99, 10), secondary: window(10, 20) }) }), null);
});

test("quota returns only once the latest exhausted window resets", () => {
  const rateLimits = snapshot({ primary: window(100, 10), secondary: window(100, 20), tertiary: window(50, 30) });
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits }), { resumeAt: 20_000 });
});

test("a cap reported without any reset time is still a cap", () => {
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot({ primary: window(100, null) }) }), { resumeAt: null });
  assert.deepEqual(WorkbenchAccountLimits.usageCap({ rateLimits: snapshot({ rateLimitReachedType: "rate_limit_reached" }) }), { resumeAt: null });
});
