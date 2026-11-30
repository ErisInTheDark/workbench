/*
 * No production exports. Regression wards for Open Design's device sign-in: an approval yields both keys, a refusal or expiry
 * ends it, and waiting survives network hiccups but not cancellation.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { startOpenDesignSignIn } from "./opendesign-device-sign-in";

const DEVICE = {
  deviceId: "dev 1", deviceSecret: "secret", userCode: "ABCD-EFGH",
  activationUrl: "https://open-design.ai/cli/activate?device=dev", pollIntervalSeconds: 1, expiresAt: "2026-12-01T00:10:00.000Z",
};
const START = Date.parse("2026-12-01T00:00:00.000Z");

function server(polls: (() => Response)[]) {
  const sent: { url: string; body: unknown }[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = String(input);
    sent.push({ url, body: JSON.parse(String(init?.body)) });
    if (url.endsWith("/device-authorizations")) return Response.json(DEVICE);
    const next = polls.shift();
    if (!next) throw new Error("polled past the script");
    return next();
  };
  return { sent, fetcher };
}

const options = (fetcher: typeof fetch, signal = new AbortController().signal) =>
  ({ fetch: fetcher, signal, host: () => "desk", now: () => START, sleep: async () => undefined });

test("an approved sign-in yields the runtime and control keys after pending polls and network hiccups", async () => {
  const { sent, fetcher } = server([
    () => Response.json({ status: "pending" }),
    () => { throw new TypeError("fetch failed"); },
    () => Response.json({ controlKey: "vela_ctrl_c", runtimeKey: "sk-amr-r", user: { email: "me@example.com", id: "u1" } }),
  ]);
  const signIn = await startOpenDesignSignIn(options(fetcher));
  assert.deepEqual([signIn.url, signIn.userCode, signIn.expiresAt], [DEVICE.activationUrl, "ABCD-EFGH", Date.parse(DEVICE.expiresAt)]);
  assert.deepEqual(await signIn.approval, { runtimeKey: "sk-amr-r", controlKey: "vela_ctrl_c", email: "me@example.com", uid: "u1" });
  assert.deepEqual(sent[0]!.body, { cliVersion: "0.1.4", host: "desk", profile: "prod" });
  assert.ok(sent[1]!.url.endsWith("/device-authorizations/dev%201/token"));
  assert.deepEqual(sent[1]!.body, { deviceSecret: "secret" });
});

test("a denied or vanished sign-in ends with an error instead of polling on", async () => {
  for (const reply of [() => Response.json({ status: "denied" }), () => new Response("{}", { status: 404 })]) {
    const signIn = await startOpenDesignSignIn(options(server([reply]).fetcher));
    await assert.rejects(signIn.approval, /start again/u);
  }
});

test("an expired code stops waiting, and cancelling stops the poll", async () => {
  let clock = START;
  const expired = await startOpenDesignSignIn({ ...options(server([]).fetcher), now: () => clock });
  clock = Date.parse(DEVICE.expiresAt);
  await assert.rejects(expired.approval, /expired/u);

  const lifetime = new AbortController();
  const cancelled = await startOpenDesignSignIn({
    ...options(server([]).fetcher, lifetime.signal),
    sleep: (_ms, signal) => new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true })),
  });
  lifetime.abort(new Error("disposed"));
  await assert.rejects(cancelled.approval, /disposed/u);
});
