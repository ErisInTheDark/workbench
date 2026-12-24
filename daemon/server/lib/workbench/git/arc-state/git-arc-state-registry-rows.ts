/*
 * Exports:
 * - readGitArcStateRegistryRows: the registry rows a state tree holds, path lists rebuilt from its tries, once per tree.
 * - readGitArcStateRegistryRow: one thread's row, reading only its subtree; frozen and shared process-wide until a
 *   subtree it comes from changes.
 * - stageGitArcStateRegistryRows: stage the difference between two registry row sets into a state transaction, writing
 *   only rows that changed and, within them, only paths that changed.
 * - comparableGitArcRegistryRow: a row's facts in storage-independent form, for verifying one storage against another.
 * The bridge that lets GitArcRegistry keep its row-shaped API over the state tree. A row's path lists land by meaning:
 * live claims (the holder index sees them) go to the `claims` trie, as do unparked dirt stashes' paths as guards in every
 * phase; a row's own list while it is not live (a stash's, or an inactive plan's while its retained arc holds the live
 * claims) is parked.
 */
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { guardedGitArcDirtStashPaths } from "workbench-shared/workbench/git/git-arc-storage";
import type { GitArcRegistryEntry } from "../GitArcRegistry";
import GitObjectReadSession from "../GitObjectReadSession";
import type GitArcStateTransaction from "./GitArcStateTransaction";
import type GitArcStateTree from "./GitArcStateTree";
import { threadStatePath, type GitArcClaimKind } from "./git-arc-state-paths";

type Kinds = Map<string, GitArcClaimKind>;

function kinds(active: readonly string[] | undefined, claimed: readonly string[]): Kinds {
  const activeSet = new Set(active ?? claimed);
  return new Map(claimed.map(claimedPath => [claimedPath, activeSet.has(claimedPath) ? "active" : "guard"]));
}

function lists(byPath: ReadonlyMap<string, GitArcClaimKind>) {
  const claimed = [...byPath.keys()].sort();
  return { activeClaimedPaths: claimed.filter(claimedPath => byPath.get(claimedPath) === "active"), claimedPaths: claimed };
}

interface Placement { live: Kinds; parked: Kinds; parkedRetained: Kinds }

function lifecyclePlacement(row: GitArcRegistryEntry): Placement {
  const own = kinds(row.activeClaimedPaths, row.claimedPaths);
  const retained = row.retainedArc ? kinds(row.retainedArc.activeClaimedPaths, row.retainedArc.claimedPaths) : new Map();
  switch (row.phase ?? "active") {
    case "resolved": return { live: new Map(), parked: new Map(), parkedRetained: retained };
    case "stashed": return { live: new Map(), parked: own, parkedRetained: retained };
    case "plan": return row.retainedArc
      ? { live: retained, parked: own, parkedRetained: new Map() }
      : { live: own, parked: new Map(), parkedRetained: new Map() };
    default: return { live: own, parked: new Map(), parkedRetained: retained };
  }
}

/** Where a row's path lists live in the state tree; unparked dirt stashes guard their paths in every phase. */
function placement(row: GitArcRegistryEntry): Placement {
  const lifecycle = lifecyclePlacement(row);
  const dirt = guardedGitArcDirtStashPaths(row.dirtStashes);
  if (!dirt.length) return lifecycle;
  const live: Kinds = new Map(dirt.map(dirtPath => [dirtPath, "guard"]));
  for (const [claimed, kind] of lifecycle.live) live.set(claimed, kind);
  return { ...lifecycle, live };
}

const NOTHING: Placement = { live: new Map(), parked: new Map(), parkedRetained: new Map() };

export async function readGitArcStateRegistryRows(view: GitArcStateTree): Promise<GitArcRegistryEntry[]> {
  // An immutable tree's rows never change, so one operation rebuilds them once however often it lists.
  return [...await GitObjectReadSession.memo(`arc-state-rows:${view.root}:${view.tree}`, async () => {
    const rows: GitArcRegistryEntry[] = [];
    for (const threadId of await view.threadIds()) {
      const row = await readGitArcStateRegistryRow(view, threadId);
      if (row) rows.push(row);
    }
    return rows;
  })];
}

