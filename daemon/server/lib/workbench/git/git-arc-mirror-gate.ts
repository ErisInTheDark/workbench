/*
 * Exports:
 * - GitArcMirrorClaimChange: one mirrored source thread's claims as a publication stages them, and what changed.
 * - GitArcMirrorGatePort: what the daemon's mirror owner answers for publications.
 * - default gitArcMirrorGate: what publication consults: claim growth of a mirrored source thread must install on its
 *   peer before the ref transaction commits, and every change of its claims is reported after. Each worktree's source
 *   threads are read from its state once, then kept current by the mirror owner.
 */
import type { GitMirrorClaim } from "workbench-shared/workbench/git/git-mirror-contracts";
import { normalizePathKey } from "../../comparable-path";
import type GitArcStateTree from "./arc-state/GitArcStateTree";
import { GitArcMirrorNodeSchema, parseStateBlob } from "./arc-state/git-arc-state-schema";

export interface GitArcMirrorClaimChange {
  threadId: string;
  /** Every claim the thread holds once the publication commits. */
  claims: GitMirrorClaim[];
  added: string[];
  removed: string[];
}

export interface GitArcMirrorGatePort {
  /** Installs grown claims on each peer, rejecting to fail the publication unchanged. */
  beforePublish(root: string, changes: readonly GitArcMirrorClaimChange[]): Promise<void>;
  /**
   * Told once the publication ended; a failed one leaves peers holding claims it installed, which the owner syncs back
   * to the published state. Must not throw or wait.
   */
  settled(root: string, changes: readonly GitArcMirrorClaimChange[], committed: boolean): void;
}

/** Source thread ids per worktree, once read. */
const sourcesByRoot = new Map<string, Set<string>>();
let owner: GitArcMirrorGatePort | null = null;

/** Threads whose mirror node makes them gated sources: mirroring and not stopping. */
async function readSources(view: GitArcStateTree) {
  const found = new Set<string>();
  if (!view.tree) return found;
  for (const threadId of await view.threadIds()) {
    const node = await view.threadNode(threadId, "mirror");
    if (!node?.data) continue;
    const value = parseStateBlob(GitArcMirrorNodeSchema, node.data, `threads/${threadId}/mirror`);
    if (value.role === "source" && !value.stopping) found.add(threadId);
  }
  return found;
}

async function claimsOf(tree: GitArcStateTree, threadId: string) {
  return tree.tree ? await tree.claims(threadId) : new Map();
}

const gitArcMirrorGate = {
  /** The daemon's mirror owner; publications with mirrored sources fail closed while none is registered. */
  register(port: GitArcMirrorGatePort) {
    owner = port;
    return () => { if (owner === port) owner = null; };
  },

  /** Keeps a worktree's known sources current as the owner starts and stops mirrors. */
  setSource(root: string, threadId: string, mirrored: boolean) {
    const known = sourcesByRoot.get(normalizePathKey(root));
    if (!known) return;
    if (mirrored) known.add(threadId);
    else known.delete(threadId);
  },

  /** The claim changes of mirrored source threads between a publication's base and staged state; none costs one read per worktree. */
  async changes(root: string, base: GitArcStateTree, staged: GitArcStateTree) {
    const key = normalizePathKey(root);
    let sources = sourcesByRoot.get(key);
    if (!sources) {
      sources = await readSources(base);
      sourcesByRoot.set(key, sources);
    }
    if (!sources.size) return { port: null, changes: [] as GitArcMirrorClaimChange[] };
    if (!owner) throw new Error("This folder has mirrored threads, but the mirror owner is reloading; try again.");
    const changes: GitArcMirrorClaimChange[] = [];
    for (const threadId of sources) {
      const [before, after] = await Promise.all([claimsOf(base, threadId), claimsOf(staged, threadId)]);
      const added = [...after.keys()].filter(claimed => !before.has(claimed));
      const removed = [...before.keys()].filter(claimed => !after.has(claimed));
      const rekinded = [...after].some(([claimed, kind]) => before.has(claimed) && before.get(claimed) !== kind);
      if (!added.length && !removed.length && !rekinded) continue;
      changes.push({
        threadId,
        claims: [...after].map(([claimed, kind]) => ({ path: claimed, kind })).sort((left, right) => left.path.localeCompare(right.path)),
        added: added.sort(),
        removed: removed.sort(),
      });
    }
    const port = owner;
    return { port: { beforePublish: (list: readonly GitArcMirrorClaimChange[]) => port.beforePublish(root, list),
      settled: (list: readonly GitArcMirrorClaimChange[], committed: boolean) => port.settled(root, list, committed) }, changes };
  },
};

export default gitArcMirrorGate;
