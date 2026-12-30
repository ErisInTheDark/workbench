/*
 * Exports:
 * - AntigravityUsage: what one `agy usage --json` run says about the account.
 * - readAntigravityUsage: classify one run's output: signed out, quota windows with the account's email, or unreadable.
 * - antigravityAccountLimits: map quota windows into the shared account-limit contract, one source per model group.
 * - antigravitySelfCompacted: whether agy's reported context collapsed the way its own compaction leaves it.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchAccountLimits, WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import providerAccountFingerprint from "../provider-account-fingerprint";
import { RATE_LIMIT_WINDOWS, rateLimitWindow } from "../rate-limit-windows";

/** t3code's `UsageOutput` (antigravityUsageLimits.ts#L52). */
const UsageOutputSchema = z.object({
  status: z.string(),
  command: z.object({
    name: z.literal("usage"),
    data: z.object({
      groups: z.array(z.object({
        name: z.string().optional(),
        buckets: z.array(z.object({
          id: z.string(),
          name: z.string().optional(),
          window: z.string().optional(),
          remaining_fraction: z.number().optional(),
          reset_time: z.string().optional(),
        }).loose()).optional(),
      }).loose()),
    }).loose(),
  }).loose(),
}).loose();

/** agy names the signed-in account only in its log (t3code antigravityUsageLimits.ts#L300). */
const LOG_EMAIL = /server_oauth\.go:\d+\] applyAuthResult: email=([^,\s@]+@[^,\s@]+), authMethod=/u;

interface UsageGroup {
  key: string;
  label: string;
  /** Model family whose turns spend the group, matched against model ids; null when it cannot be told apart. */
  models: string | null;
  windows: WorkbenchRateLimitWindow[];
}

export type AntigravityUsage =
  | { kind: "signedOut" }
  | { kind: "usage"; email: string | null; groups: UsageGroup[] }
  | { kind: "unreadable"; detail: string };

const MAX_WINDOWS = 8;

function windowKind(window: string | undefined, fallback: string) {
  if (window === "5h") return RATE_LIMIT_WINDOWS.fiveHour;
  if (window === "weekly") return RATE_LIMIT_WINDOWS.weekly;
  return { key: fallback.slice(0, 40), label: fallback.slice(0, 40), durationMins: null };
}

function group(name: string | undefined, firstBucket: string | undefined) {
  const label = name?.trim().replace(/\s+models$/iu, "")
    || (firstBucket?.startsWith("gemini-") ? "Gemini" : firstBucket?.startsWith("3p-") ? "Claude and GPT" : "Antigravity");
  const key = label.toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-|-$/gu, "") || "antigravity";
  return { key, label: label.slice(0, 80), models: label.toLowerCase() === "gemini" ? "Gemini" : null };
}

export function readAntigravityUsage(run: { exitCode: number; stdout: string; stderr: string }, log = ""): AntigravityUsage {
  if (run.exitCode !== 0) {
    if (/please sign in/iu.test(run.stderr)) return { kind: "signedOut" };
    return { kind: "unreadable", detail: run.stderr.trim().slice(-300) || `agy usage exited with ${run.exitCode}.` };
  }
  let parsed: z.infer<typeof UsageOutputSchema>;
  try { parsed = UsageOutputSchema.parse(JSON.parse(run.stdout.trim())); }
  catch { return { kind: "unreadable", detail: "agy usage printed no usage report." }; }
  if (parsed.status !== "SUCCESS") return { kind: "unreadable", detail: `agy usage reported ${parsed.status}.` };
  const groups = parsed.command.data.groups.flatMap((entry): UsageGroup[] => {
    const buckets = entry.buckets ?? [];
    const identity = group(entry.name, buckets[0]?.id);
    const windows = buckets.flatMap(bucket => {
      const fraction = bucket.remaining_fraction;
      if (fraction === undefined || !Number.isFinite(fraction)) return [];
      const reset = bucket.reset_time ? Date.parse(bucket.reset_time) : Number.NaN;
      // An untouched bucket reports the Unix epoch: its window has not started.
      const resetsAt = Number.isFinite(reset) && reset > 0 ? reset : null;
      const kind = windowKind(bucket.window, bucket.name?.trim() || bucket.id);
      const window = rateLimitWindow(kind, { usedPercent: (1 - fraction) * 100, resetsAt });
      return [identity.models ? { ...window, models: identity.models } : window];
    }).slice(0, MAX_WINDOWS);
    return windows.length ? [{ ...identity, windows }] : [];
  });
  return { kind: "usage", email: LOG_EMAIL.exec(log)?.[1] ?? null, groups };
}

/**
 * Gemini and the other model groups are metered apart. Gemini is preferred, and its windows name the family, so a turn on
 * another family is never held by Gemini's quota.
 */
export function antigravityAccountLimits(usage: Extract<AntigravityUsage, { kind: "usage" }>): WorkbenchAccountLimits {
  const identity = usage.email
    ? { fingerprint: providerAccountFingerprint("antigravity", usage.email.toLowerCase()), label: usage.email }
    : null;
  const sources = usage.groups.map(entry => ({
    rateLimits: {
      limitId: `antigravity-${entry.key}`, limitName: entry.label, windows: entry.windows, extraCredits: null, extraUsage: false, capped: false, stale: false,
    },
    identity,
  }));
  const preferred = usage.groups.find(entry => entry.models === "Gemini");
  return { sources, preferredLimitId: preferred ? `antigravity-${preferred.key}` : null, limitIdByModelProvider: null };
}

/** Below this, a halving is a small session's ordinary churn, not a summarised history. */
const SELF_COMPACTION_MIN_TOKENS = 32_000;

/** agy sends no compaction event over ACP; its context falling below half of what it was is the one sign it summarised itself. */
export function antigravitySelfCompacted(previousUsed: number | null, used: number) {
  return previousUsed !== null && previousUsed >= SELF_COMPACTION_MIN_TOKENS && used < previousUsed / 2;
}