const ROW_SOURCES = ["entry", "claims", "parked", "parked-retained", "lifecycle"] as const;
const ROW_CACHE_LIMIT = 512;
/** Rebuilt rows by the ids of the subtrees they come from; immutable objects, so any process-wide reader may share one. */
const rowCache = new Map<string, Readonly<GitArcRegistryEntry>>();

function freezeRow(row: GitArcRegistryEntry): Readonly<GitArcRegistryEntry> {
  for (const list of [row.claimedPaths, row.activeClaimedPaths, row.proposalIds]) if (list) Object.freeze(list);
  if (row.retainedArc) {
    for (const list of [row.retainedArc.claimedPaths, row.retainedArc.activeClaimedPaths, row.retainedArc.proposalIds]) {
      if (list) Object.freeze(list);
    }
    Object.freeze(row.retainedArc);
  }
  return Object.freeze(row);
}

/** One thread's row, reading only that thread's subtree, rebuilt only when a subtree it comes from changed. */
export async function readGitArcStateRegistryRow(view: GitArcStateTree, threadId: string): Promise<GitArcRegistryEntry | null> {
  const children = await view.children(threadStatePath(threadId));
  const ids = ROW_SOURCES.map(name => children.find(child => child.name === name)?.id ?? "");
  if (!ids[0]) return null;
  const key = `${view.root}\0${threadId}\0${ids.join("\0")}`;
  const cached = rowCache.get(key);
  if (cached) {
    rowCache.delete(key);
    rowCache.set(key, cached);
    return cached as GitArcRegistryEntry;
  }
  const row = await rebuildRow(view, threadId);
  if (!row) return null;
  rowCache.set(key, freezeRow(row));
  if (rowCache.size > ROW_CACHE_LIMIT) rowCache.delete(rowCache.keys().next().value!);
  return row;
}

async function rebuildRow(view: GitArcStateTree, threadId: string): Promise<GitArcRegistryEntry | null> {
  const entry = await view.entry(threadId);
  if (!entry) return null;
  const [live, parked, parkedRetained, lifecycles] = await Promise.all([
    view.claims(threadId), view.claims(threadId, "parked"), view.claims(threadId, "parked-retained"), view.lifecycles(threadId),
  ]);
  const liveRetained = entry.phase === "plan" && Boolean(entry.retainedArc);
  // Dirt stash guards come back from the entry's own list, so the lifecycle's claims hold only its own.
  const dirt = new Set(guardedGitArcDirtStashPaths(entry.dirtStashes));
  const lifecycleLive: Kinds = dirt.size ? new Map([...live].filter(([claimed, kind]) => kind === "active" || !dirt.has(claimed))) : live;
  const own = entry.phase === "stashed" || liveRetained ? lists(parked) : entry.phase === "resolved" ? lists(new Map()) : lists(lifecycleLive);
  return {
    ...entry.acceptedVisibility ? { acceptedVisibility: entry.acceptedVisibility } : {},
    ...own,
    checkpointCommit: entry.checkpointCommit,
    intentDescription: entry.intentDescription,
    intentName: entry.intentName,
    phase: entry.phase,
    proposalId: lifecycles.proposalIds.at(-1) ?? null,
    proposalIds: lifecycles.proposalIds,
    retainedArc: entry.retainedArc ? {
      ...entry.retainedArc,
      ...lists(liveRetained ? lifecycleLive : parkedRetained),
      proposalIds: lifecycles.retainedProposalIds,
    } : null,
    savedStash: entry.savedStash,
    ...entry.dirtStashes?.length ? { dirtStashes: entry.dirtStashes } : {},
    stackTip: entry.stackTip,
    threadId,
    updatedAt: entry.updatedAt,
  };
}

