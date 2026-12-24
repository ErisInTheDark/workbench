/*
 * Exports:
 * - GitArcVirtualRef: a per-thread checkpoint, proposal or outcome ref name, or a single-valued thread storage ref
 *   (claim-loss, arc-stash, dirt-stash, edit-session, process-documents, process-documents-scratch), as legacy storage kept them.
 * - parseVirtualArcRef: the thread and key a virtual ref names, or null for any other ref.
 * - isVirtualArcNamespace: whether a ref listing namespace covers virtual refs.
 * - stageVirtualArcRefs: turn virtual ref updates and deletions into staged state edits, returning the real ones left.
 * - readVirtualArcRef: the object a virtual ref names in a state.
 * - listVirtualArcRefs: the virtual refs a namespace covers in a state, with their objects and types.
 * Once the state tree is enabled, callers keep naming checkpoints, proposals and outcomes by their legacy per-thread refs;
 * the repository boundary answers those names from the state tree, so no per-checkpoint ref is ever written again.
 */
import {
  GIT_ARC_THREAD_REFS, PROPOSAL_METADATA_MARKER, checkpointNamespace, normalizeThreadId, outcomeRef, parseGitArcThreadRef,
  parseMarkedMetadata, proposalNamespace, threadStorageRef, type GitArcThreadRefKind, type ProposalMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";
import GitObjectReadSession from "../GitObjectReadSession";
import type { GitRefUpdate } from "../WorkbenchGitRepository";
import type GitArcStateTransaction from "./GitArcStateTransaction";
import type GitArcStateTree from "./GitArcStateTree";
import { fannedKey, threadStatePath, type GitArcThreadNode } from "./git-arc-state-paths";

export interface GitArcVirtualRef {
  key: string;
  kind: "checkpoint" | "node" | "outcome" | "proposal";
  threadId: string;
}

const COMMIT = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/u;
/** A thread's single-valued storage refs, each now a state node whose `tip` link holds the ref's commit. */
const NODE_OF_REF: Readonly<Record<string, GitArcThreadNode>> = {
  "arc-stash": "stash", "claim-loss": "claim-loss", "dirt-stash": "dirt-stash", "edit-session": "edit-session", "process-documents": "process-documents",
  "process-documents-scratch": "process-documents-scratch",
};
const REF_OF_NODE = Object.fromEntries(Object.entries(NODE_OF_REF).map(([ref, node]) => [node, ref])) as Record<GitArcThreadNode, string>;

export function parseVirtualArcRef(ref: string): GitArcVirtualRef | null {
  const parsed = parseGitArcThreadRef(ref);
  if (!parsed) return null;
  const node = NODE_OF_REF[parsed.rest];
  if (node) return { key: node, kind: "node", threadId: parsed.threadId };
  const [kind, name, ...rest] = parsed.rest.split("/");
  if (!name || rest.length) return null;
  if (kind === "checkpoints") {
    // A thread's timeline holds commits, so a checkpoint's name only locates it: callers derive names from legacy ones
    // (timestamp, short commit), and updates and deletions act on the commits they name.
    const commit = name.slice(name.lastIndexOf("-") + 1);
    return { key: COMMIT.test(commit) ? commit : name, kind: "checkpoint", threadId: parsed.threadId };
  }
  if (kind === "checkpoint-proposals") return { key: name, kind: "proposal", threadId: parsed.threadId };
  if (kind === "arc-outcomes" && COMMIT.test(name)) return { key: name, kind: "outcome", threadId: parsed.threadId };
  return null;
}

function virtualName(threadId: string, kind: GitArcVirtualRef["kind"], key: string) {
  if (kind === "node") return threadStorageRef(threadId, REF_OF_NODE[key as GitArcThreadNode] as GitArcThreadRefKind);
  if (kind === "checkpoint") return `${checkpointNamespace(threadId)}/${key}`;
  if (kind === "proposal") return `${proposalNamespace(threadId)}/${key}`;
  return outcomeRef(threadId, key);
}

export function isVirtualArcNamespace(namespace: string) {
  return namespace === GIT_ARC_THREAD_REFS || namespace.startsWith(`${GIT_ARC_THREAD_REFS}/`);
}

export async function stageVirtualArcRefs(
  root: string,
  transaction: GitArcStateTransaction,
  updates: readonly GitRefUpdate[],
  deletes: ReadonlyArray<{ oldValue?: string; ref: string }>,
) {
  const realUpdates: GitRefUpdate[] = [];
  const realDeletes: Array<{ oldValue?: string; ref: string }> = [];
  // History remaps move thousands of checkpoints and outcomes at once, so those land as one tree write; reads here see
  // the pending ones first, keeping the same outcome as applying each change in order.
  const timeline = new Map<string, { commit: string; present: boolean; threadId: string }>();
  const outcomes = new Map<string, { blob: string | null; sourceCheckpoint: string; threadId: string }>();
  const setTimeline = (threadId: string, commit: string, present: boolean) => timeline.set(`${threadId}\0${commit}`, { commit, present, threadId });
  const inTimeline = async (threadId: string, commit: string) => (
    timeline.get(`${threadId}\0${commit}`)?.present
      ?? Boolean(await transaction.view.node(`${threadStatePath(threadId, "checkpoints")}/${fannedKey(commit)}`))
  );
  const read = async (ref: string, target: GitArcVirtualRef) => {
    const pending = target.kind === "outcome" ? outcomes.get(`${target.threadId}\0${target.key}`) : undefined;
    return pending ? pending.blob : await readVirtualArcRef(transaction.view, ref);
  };
  for (const update of updates) {
    const target = parseVirtualArcRef(update.ref);
    if (!target) {
      realUpdates.push(update);
      continue;
    }
    if (target.kind === "checkpoint") {
      // Moving a checkpoint to a rewritten commit replaces that commit in the timeline.
      const replaced = update.oldValue ?? null;
      if (replaced && replaced !== update.newValue) {
        if (!await inTimeline(target.threadId, replaced) && !await inTimeline(target.threadId, update.newValue)) {
          throw new Error(`Git arc ref ${update.ref} changed before its update.`);
        }
        setTimeline(target.threadId, replaced, false);
      }
      setTimeline(target.threadId, update.newValue, true);
      continue;
    }
    // A state already holding the new value is accepted, as when a reverted state update travels with these refs.
    const current = await read(update.ref, target);
    if (update.oldValue !== undefined && current !== update.oldValue && current !== update.newValue) {
      throw new Error(`Git arc ref ${update.ref} changed before its update.`);
    }
    if (target.kind === "node") await transaction.setThreadNode(target.threadId, target.key as GitArcThreadNode, { links: { tip: update.newValue } });
    else if (target.kind === "outcome") {
      outcomes.set(`${target.threadId}\0${target.key}`, { blob: update.newValue, sourceCheckpoint: target.key, threadId: target.threadId });
    } else {
      const [object] = await GitObjectReadSession.read(root, [update.newValue]);
      const metadata = object?.type === "commit" && object.contents
        ? parseMarkedMetadata<ProposalMetadata>(object.contents.toString("utf8").slice(object.contents.indexOf("\n\n") + 2), PROPOSAL_METADATA_MARKER)
        : null;
      if (!metadata || metadata.proposalId !== target.key) throw new Error(`Git arc proposal ${update.ref} names no matching proposal commit.`);
      await transaction.setProposal(target.threadId, metadata, update.newValue);
    }
  }
  for (const deletion of deletes) {
    const target = parseVirtualArcRef(deletion.ref);
    if (!target) {
      realDeletes.push(deletion);
      continue;
    }
    if (target.kind === "checkpoint") {
      const commit = deletion.oldValue ?? (COMMIT.test(target.key) ? target.key : null);
      if (!commit) throw new Error(`Git arc ref ${deletion.ref} names no checkpoint commit to delete.`);
      setTimeline(target.threadId, commit, false);
      continue;
    }
    const current = await read(deletion.ref, target);
    if (deletion.oldValue !== undefined && current !== deletion.oldValue && current !== null) {
      throw new Error(`Git arc ref ${deletion.ref} changed before its deletion.`);
    }
    if (target.kind === "node") await transaction.setThreadNode(target.threadId, target.key as GitArcThreadNode, null);
    else if (target.kind === "outcome") outcomes.set(`${target.threadId}\0${target.key}`, { blob: null, sourceCheckpoint: target.key, threadId: target.threadId });
    else await transaction.deleteProposal(target.threadId, target.key);
  }
  if (timeline.size || outcomes.size) await transaction.setTimeline([...timeline.values()], [...outcomes.values()]);
  return { deletes: realDeletes, updates: realUpdates };
}

export async function readVirtualArcRef(view: GitArcStateTree, ref: string) {
  const target = parseVirtualArcRef(ref);
  if (!target) return null;
  if (target.kind === "node") return (await view.threadNode(target.threadId, target.key as GitArcThreadNode))?.links.get("tip") ?? null;
  if (target.kind === "proposal") return (await view.proposal(target.threadId, target.key))?.contentCommit ?? null;
  const child = target.kind === "checkpoint" ? "checkpoints" : "outcomes";
  return (await view.node(`${threadStatePath(target.threadId, child)}/${fannedKey(target.key)}`))?.id ?? null;
}

/** Virtual refs under `namespace`, which may be the whole thread root, one thread, or one of its collections. */
export async function listVirtualArcRefs(view: GitArcStateTree, namespace: string) {
  const listed: Array<{ objectType: string; ref: string; value: string }> = [];
  const threadIds = namespace === GIT_ARC_THREAD_REFS
    ? await view.threadIds()
    : [normalizeThreadId(namespace.slice(GIT_ARC_THREAD_REFS.length + 1).split("/")[0] ?? "")];
  const collection = namespace.split("/").slice(5).join("/");
  for (const threadId of threadIds) {
    for (const node of Object.values(NODE_OF_REF)) {
      if (collection && collection !== REF_OF_NODE[node]) continue;
      const tip = (await view.threadNode(threadId, node))?.links.get("tip");
      if (tip) listed.push({ objectType: "commit", ref: virtualName(threadId, "node", node), value: tip });
    }
    if (!collection || collection === "checkpoints") {
      for (const entry of await view.fanned(threadStatePath(threadId, "checkpoints"))) {
        listed.push({ objectType: "commit", ref: virtualName(threadId, "checkpoint", entry.name), value: entry.id });
      }
    }
    if (!collection || collection === "checkpoint-proposals") {
      // A listing needs only each proposal's content gitlink, a tree entry, never its metadata blob.
      const root = threadStatePath(threadId, "proposals");
      for (const entry of await view.fanned(root)) {
        const content = (await view.node(`${root}/${fannedKey(entry.name)}/content`))?.id;
        if (content) listed.push({ objectType: "commit", ref: virtualName(threadId, "proposal", entry.name), value: content });
      }
    }
    if (!collection || collection === "arc-outcomes") {
      for (const entry of await view.fanned(threadStatePath(threadId, "outcomes"))) {
        listed.push({ objectType: "blob", ref: virtualName(threadId, "outcome", entry.name), value: entry.id });
      }
    }
  }
  return listed.sort((left, right) => left.ref.localeCompare(right.ref));
}
