/*
 * Exports:
 * - GIT_ARC_STATE_REF: the per-worktree ref naming the current Git arc state commit.
 * - GIT_ARC_STATE_LAYOUT_VERSION: version of the state's written shape, keying cached test fixtures.
 * - GIT_ARC_LEGACY_ARCHIVE_REF: the conversion's recovery commit gitlinking every legacy storage tip.
 * - GIT_ARC_GITLINK_ROOT_REFS: refs whose trees' gitlinks object maintenance treats as roots.
 * - GitArcClaimKind: a claim marker: editable ownership, or a guard only (paths of pending sealed proposals).
 * - GitArcClaimTrie: a thread's claim tries.
 * - CLAIM_MARKER: the entry name marking a claimed path inside a claims trie.
 * - HOLDER_INDEX: the root of the repository-wide claims trie whose markers list holder threads.
 * - claimTriePath: a repository path's location inside a claims trie.
 * - repositoryPathOfClaimTrie: the repository path a claims-trie directory names.
 * - isClaimComponent: whether a trie entry name encodes a repository path component.
 * - GitArcThreadNode: a thread's single-purpose state nodes.
 * - threadStatePath: a thread's node, or a named child of it.
 * - fannedKey: a large collection's key split into fan-out directories, so one edit never rewrites a huge tree.
 * State tree layout (every path relative to the state commit's tree):
 *   threads/<thread>/entry               thread entry blob
 *   threads/<thread>/claims/<trie>       the thread's claims
 *   threads/<thread>/parked/<trie>       a row's paths while they are not live: a stash's, or an inactive plan's
 *                                        own list while its retained arc's claims are the live ones
 *   threads/<thread>/parked-retained/<trie>  a retained arc's claims while they are not live (a stash over a plan)
 *   threads/<thread>/plan/<trie>         an inactive plan's scope
 *   threads/<thread>/lifecycle           ordered lifecycle proposal ids
 *   threads/<thread>/outcomes/<fanned>   arc outcome blob per source checkpoint
 *   threads/<thread>/checkpoints/<fanned> gitlink per checkpoint in the thread's timeline
 *   threads/<thread>/roots/<field>       gitlinks keeping every commit the entry names reachable
 *   threads/<thread>/<node>              claim-loss, stash, dirt-stash, edit-session, process-documents, process-documents-scratch,
 *                                        mirror (a source thread's peer, or a replica's source and last applied content)
 *   threads/<thread>/proposals/<fanned>  proposal node: `meta` blob + `content` gitlink
 *   claims/<trie>                        holder index: marker blob lists holder thread ids
 *   layers/<fanned seq>                  stack layer blob
 *   rewrites/<fanned commit>             rewritten commit id blob
 *   origins/<fanned commit>              newline-separated commits a branch rewrite made this commit from
 */
import { normalizeThreadId } from "workbench-shared/workbench/git/git-arc-storage";

export const GIT_ARC_STATE_REF = "refs/worktree/workbench/state";
/** Bumped whenever what arc code writes into the state changes shape, so cached test fixtures rebuild under it. */
export const GIT_ARC_STATE_LAYOUT_VERSION = 4;
export const GIT_ARC_LEGACY_ARCHIVE_REF = "refs/worktree/workbench/legacy-archive";
/** Commits whose trees hold gitlinks Workbench keeps alive; Git's own reachability never follows gitlinks. */
export const GIT_ARC_GITLINK_ROOT_REFS: readonly string[] = [GIT_ARC_STATE_REF, GIT_ARC_LEGACY_ARCHIVE_REF];

export type GitArcClaimKind = "active" | "guard";

/** A thread's claim tries: live claims (the holder index follows them), and path lists parked while not live. */
export type GitArcClaimTrie = "claims" | "parked" | "parked-retained";

/** Repository path components are prefixed, so no file name can collide with the marker or a reserved name. */
const COMPONENT_PREFIX = "~";
export const CLAIM_MARKER = "=";
export const HOLDER_INDEX = "claims";

export function claimTriePath(root: string, repositoryPath: string) {
  const components = repositoryPath.split("/");
  if (!repositoryPath || components.some(component => !component || component === "." || component === "..")) {
    throw new Error(`Invalid claim path ${JSON.stringify(repositoryPath)}.`);
  }
  return `${root}/${components.map(component => `${COMPONENT_PREFIX}${component}`).join("/")}`;
}

/** Null for the trie root itself. */
export function repositoryPathOfClaimTrie(root: string, triePath: string) {
  if (triePath === root) return null;
  const relative = triePath.slice(root.length + 1).split("/");
  if (relative.some(component => !component.startsWith(COMPONENT_PREFIX))) throw new Error(`Malformed claims trie path ${triePath}.`);
  return relative.map(component => component.slice(COMPONENT_PREFIX.length)).join("/");
}

export function isClaimComponent(name: string) {
  return name.startsWith(COMPONENT_PREFIX);
}

/** Single-purpose nodes a thread may hold besides its entry, tries and proposals. */
export type GitArcThreadNode = "claim-loss" | "dirt-stash" | "edit-session" | "mirror" | "process-documents" | "process-documents-scratch" | "stash";

export function threadStatePath(
  threadId: string,
  child?: "checkpoints" | "claims" | "entry" | "lifecycle" | "outcomes" | "parked" | "parked-retained" | "plan" | "proposals" | "roots" | GitArcThreadNode,
) {
  const node = `threads/${normalizeThreadId(threadId)}`;
  return child ? `${node}/${child}` : node;
}

/** `ab12…` becomes `ab/12/ab12…`: two levels of fan-out keep every directory small. */
export function fannedKey(key: string) {
  if (!/^[A-Za-z0-9._-]{5,}$/u.test(key)) throw new Error(`Invalid state key ${JSON.stringify(key)}.`);
  return `${key.slice(0, 2)}/${key.slice(2, 4)}/${key}`;
}
