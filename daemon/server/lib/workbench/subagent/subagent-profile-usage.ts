/*
 * Exports:
 * - SubagentProfileUsageSchema/SubagentProfileUsage: the quota sources listed profiles spend and which source each profile
 *   spends; carries no account identity, so it may cross daemons.
 * - SubagentLimitsRead: one provider's current limits and whether they are a stale last good read.
 * - readSubagentProfileUsage: read each listed provider's limits once and match every profile to the source its model spends.
 * - renderSubagentProfileUsage: one block of what each source has left against an even pace, for a parent agent.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchComposerProfile, WorkbenchHarness } from "workbench-shared/types";
import {
  WorkbenchAccountLimits, WorkbenchRateLimitWindow, WorkbenchRateLimitWindowSchema,
} from "workbench-shared/workbench/provider/provider-account";
import { compareLimitRelevance, formatLimitSpan, refillOutlook, windowPace } from "workbench-shared/workbench/provider/rate-limit-pace";

export const SubagentProfileUsageSchema = z.object({
  sources: z.array(z.object({
    /** The harness for its own quota, else `harness/limitId`; profiles name it as their quota. */
    key: z.string().min(1).max(200),
    windows: z.array(WorkbenchRateLimitWindowSchema).max(8),
    stale: z.boolean(),
    capped: z.boolean(),
  })).max(64),
  sourceByProfile: z.record(z.string(), z.string()),
});
export type SubagentProfileUsage = z.infer<typeof SubagentProfileUsageSchema>;

export type SubagentLimitsRead = (harness: WorkbenchHarness) => Promise<{ limits: WorkbenchAccountLimits; stale: boolean } | null>;

type Profile = Pick<WorkbenchComposerProfile, "id" | "harness" | "model">;

function sourceKey(harness: WorkbenchHarness, limitId: string) {
  return limitId === harness ? harness : `${harness}/${limitId}`;
}

/** Profiles whose provider cannot say right now spend no listed source. */
export async function readSubagentProfileUsage(profiles: readonly Profile[], read: SubagentLimitsRead): Promise<SubagentProfileUsage> {
  const harnesses = [...new Set(profiles.map(profile => profile.harness))];
  const reads = new Map(await Promise.all(harnesses.map(async harness => [harness, await read(harness)] as const)));
  const sources = new Map<string, SubagentProfileUsage["sources"][number]>();
  const sourceByProfile: Record<string, string> = {};
  for (const profile of profiles) {
    const current = reads.get(profile.harness);
    const selected = current ? WorkbenchAccountLimits.select(current.limits, { model: profile.model }) : null;
    if (!current || !selected) continue;
    const key = sourceKey(profile.harness, selected.limitId);
    sourceByProfile[profile.id] = key;
    if (!sources.has(key)) {
      const { windows, stale, capped } = selected.rateLimits;
      sources.set(key, { key, windows, stale: current.stale || stale, capped });
    }
  }
  return { sources: [...sources.values()], sourceByProfile };
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function formatDay(date: Date) {
  return `${WEEKDAYS[date.getDay()]} ${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

function formatClock(date: Date) {
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

/** Local time like the block's current time line: today's clock alone, a later day with its date. */
function formatAt(at: number, now: number) {
  const date = new Date(at);
  return new Date(now).toDateString() === date.toDateString() ? formatClock(date) : `${formatDay(date)} ${formatClock(date)}`;
}

/** Providers may refill on odd intervals (a week split into 50 steps), so hours keep one decimal at most. */
function formatEvery(minutes: number) {
  return minutes < 60 ? `${Math.round(minutes)}m` : `${Math.round(minutes / 6) / 10}h`;
}

/**
 * Left, then headroom against an even pace to the reset (`up` is more left than that pace leaves), the reset, and how long
 * the window sits empty when it runs out first. A refilling window has no single reset, so it says how it refills.
 */
function renderWindow(window: WorkbenchRateLimitWindow, now: number) {
  const parts = [
    window.models ? `${window.label} (${window.models.toLowerCase()} models only)` : window.label,
    `${Math.round(100 - window.usedPercent)}%`,
  ];
  const outlook = refillOutlook(window, now);
  if (window.refill && outlook) {
    parts.push(`refills ${window.refill.percent}%/${formatEvery(window.refill.everyMins)}`);
    if (outlook.nextPercent > 0) parts.push(`next ${formatAt(outlook.nextAt, now)}`);
    if (outlook.fullAt !== null) parts.push(`full ${formatAt(outlook.fullAt, now)}`);
    return parts.join(" ");
  }
  const pace = windowPace(window, now);
  if (pace.aheadBy !== null) {
    const headroom = Math.round(-pace.aheadBy);
    parts.push(headroom > 0 ? `up ${headroom}%` : headroom < 0 ? `down ${-headroom}%` : "even");
  }
  const { resetsAt } = window;
  if (resetsAt === null || resetsAt <= now) return parts.join(" ");
  parts.push(`resets ${formatAt(resetsAt, now)}`);
  const emptyFrom = pace.verdict === "capped" ? now : pace.runsOutAt;
  if (emptyFrom !== null && emptyFrom < resetsAt) parts.push(`est downtime ${formatLimitSpan(resetsAt - emptyFrom)}`);
  return parts.join(" ");
}

/**
 * Null when no listed profile spends a readable source. A model allowance shows only where a listed profile's model
 * spends it; windows lead with the most relevant.
 */
export function renderSubagentProfileUsage(usage: SubagentProfileUsage, profiles: readonly Profile[], now: number) {
  const sections = usage.sources.flatMap(source => {
    const spenders = profiles.filter(profile => usage.sourceByProfile[profile.id] === source.key);
    if (!spenders.length) return [];
    const windows = source.windows
      .filter(window => !window.models || spenders.some(profile => WorkbenchRateLimitWindow.spentBy(window, profile.model)))
      .sort((left, right) => compareLimitRelevance({ window: left }, { window: right }, now));
    const flags = [source.stale ? " (stale)" : "", source.capped ? " (refusing turns)" : ""].join("");
    return [[`## ${source.key}${flags}`, ...windows.map(window => renderWindow(window, now))].join("\n")];
  });
  if (!sections.length) return null;
  const current = new Date(now);
  return [
    "# remaining usage vs even pace",
    `current time ${formatDay(current)} ${current.getFullYear()} ${formatClock(current)}`,
    ...sections,
  ].join("\n");
}
