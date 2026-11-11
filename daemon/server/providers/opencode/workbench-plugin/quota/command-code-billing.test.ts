/* No production exports. Tests protect Command Code billing normalisation against partial and drifting responses. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  commandCodeQuota,
  readCommandCodeAccount,
  readCommandCodeSubscription,
  readCommandCodeUsage,
  requestCommandCodeBilling,
} from "./command-code-billing";

const base = { accountFingerprint: "f".repeat(32), accountLabel: null, observedAt: 1, stale: false, previous: null };

test("rolling windows measure credit value against their live cap, and an unknown cap is no window", () => {
  const usage = readCommandCodeUsage({
    windowLimits: {
      limited: true,
      fiveHour: { used: 1.5, cap: 6, resetAt: 1_800_000_000 },
      weekly: { used: 2, cap: 0, resetAt: 1_800_000_000_000 },
    },
  }, undefined);
  assert.deepEqual(usage.fiveHour, { usedPercent: 25, resetsAt: 1_800_000_000_000 }, "seconds read as milliseconds");
  assert.equal(usage.weekly, null, "a zero cap is unknown, never 0% used");
  const over = readCommandCodeUsage({ windowLimits: { fiveHour: { used: 9, cap: 6, resetAt: 0 } } }, undefined);
  assert.deepEqual(over.fiveHour, { usedPercent: 100, resetsAt: null }, "0 marks an inactive window");
});

test("the monthly pool is spent plus remaining in one cycle, renewing at the real period end", () => {
  const usage = readCommandCodeUsage({ credits: { monthlyCredits: 30, purchasedCredits: 12.5 } }, { totalMonthlyCredits: 10 });
  const subscription = readCommandCodeSubscription({
    data: { status: "active", planId: "individual-pro-v1", currentPeriodStart: "2026-11-01T00:00:00Z", currentPeriodEnd: "2026-12-01T00:00:00Z" },
  });
  const quota = commandCodeQuota({ ...base, subscription, usage });
  assert.deepEqual(quota.monthly, { usedPercent: 25, renewsAt: Date.parse("2026-12-01T00:00:00Z"), periodMins: 30 * 24 * 60 });
  assert.equal(quota.purchasedCredits, 12.5, "extra credits stay separate");
  assert.equal(quota.plan, "pro-v1");
  const exhausted = commandCodeQuota({ ...base, subscription, usage: readCommandCodeUsage({ credits: { monthlyCredits: 0 } }, { totalMonthlyCredits: 40 }) });
  assert.equal(exhausted.monthly?.usedPercent, 100);
  const half = commandCodeQuota({ ...base, subscription, usage: readCommandCodeUsage({ credits: { monthlyCredits: 30 } }, undefined) });
  assert.equal(half.monthly, null, "one side of the pool alone is no allowance");
});

test("only plan-bearing subscriptions keep their plan", () => {
  for (const status of ["active", "trialing", "past_due"]) {
    assert.equal(readCommandCodeSubscription({ data: { status, planId: "max" } })?.plan, "max");
  }
  for (const status of ["canceled", "mystery", undefined]) {
    assert.equal(readCommandCodeSubscription({ data: { status, planId: "max" } })?.plan, null);
  }
  assert.equal(readCommandCodeSubscription({ data: null }), null);
});

test("pay-as-you-go accounts show balance without rolling windows", () => {
  const usage = readCommandCodeUsage({ windowLimits: { limited: false, fiveHour: { used: 1, cap: 2 } }, credits: { purchasedCredits: 4 } }, undefined);
  const quota = commandCodeQuota({ ...base, subscription: null, usage });
  assert.equal(quota.limited, false);
  assert.equal(quota.fiveHour, null);
  assert.equal(quota.purchasedCredits, 4);
});

test("drifted fields drop alone and unrefreshed facts keep the previous read", () => {
  const usage = readCommandCodeUsage({
    windowLimits: { fiveHour: { used: "lots", cap: 6 }, weekly: { used: 3, cap: 6, resetAt: "not a date" }, extra: true },
    credits: { monthlyCredits: "many", purchasedCredits: 2 },
  }, { totalMonthlyCredits: 5 });
  assert.equal(usage.fiveHour, null);
  assert.deepEqual(usage.weekly, { usedPercent: 50, resetsAt: null });
  assert.equal(usage.monthlyRemaining, undefined);
  assert.equal(usage.purchasedCredits, 2);
  const previous = commandCodeQuota({
    ...base, subscription: null,
    usage: readCommandCodeUsage({ windowLimits: { fiveHour: { used: 1, cap: 4 } }, credits: { monthlyCredits: 5 } }, { totalMonthlyCredits: 5 }),
  });
  const kept = commandCodeQuota({ ...base, subscription: null, usage: readCommandCodeUsage(undefined, undefined), stale: true, previous });
  assert.deepEqual(kept.fiveHour, previous.fiveHour);
  assert.deepEqual(kept.monthly, previous.monthly);
  assert.equal(kept.stale, true);
});

test("whoami names a private account by user and org, never by key", () => {
  assert.deepEqual(readCommandCodeAccount({ user: { id: "u1", userName: "eris" }, org: { id: "o1" } }),
    { identity: "u1\0o1", orgId: "o1", label: "eris" });
  assert.deepEqual(readCommandCodeAccount({ user: {}, org: null }), { identity: null, orgId: null, label: null });
  assert.equal(readCommandCodeAccount({ success: false }), null);
});

test("billing requests send only the bearer key and never echo it or upstream bodies", async () => {
  const signal = new AbortController().signal;
  const ok = await requestCommandCodeBilling({
    token: "SECRET", path: "/alpha/billing/credits", query: { orgId: "o1", since: null }, signal,
    fetch: async (url, init) => {
      assert.equal(String(url), "https://api.commandcode.ai/alpha/billing/credits?orgId=o1");
      assert.deepEqual(Object.fromEntries(new Headers(init?.headers)), { authorization: "Bearer SECRET" });
      return Response.json({ credits: {} });
    },
  });
  assert.ok(ok.ok);
  for (const [response, kind] of [
    [new Response("SECRET body", { status: 401 }), "rejected"],
    [new Response("SECRET body", { status: 403 }), "rejected"],
    [new Response("SECRET body", { status: 503 }), "failed"],
    [new Response("not json", { status: 200 }), "failed"],
  ] as const) {
    const outcome = await requestCommandCodeBilling({ token: "SECRET", path: "/alpha/x", signal, fetch: async () => response });
    assert.equal(outcome.ok, false);
    assert.equal(outcome.ok === false && outcome.kind, kind);
    assert.doesNotMatch(JSON.stringify(outcome), /SECRET/u);
  }
});
