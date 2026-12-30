/*
 * No production exports. Regression wards for matching listed profiles to the quota their models spend and for what the
 * usage block says about each source.
 */
import assert from "node:assert/strict";
import test from "node:test";
import type { WorkbenchAccountLimits, WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import { readSubagentProfileUsage, renderSubagentProfileUsage, type SubagentLimitsRead } from "./subagent-profile-usage";

const at = (day: number, hours: number, minutes = 0) => new Date(2026, 11, day, hours, minutes).getTime();
const NOW = at(5, 11, 2);

function window(fields: Partial<WorkbenchRateLimitWindow> & Pick<WorkbenchRateLimitWindow, "key" | "usedPercent">): WorkbenchRateLimitWindow {
  return { label: fields.key, durationMins: null, resetsAt: null, refill: null, ...fields };
}

function source(limitId: string, windows: WorkbenchRateLimitWindow[]) {
  return { identity: null, rateLimits: { limitId, limitName: null, windows, extraCredits: null, extraUsage: false, capped: false, stale: false } };
}

const claude: WorkbenchAccountLimits = {
  preferredLimitId: null,
  limitIdByModelProvider: null,
  sources: [source("claude", [
    window({ key: "weekly", usedPercent: 60, durationMins: 10_080, resetsAt: at(7, 9) }),
    window({ key: "weekly-fable", label: "Fable", models: "Fable", within: { key: "weekly", percent: 50 }, usedPercent: 30, durationMins: 10_080, resetsAt: at(7, 9) }),
    window({ key: "5h", usedPercent: 92, durationMins: 300, resetsAt: at(5, 14, 30) }),
  ])],
};

const opencode: WorkbenchAccountLimits = {
  preferredLimitId: null,
  limitIdByModelProvider: { synthetic: "synthetic", "opencode-go": "opencode-go" },
  sources: [
    source("synthetic", [window({ key: "daily", usedPercent: 30, resetsAt: at(5, 11, 30), refill: { percent: 5, everyMins: 60 } })]),
    source("opencode-go", [window({ key: "monthly", usedPercent: 10, durationMins: 43_200, resetsAt: at(20, 0) })]),
  ],
};

const profiles = {
  opus: { id: "opus", harness: "claude", model: "claude-opus-5-5" },
  fable: { id: "fable", harness: "claude", model: "claude-fable-5-2" },
  synthetic: { id: "synthetic", harness: "opencode", model: "synthetic/hf:deepseek" },
  codex: { id: "codex", harness: "codex", model: "gpt-6.1-terra" },
};

function reader(stale = false): SubagentLimitsRead {
  const limits: Record<string, WorkbenchAccountLimits> = { claude, opencode };
  return async harness => limits[harness] ? { limits: limits[harness], stale } : null;
}

const lines = (block: string | null) => block?.split("\n") ?? [];

test("each profile names the source its model spends, and providers that cannot say leave theirs unnamed", async () => {
  const usage = await readSubagentProfileUsage(Object.values(profiles), reader());
  assert.deepEqual(usage.sourceByProfile, { opus: "claude", fable: "claude", synthetic: "opencode/synthetic" });
  assert.deepEqual(usage.sources.map(({ key }) => key), ["claude", "opencode/synthetic"]);
});

test("the block shows only sources and model allowances listed profiles spend", async () => {
  const usage = await readSubagentProfileUsage(Object.values(profiles), reader());
  const withoutFable = lines(renderSubagentProfileUsage(usage, [profiles.opus, profiles.codex], NOW));
  assert.ok(withoutFable.includes("## claude"));
  assert.ok(!withoutFable.some(line => line.startsWith("Fable")));
  assert.ok(!withoutFable.some(line => line.startsWith("## opencode")));
  const withFable = lines(renderSubagentProfileUsage(usage, [profiles.opus, profiles.fable], NOW));
  assert.ok(withFable.some(line => line.startsWith("Fable (fable models only) 70% up 43%")));
  assert.equal(renderSubagentProfileUsage(usage, [profiles.codex], NOW), null);
});

test("windows say their headroom against an even pace, reset and downtime, leading with the one running out", async () => {
  const usage = await readSubagentProfileUsage([profiles.opus], reader());
  const block = lines(renderSubagentProfileUsage(usage, [profiles.opus], NOW));
  assert.deepEqual(block.slice(1, 5), [
    "current time Sat Dec 5 2026 11:02",
    "## claude",
    "5h 8% down 61% resets 14:30 est downtime 3h 20m",
    "weekly 40% up 13% resets Mon Dec 7 09:00",
  ]);
});

test("a refilling window says how it refills, and a stale read is flagged", async () => {
  const usage = await readSubagentProfileUsage([profiles.synthetic], reader(true));
  const block = lines(renderSubagentProfileUsage(usage, [profiles.synthetic], NOW));
  assert.ok(block.includes("## opencode/synthetic (stale)"));
  assert.ok(block.includes("daily 70% refills 5%/1h next 11:30 full 16:30"));
});
