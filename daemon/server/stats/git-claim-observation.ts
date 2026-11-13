/*
 * Exports:
 * - WorkbenchGitClaimSnapshot: atomic live claim paths grouped by workspace root.
 * - WorkbenchGitClaimRename: read-time alias within one project and workspace root.
 * - WorkbenchGitProposalSizeSnapshot: changed-file counts of a thread's current Git arc proposals.
 */
export interface WorkbenchGitClaimRename {
  projectId: string;
  rootId: string;
  from: string;
  to: string;
}

export interface WorkbenchGitClaimSnapshot {
  observedAt: number;
  projectId: string;
  roots: Array<{ paths: string[]; rootId: string }>;
  threadId: string;
}

export interface WorkbenchGitProposalSizeSnapshot {
  observedAt: number;
  /** Proposals whose change totals are known. */
  proposals: Array<{ files: number; proposalId: string; rootId: string }>;
  threadId: string;
}
