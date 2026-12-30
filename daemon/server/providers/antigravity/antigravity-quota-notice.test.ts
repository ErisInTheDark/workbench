/*
 * No production exports. Tests protect reading agy's hard quota stop from the notice ending its reply, with the reset it names,
 * and never from prose that only mentions quota.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { antigravityQuotaNotice } from "./antigravity-quota-notice";

const now = 1_000_000;
const HOUR = 3_600_000;

test("agy's quota notice ending the reply reads as a usage limit resetting when it says", () => {
  const notice = "Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 133h39m51s.";
  assert.deepEqual(antigravityQuotaNotice(`\n⚠ ${notice}\n`, now), {
    message: notice, resumeAt: now + 133 * HOUR + 39 * 60_000 + 51_000,
  });
  assert.equal(antigravityQuotaNotice(`Working on it.\n\n⚠ ${notice}`, now)?.resumeAt, now + 133 * HOUR + 39 * 60_000 + 51_000,
    "work streamed before the notice keeps it a quota stop");
});

test("a day-style reset is read, and a notice without one leaves the reset to the account's quota", () => {
  assert.equal(antigravityQuotaNotice("⚠ Model quota reached. Resets in 3d 3h 59m.", now)?.resumeAt,
    now + 3 * 24 * HOUR + 3 * HOUR + 59 * 60_000);
  assert.deepEqual(antigravityQuotaNotice("⚠ Your organization's prepaid balance is insufficient. Contact your administrator to add funds.", now), {
    message: "Your organization's prepaid balance is insufficient. Contact your administrator to add funds.", resumeAt: null,
  });
  assert.equal(antigravityQuotaNotice("⚠ Your AI credits balance cannot cover this request.", now)?.resumeAt, null);
});

test("prose about quota, or a notice before more of the reply, is not a quota stop", () => {
  assert.equal(antigravityQuotaNotice("The API quota reached its limit in the logs, so I raised it.", now), null);
  assert.equal(antigravityQuotaNotice("⚠ Individual quota reached. Resets in 1h.\n\nThen I kept going.", now), null);
  assert.equal(antigravityQuotaNotice("⚠ This file is generated; do not edit it.", now), null);
});
