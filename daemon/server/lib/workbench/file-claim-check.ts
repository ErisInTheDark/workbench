/*
 * Exports:
 * - WorkbenchFileClaimCheckResult: agent file-change admission, naming unclaimed paths, paths held by unsealed pending proposals or
 *   pending task slices, and a workflow mode that denies the change.
 * - describePendingProposalDenial: agent-facing denial for paths held by the caller's unsealed pending proposals.
 * - describeHeldClaimDenial: agent-facing denial for claimed paths a task slice holds or a pending proposal froze.
 */

export interface WorkbenchFileClaimCheckResult {
  allowed: boolean;
  /** Requested paths that no live claim covers. */
  uncoveredPaths: string[];
  /** Requested Git-visible paths a live claim covers; gitignored and scratch paths are neither claimed nor uncovered. */
  claimedPaths?: string[];
  /**
   * Claimed requested paths inside the caller's unsealed pending proposals, per proposal. Optional so contracts declared
   * in destructive harness files stay assignable without editing them.
   */
  pendingProposals?: Array<{ paths: string[]; proposalId: string }>;
  /** Claimed requested paths the caller's pending task slices hold, per slice. */
  taskSlices?: Array<{ paths: string[]; sliceId: string }>;
  /** Why the caller's current workflow mode denies the change; takes precedence over claim denials. */
  modeDenial?: string;
}

export function describePendingProposalDenial(pendingProposals: WorkbenchFileClaimCheckResult["pendingProposals"] = []) {
  const held = pendingProposals.map(({ paths, proposalId }) => `${proposalId} holds ${paths.join(", ")}`).join("; ");
  return `Pending proposal files are frozen: ${held}. Stack the proposal to build on it, or rescind it, change the files, then propose with amend: <proposal-id> to revive it.`;
}

function describeTaskSliceDenial(taskSlices: WorkbenchFileClaimCheckResult["taskSlices"] = []) {
  const held = taskSlices.map(({ paths, sliceId }) => `${sliceId} holds ${paths.join(", ")}`).join("; ");
  return `Task slice files belong to the user until the slice resolves: ${held}. Wait on the slice id instead.`;
}

/** Why claimed paths are still denied: held by the caller's task slices, else frozen by its pending proposals. */
export function describeHeldClaimDenial(result: Pick<WorkbenchFileClaimCheckResult, "pendingProposals" | "taskSlices">) {
  return result.taskSlices?.length ? describeTaskSliceDenial(result.taskSlices) : describePendingProposalDenial(result.pendingProposals);
}
