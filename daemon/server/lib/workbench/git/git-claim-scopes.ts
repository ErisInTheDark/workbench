/*
 * Exports:
 * - expandClaimScopes: the repository files a checkpoint's claimed scopes cover, folders expanded through its tree; a scope
 *   naming nothing in the tree stays as claimed.
 */
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { comparablePath as comparable } from "../../comparable-path";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

/** Sorted by comparable form, computing each key once rather than per comparison. */
function sortComparable(paths: Iterable<string>) {
  return [...paths].map(value => ({ key: comparable(value), value }))
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(({ value }) => value);
}

export async function expandClaimScopes(input: { checkpointCommit: string; repositoryRoot: string; scopePaths: string[] }) {
  const repository = new WorkbenchGitRepository(input.repositoryRoot);
  const { tree } = await repository.readCommit(input.checkpointCommit);
  const scopes = repository.normalizePaths(input.scopePaths);
  const paths = new GitArcPathSet(await repository.listTreePaths(tree, scopes));
  for (const scope of scopes) {
    const hasExpandedPath = scope === "." ? paths.size > 0 : paths.has(scope) || paths.contains(scope);
    if (!hasExpandedPath) paths.add(scope);
  }
  return sortComparable(paths.values());
}
