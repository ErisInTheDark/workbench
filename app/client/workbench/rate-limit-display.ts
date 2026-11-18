/*
 * Exports:
 * - formatRateLimitResetTime: format a reset timestamp for compact local display. Keywords: rate limit, reset, time.
 * - formatRateLimitSource: name a limit's source when its provider has more than its own name to say. Keywords: rate limit, source.
 * - RateLimitIdentity/formatRateLimitIdentity: name an account limit by its source and, when another harness reaches it,
 *   that harness. Keywords: rate limit, provider, label.
 * - formatRateLimitCredits: name a purchased credit balance kept apart from included quota, rounded to read at a glance.
 */
import type { WorkbenchHarness } from "workbench-shared/types";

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

export interface RateLimitIdentity {
  name: string;
  /** The harness the source is reached through, when the source is not that harness's own. */
  via: string | null;
}

export function formatRateLimitIdentity(provider: WorkbenchHarness, limitId: string, limitName: string | null): RateLimitIdentity {
  const providerName = providerLabel(provider);
  const name = formatRateLimitSource(provider, limitId, limitName);
  if (!name) return { name: providerName, via: null };
  return new RegExp(`^${provider}\\b`, "i").test(name) ? { name, via: null } : { name, via: providerName };
}

/** Providers count credits in their own units and report them unrounded, so large balances compact. */
export function formatRateLimitCredits(balance: number | null) {
  if (balance === null || !Number.isFinite(balance) || balance <= 0) return null;
  const amount = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: balance >= 100 ? 0 : 2,
    notation: balance >= 10_000 ? "compact" : "standard",
  }).format(balance);
  return `${amount} extra credits`;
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
