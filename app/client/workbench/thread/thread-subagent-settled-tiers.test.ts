/* No production exports. Protects settled-subagent reveal tiers: each reveal widens the observation window and sections hold the right children. */
import assert from "node:assert/strict";
import test from "node:test";
import {
  groupSettledSubagentTiers, nextSettledSubagentTier, settledSubagentsSince,
} from "./thread-subagent-settled-tiers";

const HOUR = 3_600_000;
const now = 1_000 * HOUR;

test("each reveal widens the cutoff the family observation lists settled subagents from", () => {
  assert.equal(settledSubagentsSince({ tier: 0, revealedAt: now }), now, "hidden lists none from before the reveal moment");
  assert.equal(settledSubagentsSince({ tier: 1, revealedAt: now }), now - HOUR);
  assert.equal(settledSubagentsSince({ tier: 2, revealedAt: now }), now - 24 * HOUR);
  assert.equal(settledSubagentsSince({ tier: 4, revealedAt: now }), 0, "the oldest tier lists every settled subagent");
});

test("revealed sections hold their children by last activity, empty sections included", () => {
  const child = (id: string, hoursAgo: number) => ({ threadId: id, lastActivityAt: now - hoursAgo * HOUR });
  const sections = groupSettledSubagentTiers([child("recent", 0.5), child("today", 5), child("week", 48)], { tier: 2, revealedAt: now });
  assert.deepEqual(sections.map(({ label, subagents }) => [label, subagents.map(({ threadId }) => threadId)]),
    [["Last hour", ["recent"]], ["Today", ["today"]]], "children older than the revealed tiers stay out");
});

test("the next reveal is offered only while older settled subagents remain", () => {
  assert.deepEqual(nextSettledSubagentTier(0, 3, 0), { label: "Last hour", tier: 1 });
  assert.deepEqual(nextSettledSubagentTier(1, 0, 2), { label: "Today", tier: 2 }, "loaded but unrevealed children count too");
  assert.equal(nextSettledSubagentTier(1, 0, 0), null);
  assert.equal(nextSettledSubagentTier(4, 9, 0), null, "nothing follows the oldest tier");
});
