/*
 * Exports:
 * - WorkbenchGitClaimSnapshot: atomic live claim paths grouped by workspace root.
 * - WorkbenchGitClaimRename: read-time alias within one project and workspace root.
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
