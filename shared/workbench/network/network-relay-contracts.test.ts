/*
 * No production exports. Protect that an app forwards relayed calls it does not know, leaving them to the target daemon.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { RELAY_REQUEST_METHOD, RelayExecuteParamsSchema, RelayRequestNotificationSchema } from "./network-relay-contracts";

const call = { kind: "callFromTheFuture", threadId: "child", options: { deep: [1, "two", null] } };

test("an app relays an execute whose call kind it has never heard of", () => {
  const notification = {
    method: RELAY_REQUEST_METHOD,
    params: {
      requestId: "33333333-3333-4333-8333-333333333333",
      request: { kind: "execute", targetDaemonId: "22222222-2222-4222-8222-222222222222", caller: { threadId: "caller", title: "caller" }, call },
    },
  };
  const parsed = RelayRequestNotificationSchema.safeParse(notification);
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data.params.request.kind === "execute" ? parsed.data.params.request.call : null, call);
  assert.equal(RelayExecuteParamsSchema.safeParse({
    caller: { daemonId: "22222222-2222-4222-8222-222222222222", hostname: "tower", threadId: "caller", title: "caller" }, call,
  }).success, true);
});
