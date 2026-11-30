/* No production exports. Tests protect Command Code billing cadence, account isolation, staleness and disposal. */
import assert from "node:assert/strict";
import test from "node:test";
import type { ConnectionInfo } from "@opencode/client";
import CommandCodeQuotaController from "./CommandCodeQuotaController";

type Route = (url: URL) => Response | Promise<Response>;

const START = 1_800_000_000_000;

function harness(routes: Record<string, Route> = {}) {
  let now = START;
  let token: string | undefined = "key-a";
  const calls: string[] = [];
  const defaults: Record<string, Route> = {
    "/alpha/whoami": () => Response.json({ user: { id: token === "key-b" ? "u2" : "u1" }, org: null }),
    "/alpha/billing/subscriptions": () => Response.json({ data: { status: "active", planId: "pro", currentPeriodEnd: 9_000_000_000_000 } }),
    "/alpha/billing/credits": () => Response.json({
      windowLimits: { limited: true, fiveHour: { used: 1, cap: 4, resetAt: 5_000_000_000_000 } },
      credits: { monthlyCredits: 30, purchasedCredits: 2 },
    }),
    "/alpha/usage/summary": () => Response.json({ totalMonthlyCredits: 10 }),
  };
  const controller = new CommandCodeQuotaController({
    now: () => now,
    resolveCredential: async () => token ? { token, type: "key", metadata: {}, connection: { type: "credential", id: token } as ConnectionInfo } : undefined,
    fetch: (input, init) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      const signal = init!.signal!;
      return new Promise<Response>((resolve, reject) => {
        if (signal.aborted) return reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        Promise.resolve((routes[url.pathname] ?? defaults[url.pathname]!)(url)).then(resolve, reject);
      });
    },
  });
  return {
    controller, calls,
    advance: (ms: number) => { now += ms; },
    signIn: (next: string | undefined) => { token = next; },
  };
}

test("frequent daemon reads cost one billing refresh per five minutes", async () => {
  const { controller, calls, advance } = harness();
  const [first, second] = await Promise.all([controller.read(), controller.read()]);
  assert.ok(first.ok && second.ok);
  assert.equal(first.quota.fiveHour?.usedPercent, 25);
  assert.equal(calls.filter(path => path === "/alpha/billing/credits").length, 1, "concurrent reads share one refresh");
  advance(15_000);
  await controller.read();
  assert.equal(calls.filter(path => path === "/alpha/billing/credits").length, 1);
  advance(5 * 60_000);
  await controller.read();
  await controller.idle();
  await controller.read();
  assert.equal(calls.filter(path => path === "/alpha/billing/credits").length, 2);
  assert.equal(calls.filter(path => path === "/alpha/whoami").length, 1, "the account scope is kept for the same key");
  assert.equal(calls.filter(path => path === "/alpha/billing/subscriptions").length, 1, "the subscription is kept for an hour");
  await controller.dispose();
});

test("a failed refresh keeps the last good read marked stale, while a rejected key keeps nothing", async () => {
  let failing = false;
  let rejected = false;
  const { controller, advance } = harness({
    "/alpha/billing/credits": () => rejected ? new Response(null, { status: 401 }) : failing ? new Response(null, { status: 503 })
      : Response.json({ windowLimits: { fiveHour: { used: 1, cap: 4 } }, credits: { monthlyCredits: 30 } }),
    "/alpha/usage/summary": () => failing ? new Response(null, { status: 503 }) : Response.json({ totalMonthlyCredits: 10 }),
  });
  assert.ok((await controller.read()).ok);
  failing = true;
  advance(5 * 60_000);
  const served = await controller.read();
  assert.ok(served.ok && !served.quota.stale, "the last good read answers while its refresh runs");
  await controller.idle();
  const stale = await controller.read();
  assert.ok(stale.ok);
  assert.equal(stale.quota.stale, true);
  assert.equal(stale.quota.fiveHour?.usedPercent, 25);
  rejected = true;
  advance(60_000);
  await controller.read();
  await controller.idle();
  const after = await controller.read();
  assert.equal(after.ok, false, "a rejected key never shows zero or old usage");
  await controller.dispose();
});

test("another key or no key never shows the previous account's usage", async () => {
  const { controller, signIn } = harness();
  const first = await controller.read();
  assert.ok(first.ok);
  signIn("key-b");
  const second = await controller.read();
  assert.ok(second.ok);
  assert.notEqual(second.quota.accountFingerprint, first.quota.accountFingerprint);
  signIn(undefined);
  const signedOut = await controller.read();
  assert.equal(signedOut.ok, false);
  assert.equal(!signedOut.ok && signedOut.error.kind, "credential");
  await controller.dispose();
});

test("a billing period rollover drops facts kept from the old period", async () => {
  let periodEnd = START + 1_000_000;
  let creditsUp = true;
  const { controller, advance } = harness({
    "/alpha/billing/subscriptions": () => Response.json({ data: { status: "active", planId: "pro", currentPeriodEnd: periodEnd } }),
    "/alpha/billing/credits": () => creditsUp ? Response.json({ credits: { monthlyCredits: 30 } }) : new Response(null, { status: 503 }),
  });
  const first = await controller.read();
  assert.ok(first.ok && first.quota.monthly);
  periodEnd = START + 40 * 86_400_000;
  creditsUp = false;
  advance(1_100_000);
  await controller.read();
  await controller.idle();
  const rolled = await controller.read();
  assert.ok(rolled.ok);
  assert.equal(rolled.quota.monthly, null, "an old cycle's monthly pool is not carried into the new one");
  await controller.dispose();
});

test("a caller leaving abandons only its wait; disposal aborts in-flight reads and refuses later ones", async () => {
  let started!: () => void;
  const begun = new Promise<void>(resolve => { started = resolve; });
  const { controller, calls } = harness({
    "/alpha/whoami": () => { started(); return new Promise<Response>(() => {}); },
  });
  const caller = new AbortController();
  const pending = controller.read(caller.signal);
  await begun;
  caller.abort(new Error("caller left"));
  await assert.rejects(pending, /caller left/u);
  await controller.dispose();
  assert.equal(calls.includes("/alpha/billing/credits"), false, "an aborted account read reads no usage");
  assert.equal((await controller.read()).ok, false);
});
