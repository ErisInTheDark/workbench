/*
 * Exports:
 * - formatRateLimitWindowLabel: name a quota window by its own label, else its duration. Keywords: rate limit, duration, label.
 * - formatRateLimitResetTime: format a reset timestamp for compact local display. Keywords: rate limit, reset, time.
 * - formatRateLimitSource: name a limit's source when its provider has more than its own name to say. Keywords: rate limit, source.
 * - formatRateLimitIdentity: name an account limit without duplicate provider identity. Keywords: rate limit, provider, label.
 * - formatRateLimitCredits: name a purchased credit balance kept apart from included quota. Keywords: rate limit, credits.
 */
import type { WorkbenchHarness } from "workbench-shared/types";
import type { WorkbenchRateLimitSnapshot } from "workbench-shared/workbench/provider/provider-account";

function providerLabel(provider: WorkbenchHarness) {
  if (provider === "opencode") return "OpenCode";
  return `${provider[0]!.toUpperCase()}${provider.slice(1)}`;
}

export function formatRateLimitSource(provider: WorkbenchHarness, limitId: string | null, limitName: string | null) {
  const duplicatesProvider = (value: string | null) => value?.trim().toLocaleLowerCase() === provider.toLocaleLowerCase();
  const meaningfulName = limitName?.trim() && !duplicatesProvider(limitName) && limitName !== limitId
    ? limitName.trim()
    : null;
  const meaningfulId = limitId?.trim() && !duplicatesProvider(limitId) ? limitId.trim() : null;
  return meaningfulName ?? meaningfulId;
}

export function formatRateLimitIdentity(
  provider: WorkbenchHarness,
  limitId: string,
  limitName: string | null,
) {
  const providerName = providerLabel(provider);
  const name = formatRateLimitSource(provider, limitId, limitName);
  if (!name) return providerName;
  const namesProvider = new RegExp(`^${provider}\\b`, "i").test(name);
  return namesProvider ? name : `${providerName} · ${name}`;
}

/** Providers count credits in their own units, so the balance shows as given. */
export function formatRateLimitCredits(credits: WorkbenchRateLimitSnapshot["credits"]) {
  if (!credits?.hasCredits || credits.unlimited || credits.balance === null) return null;
  return `Extra credits ${credits.balance}`;
}

export function formatRateLimitWindowLabel(durationMinutes: number | null, fallback: string, label?: string | null) {
  if (label) return label;
  if (durationMinutes === null) return fallback;
  if (durationMinutes === 60 * 24 * 7) return "Weekly";
  if (durationMinutes === 60 * 24 * 30) return "Monthly";
  if (durationMinutes % (60 * 24) === 0) return `${durationMinutes / (60 * 24)}d`;
  if (durationMinutes % 60 === 0) return `${durationMinutes / 60}h`;
  return `${durationMinutes}m`;
}

export function formatRateLimitResetTime(timestampMs: number | null) {
  if (timestampMs === null) return "No reset";
  const resetDate = new Date(timestampMs);
  const now = new Date();
  if (
    resetDate.getFullYear() === now.getFullYear()
    && resetDate.getMonth() === now.getMonth()
    && resetDate.getDate() === now.getDate()
  ) {
    return resetDate.toLocaleTimeString([], { hour: "2-digit", hour12: false, minute: "2-digit" });
  }
  return resetDate.toLocaleDateString([], { day: "numeric", month: "short" });
}
