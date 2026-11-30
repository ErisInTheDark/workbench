/*
 * No production exports. Regression wards for reading Synthetic's weekly bucket from its real response shape, and for
 * failing without leaking or guessing when it cannot.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectionInfo } from "@opencode/client";
import { readSyntheticQuota } from "./synthetic-quota";

const credential = async () => ({
  token: "syn_secret", type: "key" as const, metadata: {}, connection: { type: "credential", id: "cred_1" } as ConnectionInfo,
});
const respond = (status: number, body: unknown): typeof fetch => async () => new Response(JSON.stringify(body), { status });

/** Synthetic's live response: a legacy request counter, search quota, and the weekly bucket that limits turns. */
const LIVE = {
  subscription: { limit: 500, requests: 0, renewsAt: "2026-11-18T14:09:54.832Z" },
  search: { hourly: { limit: 250, requests: 0, renewsAt: "2026-11-18T10:09:54.833Z" } },
  planWeeklyLimit: { nextRegenAt: "2026-11-18T12:18:47.000Z", percentRemaining: 98.89570119999999, nextRegenPercent: 2 },
};

test("reads the weekly bucket as use, next refill and refill share", async () => {
  const result = await readSyntheticQuota({ fetch: respond(200, LIVE), now: () => 7, resolveCredential: credential });
  assert.ok(result.ok);
  assert.equal(Math.round(result.quota.weekly.usedPercent * 100) / 100, 1.1);
  assert.equal(result.quota.weekly.nextRefillAt, Date.parse("2026-11-18T12:18:47.000Z"));
  assert.equal(result.quota.weekly.refillPercent, 2);
  assert.ok(!JSON.stringify(result).includes("syn_secret"), "the key never leaves the companion");
});

test("a response without the weekly bucket is invalid, not an empty bucket", async () => {
  const { planWeeklyLimit: _, ...legacy } = LIVE;
  const result = await readSyntheticQuota({ fetch: respond(200, legacy), resolveCredential: credential });
  assert.deepEqual(result, { ok: false, error: { kind: "response", message: "Synthetic returned invalid quota data." } });
});

test("a rejected key and a missing credential fail as such", async () => {
  const rejected = await readSyntheticQuota({ fetch: respond(401, {}), resolveCredential: credential });
  assert.equal(!rejected.ok && rejected.error.message, "Synthetic rejected its API key.");
  const missing = await readSyntheticQuota({ fetch: respond(200, LIVE), resolveCredential: async () => undefined });
  assert.equal(!missing.ok && missing.error.kind, "credential");
});
