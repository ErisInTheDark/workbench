/*
 * Exports:
 * - default WorkbenchGitArcWaitController: own live plan-wait dependencies and notify their observers.
 */
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { GitArcWait } from "workbench-shared/workbench/git/git-arc-wait";

export default class WorkbenchGitArcWaitController {
  private readonly waits = new Map<symbol, { threadId: WorkbenchThreadId; claims: GitArcWait | null }>();
  private readonly listeners = new Set<(threadId: WorkbenchThreadId) => void>();

  register(threadId: WorkbenchThreadId) {
    const key = Symbol();
    const state = { threadId, claims: null as GitArcWait | null };
    this.waits.set(key, state);
    return {
      update: (claims: GitArcWait | null) => {
        if (!this.waits.has(key) || JSON.stringify(state.claims) === JSON.stringify(claims)) return;
        state.claims = claims;
        this.notify(threadId);
      },
      dispose: () => {
        if (this.waits.delete(key) && state.claims) this.notify(threadId);
      },
    };
  }

  read(threadId: WorkbenchThreadId): GitArcWait | null {
    const owners = new Map<WorkbenchThreadId, Set<string>>();
    for (const state of this.waits.values()) {
      if (state.threadId !== threadId) continue;
      for (const owner of state.claims?.owners ?? []) {
        const paths = owners.get(owner.threadId) ?? new Set<string>();
        for (const path of owner.paths) paths.add(path);
        owners.set(owner.threadId, paths);
      }
    }
    return owners.size ? { owners: [...owners].map(([threadId, paths]) => ({ threadId, paths: [...paths].sort() })) } : null;
  }

  subscribe(listener: (threadId: WorkbenchThreadId) => void) {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  private notify(threadId: WorkbenchThreadId) {
    for (const listener of this.listeners) listener(threadId);
  }

  dispose() {
    this.waits.clear();
    this.listeners.clear();
  }
}
