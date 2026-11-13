/*
 * Exports:
 * - GitArcThreadIdentityResolver: admit one stored or incoming Git arc owner bound at a repository, or null for a foreign owner.
 * - passthroughGitArcThreadIdentityResolver: low-level default admitting every owner.
 */
export type GitArcThreadIdentityResolver = (input: {
  repositoryRoot: string;
  threadId: string;
}) => Promise<{ threadId: string } | null>;

export const passthroughGitArcThreadIdentityResolver: GitArcThreadIdentityResolver = async ({ threadId }) => ({ threadId });
