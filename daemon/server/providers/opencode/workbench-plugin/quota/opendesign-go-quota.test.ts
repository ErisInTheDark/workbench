/*
 * No production exports. Regression wards for reading OpenDesign Go's plan windows from the real snapshot shape, and for
 * failing without leaking keys when the connection cannot read them.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectionInfo } from "@opencode/client";
import { readOpenDesignGoQuota } from "./opendesign-go-quota";

const connection = { type: "credential", id: "cred_1" } as ConnectionInfo;
const account = async () => ({
  token: "sk-amr-runtime", type: "oauth" as const, connection,
  metadata: { control: "vela_ctrl_secret", email: "me@example.com", uid: "u1" },
});

/** The live snapshot's parts the reader uses, beside fields it ignores. */
const SNAPSHOT = {
  billing: { billingState: "active", planId: "go" },
  owner: { workspaceMemberId: "m1", displayName: "Chiri" },
  wallet: { balanceUsd: "1.2000", expiresAt: "2026-12-03T04:53:35.797Z" },
  designPlanWindows: [
    { kind: "5h", windowStart: "2026-11-30T14:54:57.000Z", resetsAt: "2026-11-30T19:54:57.000Z", remainingCredits: "37500", limitCredits: "50000" },
    { kind: "7d", windowStart: "2026-11-30T04:54:57.000Z", resetsAt: "2026-12-07T04:54:57.000Z", remainingCredits: "150000", limitCredits: "150000" },
  ],
};

function controlPlane(snapshot: () => Response, workspace = () => Response.json({ activeWorkspaceId: "ws 1" })) {
  const sent: { url: string; headers: Headers }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    sent.push({ url: String(input), headers: new Headers(init?.headers) });
    return String(input).endsWith("/workspaces/current") ? workspace() : snapshot();
  };
  return { sent, fetcher };
}

test("reads each plan window's length, use and reset, and the wallet, for the active workspace", async () => {
  const { sent, fetcher } = controlPlane(() => Response.json(SNAPSHOT));
  const result = await readOpenDesignGoQuota({ fetch: fetcher, now: () => 7, resolveCredential: account });
  assert.ok(result.ok);
  assert.deepEqual(result.quota.windows, [
    { durationMins: 300, usedPercent: 25, resetsAt: Date.parse("2026-11-30T19:54:57.000Z") },
    { durationMins: 10_080, usedPercent: 0, resetsAt: Date.parse("2026-12-07T04:54:57.000Z") },
  ]);
  assert.equal(result.quota.walletUsd, 1.2);
  assert.equal(result.quota.accountLabel, "me@example.com");
  assert.ok(sent[1]!.url.endsWith("/api/v1/workspaces/ws%201/billing/snapshot"));
  assert.equal(sent[1]!.headers.get("x-vela-workspace-id"), "ws 1");
  assert.equal(sent[1]!.headers.get("authorization"), "Bearer vela_ctrl_secret");
  assert.ok(!/vela_ctrl_secret|sk-amr-runtime/u.test(JSON.stringify(result)), "keys never leave the companion");
});

test("an API key connection has no plan reads, so usage is a quiet credential failure", async () => {
  const { sent, fetcher } = controlPlane(() => Response.json(SNAPSHOT));
  const result = await readOpenDesignGoQuota({
    fetch: fetcher, resolveCredential: async () => ({ token: "sk-amr-key", type: "key", metadata: {}, connection }),
  });
  assert.equal(!result.ok && result.error.kind, "credential");
  assert.equal(sent.length, 0);
});

test("a rejected sign-in asks to sign in again; a snapshot without windows or wallet is invalid", async () => {
  const rejected = await readOpenDesignGoQuota({
    fetch: controlPlane(() => Response.json(SNAPSHOT), () => new Response("{}", { status: 401 })).fetcher, resolveCredential: account,
  });
  assert.equal(!rejected.ok && rejected.error.message, "Open Design rejected the account sign-in; sign in again.");
  const empty = await readOpenDesignGoQuota({ fetch: controlPlane(() => Response.json({ billing: {} })).fetcher, resolveCredential: account });
  assert.equal(!empty.ok && empty.error.kind, "response");
});
