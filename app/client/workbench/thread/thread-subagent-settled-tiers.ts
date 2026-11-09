/*
 * Exports:
 * - SettledSubagentReveal: how many settled-subagent tiers a tab strip shows, measured from the moment it revealed them.
 * - SETTLED_SUBAGENT_TIERS: the reveal tiers, newest first, each widening the last-activity window.
 * - settledSubagentsSince: the family observation cutoff a reveal needs; hidden asks for none from before it.
 * - groupSettledSubagentTiers: revealed tiers with their settled subagents, by last activity.
 * - nextSettledSubagentTier: the tier the next reveal shows, while older settled subagents remain.
 */

/** `tier` 0 hides settled subagents; tier n shows SETTLED_SUBAGENT_TIERS[0..n-1]. */
export interface SettledSubagentReveal {
  tier: number;
  revealedAt: number;
}

const HOUR = 3_600_000;
export const SETTLED_SUBAGENT_TIERS = [
  { label: "Last hour", windowMs: HOUR },
  { label: "Today", windowMs: 24 * HOUR },
  { label: "This week", windowMs: 7 * 24 * HOUR },
  { label: "Older", windowMs: Number.POSITIVE_INFINITY },
] as const;

export function settledSubagentsSince({ tier, revealedAt }: SettledSubagentReveal) {
  if (tier <= 0) return revealedAt;
  const windowMs = SETTLED_SUBAGENT_TIERS[Math.min(tier, SETTLED_SUBAGENT_TIERS.length) - 1]!.windowMs;
  return Number.isFinite(windowMs) ? Math.max(0, revealedAt - windowMs) : 0;
}

/** Every revealed tier, empty ones included, so a reveal always shows the label it promised. */
export function groupSettledSubagentTiers<Subagent extends { lastActivityAt: number }>(
  settled: readonly Subagent[], { tier, revealedAt }: SettledSubagentReveal,
) {
  const sections = SETTLED_SUBAGENT_TIERS.slice(0, Math.max(0, tier)).map((definition, index) => ({
    label: definition.label, tier: index + 1, subagents: [] as Subagent[],
  }));
  for (const subagent of settled) {
    const age = revealedAt - subagent.lastActivityAt;
    const section = sections.find(candidate => age <= SETTLED_SUBAGENT_TIERS[candidate.tier - 1]!.windowMs);
    section?.subagents.push(subagent);
  }
  return sections;
}

/** Null once every tier shows, or when nothing settled lies beyond the revealed ones. */
export function nextSettledSubagentTier(tier: number, olderSettledSubagents: number, hiddenLoaded: number) {
  if (tier >= SETTLED_SUBAGENT_TIERS.length || olderSettledSubagents + hiddenLoaded === 0) return null;
  return { label: SETTLED_SUBAGENT_TIERS[tier]!.label, tier: tier + 1 };
}
