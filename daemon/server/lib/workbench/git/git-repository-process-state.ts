/*
 * Exports:
 * - GitRepositoryProcessState: per-repository Git facts that stay true across reload generations.
 * - readGitRepositoryProcessState: the one copy this process keeps, so a reload does not re-ask every repository.
 * Kernel-safe: it imports no product code at runtime.
 */

export interface GitRepositoryProcessState {
  /** Repository roots by resolved directory; `WorkbenchGitRepository.open` re-checks each hit still has a Git dir. */
  repositoryRoots: Map<string, string>;
  /** Each worktree's real index path by root; a failed lookup is removed so the next caller retries. */
  realIndexPaths: Map<string, Promise<string>>;
  /** Arc storage checks by registry version and normalized root; a failed check is removed so the next transition retries. */
  arcStorageChecks: Map<string, Promise<void>>;
}

const PROCESS_STATE_KEY = Symbol.for("workbench.gitRepositoryFacts.v1");

export function readGitRepositoryProcessState(): GitRepositoryProcessState {
  let state = Reflect.get(globalThis, PROCESS_STATE_KEY) as GitRepositoryProcessState | undefined;
  if (!state) {
    state = { repositoryRoots: new Map(), realIndexPaths: new Map(), arcStorageChecks: new Map() };
    Reflect.set(globalThis, PROCESS_STATE_KEY, state);
  }
  return state;
}
