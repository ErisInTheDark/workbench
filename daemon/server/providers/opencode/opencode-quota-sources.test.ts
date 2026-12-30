/*
 * No production exports. Regression wards for keeping each OpenCode quota source separate, with its own account, and
 * for reading Synthetic's refilling bucket as one.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { WorkbenchAccountLimits } from "workbench-shared/workbench/provider/provider-account";
import { openCodeAccountLimits, readOpenCodeQuotaSources, type OpenCodeQuotaRpc } from "./opencode-quota-sources";
import { WorkbenchAccountDisconnectedError } from "../WorkbenchAccountLimitsController";

const goQuota = {
  ok: true as const,
  quota: {
    accountFingerprint: "a".repeat(32), accountLabel: "go@example.com", observedAt: 1,
    windows: {
      rolling: { percent: 12, resetsAt: 1_000, status: "ok" },
      weekly: { percent: 34, resetsAt: 2_000, status: "ok" },
      monthly: { percent: 56, resetsAt: 3_000, status: "limited" },
    },
  },
};
const commandCodeQuota = {
  ok: true as const,
  quota: {
    accountFingerprint: "b".repeat(32), accountLabel: "eris", observedAt: 1, stale: false, plan: "pro", limited: true,
    fiveHour: { usedPercent: 100, resetsAt: 4_000 }, weekly: null, monthly: { usedPercent: 25, renewsAt: 9_000, periodMins: 44_640 },
    purchasedCredits: 12.5,
  },
};
const syntheticQuota = {
  ok: true as const,
  quota: { accountFingerprint: "c".repeat(32), observedAt: 1, weekly: { usedPercent: 37, nextRefillAt: 5_000, refillPercent: 2 } },
};
const openDesignGoQuota = {
  ok: true as const,
  quota: {
    accountFingerprint: "d".repeat(32), accountLabel: "me@example.com", observedAt: 1, walletUsd: 1.2,
    windows: [{ durationMins: 300, usedPercent: 25, resetsAt: 6_000 }, { durationMins: 10_080, usedPercent: 0, resetsAt: 7_000 }],
  },
};
const disconnected = { ok: false as const, error: { kind: "credential" as const, message: "Command Code has no available credential." } };

function rpc(overrides: Partial<OpenCodeQuotaRpc> = {}): OpenCodeQuotaRpc {
  return {
    goQuota: async () => goQuota, commandCodeQuota: async () => commandCodeQuota, syntheticQuota: async () => syntheticQuota,
    openDesignGoQuota: async () => openDesignGoQuota,
    ...overrides,
  };
}

test("each source stays separate, with its own account, and a model spends its provider's", async () => {
  const limits = openCodeAccountLimits(await readOpenCodeQuotaSources(rpc()));
  const go = WorkbenchAccountLimits.select(limits, { model: "opencode-go/kimi" });
  const commandCode = WorkbenchAccountLimits.select(limits, { model: "commandcode/claude-sonnet-5-5" });
  assert.deepEqual(go?.rateLimits.windows.map(({ key }) => key), ["5h", "weekly", "monthly"]);
  assert.equal(go?.identity?.fingerprint, "a".repeat(32));
  assert.equal(commandCode?.identity?.fingerprint, "b".repeat(32));
  assert.deepEqual(commandCode?.rateLimits.windows.map(({ key, durationMins, resetsAt }) => ({ key, durationMins, resetsAt })), [
    { key: "5h", durationMins: 300, resetsAt: 4_000 },
    { key: "monthly", durationMins: 44_640, resetsAt: 9_000 },
  ], "an unknown window is absent, not 0%; the billing month keeps its real length");
  assert.equal(commandCode?.rateLimits.extraCredits, 12.5);
  assert.equal(commandCode?.rateLimits.extraUsage, true, "purchased credits carry turns past spent windows");
  assert.equal(limits.preferredLimitId, "opencode-go", "callers that cannot name a model keep Go");
});

test("Synthetic's weekly bucket refills in steps that regenerate the whole week", async () => {
  const limits = openCodeAccountLimits(await readOpenCodeQuotaSources(rpc()));
  const weekly = WorkbenchAccountLimits.select(limits, { model: "synthetic/hf:zai-org/GLM-5.2" })?.rateLimits.windows[0];
  assert.equal(weekly?.resetsAt, 5_000, "a refilling window's reset is its next refill");
  assert.deepEqual(weekly?.refill, { percent: 2, everyMins: 201.6 });
});

test("OpenDesign Go's plan windows land on the standard window kinds, with its wallet as extra credits", async () => {
  const limits = openCodeAccountLimits(await readOpenCodeQuotaSources(rpc()));
  const openDesign = WorkbenchAccountLimits.select(limits, { model: "opendesign-go/deepseek-v4.1-flash-eco" });
  assert.deepEqual(openDesign?.rateLimits.windows.map(({ key, usedPercent }) => ({ key, usedPercent })), [
    { key: "5h", usedPercent: 25 }, { key: "weekly", usedPercent: 0 },
  ]);
  assert.equal(openDesign?.rateLimits.extraCredits, 1.2);
  assert.equal(openDesign?.rateLimits.extraUsage, false, "its wallet is not known to carry turns past spent windows");
  assert.equal(openDesign?.identity?.label, "me@example.com");
});

test("one source failing, disconnected or missing from the companion leaves the others working", async () => {
  const logged: string[] = [];
  const log = (entry: { subject?: string }) => { logged.push(entry.subject ?? ""); };
  const missing = rpc({
    commandCodeQuota: async () => disconnected, syntheticQuota: async () => { throw new Error("unknown method"); },
    openDesignGoQuota: async () => disconnected,
  });
  const limits = openCodeAccountLimits(await readOpenCodeQuotaSources(missing, log));
  assert.deepEqual(limits.sources.map(({ rateLimits }) => rateLimits.limitId), ["opencode-go"]);
  assert.equal(WorkbenchAccountLimits.select(limits, { model: "commandcode/model" }), null);
  assert.deepEqual(logged, ["Synthetic quota read"], "a disconnected source is not a failure worth logging");
  const none = await readOpenCodeQuotaSources(
    rpc({
      goQuota: async () => disconnected, commandCodeQuota: async () => disconnected, syntheticQuota: async () => disconnected,
      openDesignGoQuota: async () => disconnected,
    }), log);
  assert.throws(() => openCodeAccountLimits(none), (error: unknown) =>
    error instanceof WorkbenchAccountDisconnectedError && /no available credential/u.test(error.message), "no connected account at all");
  assert.throws(() => openCodeAccountLimits([...none.slice(1), { ok: false, error: { kind: "request", message: "down" } }]),
    (error: unknown) => !(error instanceof WorkbenchAccountDisconnectedError), "a real failure still fails loudly");
});
