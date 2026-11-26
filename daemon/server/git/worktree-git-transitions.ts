/*
 * Exports:
 * - WorktreeGitTransitionPreparation: work every worktree needs once before its first transition, run under its own lease.
 * - createWorktreeGitTransitions: adapt resolved worktree paths into canonical transition keys, plus per-thread Git ownership leases,
 *   preparation for reads outside the gate, and hooks told of each worktree once its write lease is granted and once it ends.
 */
import { normalizePathKey } from "../lib/comparable-path";
import type WorkbenchThreadTransitionCoordinator from "../turn/WorkbenchThreadTransitionCoordinator";

export type WorktreeGitTransitionPreparation = (
  worktreePath: string,
  exclusive: (operation: () => Promise<void>) => Promise<void>,
) => Promise<void>;

export function createWorktreeGitTransitions(
  transitions: Pick<WorkbenchThreadTransitionCoordinator, "run" | "runMany">
    & Partial<Pick<WorkbenchThreadTransitionCoordinator, "read" | "readMany">>,
  platform: NodeJS.Platform = process.platform,
  { beforeWrite, afterWrite, prepare }: {
    /**
     * Every Git write runs under a worktree write lease, so these see each one: `beforeWrite` inside the lease before its
     * operation, `afterWrite` once it ends. Neither may throw or wait.
     */
    beforeWrite?: (worktreePath: string) => void;
    afterWrite?: (worktreePath: string) => void;
    prepare?: WorktreeGitTransitionPreparation;
  } = {},
) {
  const key = (worktreePath: string) => {
    const normalized = normalizePathKey(worktreePath.trim(), platform);
    if (!normalized) throw new Error("A worktree path is required for Git transition coordination.");
    return `git-worktree\0${normalized}`;
  };
  // Preparation takes the worktree's own lease, so it finishes before the caller's lease rather than nesting inside it.
  const prepared = async (worktreePaths: readonly string[]) => {
    if (!prepare) return;
    for (const worktreePath of new Set(worktreePaths)) {
      await prepare(worktreePath, async operation => await transitions.run(key(worktreePath), operation));
    }
  };
  const read = transitions.read?.bind(transitions) ?? transitions.run.bind(transitions);
  const readMany = transitions.readMany?.bind(transitions) ?? transitions.runMany.bind(transitions);
  const sortedKeys = (worktreePaths: readonly string[]) => [...new Set(worktreePaths.map(key))].sort((left, right) => left.localeCompare(right));
  return {
    read: async <TValue>(worktreePath: string, operation: () => Promise<TValue>) => {
      await prepared([worktreePath]);
      return await read(key(worktreePath), operation);
    },
    readMany: async <TValue>(worktreePaths: readonly string[], operation: () => Promise<TValue>) => {
      await prepared(worktreePaths);
      return await readMany(sortedKeys(worktreePaths), operation);
    },
    run: async <TValue>(worktreePath: string, operation: () => Promise<TValue>) => {
      await prepared([worktreePath]);
      try {
        return await transitions.run(key(worktreePath), async () => {
          beforeWrite?.(worktreePath);
          return await operation();
        });
      } finally {
        afterWrite?.(worktreePath);
      }
    },
    runMany: async <TValue>(worktreePaths: readonly string[], operation: () => Promise<TValue>) => {
      await prepared(worktreePaths);
      try {
        return await transitions.runMany(sortedKeys(worktreePaths), async () => {
          for (const worktreePath of new Set(worktreePaths)) beforeWrite?.(worktreePath);
          return await operation();
        });
      } finally {
        for (const worktreePath of new Set(worktreePaths)) afterWrite?.(worktreePath);
      }
    },
    /** Finishes each worktree's preparation without taking a caller lease, for reads that run outside the Git gate. */
    prepare: async (worktreePaths: readonly string[]) => await prepared(worktreePaths),
    /**
     * Exclusive Git ownership of Workbench threads across every repository: settlement and claim transfers into or out of
     * a thread serialize here, never on unrelated worktree writes. Take it before any worktree lease.
     */
    ownership: async <TValue>(threadIds: readonly string[], operation: () => Promise<TValue>) => {
      const keys = [...new Set(threadIds.map(threadId => `git-arc-owner\0${threadId}`))].sort((left, right) => left.localeCompare(right));
      return await transitions.runMany(keys, operation);
    },
  };
}
