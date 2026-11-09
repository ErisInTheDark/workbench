/*
 * Exports:
 * - WorkbenchGitArcClaimFacts: the claim facts a full arc (paths) or a sidebar row's arc (counts, or paths from older daemons) carries.
 * - getWorkbenchGitArcClaimCounts: live claim and stash counts of either shape.
 * - getWorkbenchGitArcPlanScopeCount: an inactive plan's scope size from either shape.
 * - getWorkbenchSubagentClaimCount: one folded subagent claim's size from either shape.
 */

export interface WorkbenchGitArcClaimFacts {
  claimCount?: number;
  claimedPaths?: readonly string[];
  stashCount?: number;
  stashedPaths?: readonly string[];
}

export function getWorkbenchGitArcClaimCounts(gitArc: WorkbenchGitArcClaimFacts | null | undefined) {
  return {
    claimed: gitArc?.claimCount ?? gitArc?.claimedPaths?.length ?? 0,
    stashed: gitArc?.stashCount ?? gitArc?.stashedPaths?.length ?? 0,
  };
}

export function getWorkbenchGitArcPlanScopeCount(plan: { scopeCount?: number; scopePaths?: readonly string[] } | null | undefined) {
  return plan?.scopeCount ?? plan?.scopePaths?.length ?? 0;
}

export function getWorkbenchSubagentClaimCount(claim: { claimCount?: number; claimedPaths?: readonly string[] }) {
  return claim.claimCount ?? claim.claimedPaths?.length ?? 0;
}