function diff(before: ReadonlyMap<string, GitArcClaimKind>, after: ReadonlyMap<string, GitArcClaimKind>) {
  const changes = new Map<string, GitArcClaimKind | null>();
  for (const [claimed, kind] of after) if (before.get(claimed) !== kind) changes.set(claimed, kind);
  for (const claimed of before.keys()) if (!after.has(claimed)) changes.set(claimed, null);
  return changes;
}

export async function stageGitArcStateRegistryRows(
  transaction: GitArcStateTransaction,
  before: readonly GitArcRegistryEntry[],
  after: readonly GitArcRegistryEntry[],
) {
  const previous = new Map(before.map(row => [row.threadId, row]));
  const next = new Map(after.map(row => [row.threadId, row]));
  for (const threadId of previous.keys()) if (!next.has(threadId)) await transaction.deleteEntry(threadId);
  for (const [threadId, row] of next) {
    const old = previous.get(threadId);
    // Untouched rows are the very objects read, so only the changed few pay a deep comparison.
    if (old === row || (old && areDeeplyEqual(old, row))) continue;
    const entry = await transaction.view.entry(threadId);
    const from = old ? placement(old) : NOTHING;
    const to = placement(row);
    const ids = row.proposalIds ?? (row.proposalId ? [row.proposalId] : []);
    const retainedIds = row.retainedArc?.proposalIds ?? [];
    const lifecycleChanged = !old || !areDeeplyEqual(old.proposalIds ?? [], ids) || !areDeeplyEqual(old.retainedArc?.proposalIds ?? [], retainedIds);
    // One tree rewrite per changed row: its entry, every claim trie and its lifecycle together.
    await transaction.setRow(threadId, {
      acceptedVisibility: row.acceptedVisibility ?? null,
      checkpointCommit: row.checkpointCommit,
      intentDescription: row.intentDescription,
      intentName: row.intentName,
      lastAcceptedOutcome: entry?.lastAcceptedOutcome ?? null,
      phase: row.phase ?? "active",
      proposalId: row.proposalId ?? null,
      reloadScopes: entry?.reloadScopes ?? [],
      retainedArc: row.retainedArc ? {
        checkpointCommit: row.retainedArc.checkpointCommit, intentDescription: row.retainedArc.intentDescription,
        intentName: row.retainedArc.intentName, phase: row.retainedArc.phase,
      } : null,
      savedStash: row.savedStash ?? null,
      ...row.dirtStashes?.length ? { dirtStashes: row.dirtStashes } : {},
      stackTip: row.stackTip ?? null,
      updatedAt: row.updatedAt,
    }, [
      { changes: diff(from.live, to.live), trie: "claims" },
      { changes: diff(from.parked, to.parked), trie: "parked" },
      { changes: diff(from.parkedRetained, to.parkedRetained), trie: "parked-retained" },
    ], lifecycleChanged ? { proposalIds: ids, retainedProposalIds: retainedIds } : null);
  }
}

/** Everything a legacy reader derived from a row, with path lists as sorted kinds, so equal facts compare equal. */
export function comparableGitArcRegistryRow(row: GitArcRegistryEntry) {
  const { live, parked, parkedRetained } = placement(row);
  return {
    parkedRetained: [...parkedRetained].sort(),
    acceptedVisibility: row.acceptedVisibility ?? null,
    checkpointCommit: row.checkpointCommit,
    intentDescription: row.intentDescription,
    intentName: row.intentName,
    live: [...live].sort(),
    parked: [...parked].sort(),
    phase: row.phase ?? "active",
    proposalIds: row.proposalIds ?? (row.proposalId ? [row.proposalId] : []),
    retainedArc: row.retainedArc ? {
      checkpointCommit: row.retainedArc.checkpointCommit, intentDescription: row.retainedArc.intentDescription,
      intentName: row.retainedArc.intentName, phase: row.retainedArc.phase, proposalIds: row.retainedArc.proposalIds,
    } : null,
    savedStash: row.savedStash ?? null,
    dirtStashes: row.dirtStashes ?? [],
    stackTip: row.stackTip ?? null,
  };
}
