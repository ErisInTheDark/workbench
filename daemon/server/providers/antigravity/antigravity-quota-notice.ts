/*
 * Exports:
 * - AntigravityQuotaNotice: agy's hard quota stop, in its own words, with when its quota returns if it says.
 * - antigravityQuotaNotice: read the quota stop ending one agy reply, or null when the reply ends any other way.
 */

export interface AntigravityQuotaNotice {
  message: string;
  /** When the quota returns in ms; null when agy names no reset, leaving it to the account's quota windows. */
  resumeAt: number | null;
}

/** agy's quota, credit and prepaid-wallet stops (its changelog names each), as the warning line it ends a reply with. */
const NOTICE = /^⚠️?\s*(.*\b(?:quota|credits?|prepaid balance)\b.*)$/iu;
const RESET = /\bresets in\s+((?:\d+\s*[dhms]\s*)+)/iu;
const UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000, s: 1_000 };

/**
 * agy reports a hard quota stop only as a warning line ending its reply, then ends the turn normally; ACP carries no error for
 * it. Only that final line counts, so a reply that mentions quota, or goes on after a notice, is never read as one.
 */
export function antigravityQuotaNotice(text: string, now: number): AntigravityQuotaNotice | null {
  const last = text.trimEnd().split(/\r?\n/u).at(-1)?.trim() ?? "";
  const message = NOTICE.exec(last)?.[1]?.trim();
  if (!message) return null;
  const reset = RESET.exec(message)?.[1];
  const ms = reset ? [...reset.matchAll(/(\d+)\s*([dhms])/giu)]
    .reduce((total, [, amount, unit]) => total + Number(amount) * UNIT_MS[unit!.toLowerCase()]!, 0) : 0;
  return { message, resumeAt: ms > 0 ? now + ms : null };
}
