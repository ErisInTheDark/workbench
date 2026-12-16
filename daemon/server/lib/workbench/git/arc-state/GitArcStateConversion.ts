/*
 * Exports:
 * - GitArcStateConversionResult: what one repository's cutover wrote, verified and deleted.
 * - LEGACY_REGISTRY_TOMBSTONE: the legacy registry a cut-over repository keeps, which legacy readers refuse.
 * - default GitArcStateConversion: cut one repository over from legacy Git arc storage (registry blob, per-thread ref
 *   namespaces, rewrite map) to the state tree in three steps: write the state from the live legacy facts, verify it
 *   thread by thread against what legacy readers derived, then archive every legacy tip under one commit and delete the
 *   legacy refs in one transaction. A mismatch stops before anything is deleted and fails closed.
 */
import {
  GIT_ARC_THREAD_REFS, PROPOSAL_METADATA_MARKER, parseGitArcThreadRef, parseMarkedMetadata, type ArcOutcome, type ProposalMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";
import path from "node:path";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import gitRepositoryFacts from "../git-repository-facts";
import { COMMIT_REWRITE_MAP_REF } from "../GitArcHistoryRewriter";
import GitArcRegistry, { REGISTRY_REF, type GitArcRegistryEntry } from "../GitArcRegistry";
import GitCheckpointStore from "../GitCheckpointStore";
import GitObjectReadSession from "../GitObjectReadSession";
import GitObjectWriter from "../GitObjectWriter";
import GitTreeObjects, { type GitTreeEntry } from "../GitTreeObjects";
import type WorkbenchGitRepository from "../WorkbenchGitRepository";
import GitArcStateTransaction from "./GitArcStateTransaction";
import GitArcStateTree from "./GitArcStateTree";
import {
  GIT_ARC_LEGACY_ARCHIVE_REF as LEGACY_ARCHIVE_REF, GIT_ARC_STATE_REF, threadStatePath, type GitArcThreadNode,
} from "./git-arc-state-paths";
import {
  comparableGitArcRegistryRow, readGitArcStateRegistryRows, stageGitArcStateRegistryRows,
} from "./git-arc-state-registry-rows";
import { withLegacyGitArcStorage } from "./git-arc-state-switch";

export interface GitArcStateConversionResult {
  converted: boolean;
  deletedRefs: number;
  threads: number;
}

/**
 * What a cut-over repository's legacy registry ref names: a provider-keyed version that legacy readers refuse to read,
 * so an operation an older generation admitted before the cutover fails closed instead of writing legacy storage.
 */
export const LEGACY_REGISTRY_TOMBSTONE = `${JSON.stringify({ entries: [], movedTo: GIT_ARC_STATE_REF, version: 1 })}\n`;

const NODE_OF_REF: Readonly<Record<string, GitArcThreadNode>> = {
  "arc-stash": "stash", "claim-loss": "claim-loss", "edit-session": "edit-session", "process-documents": "process-documents",
  "process-documents-scratch": "process-documents-scratch",
};
const THREAD_NODES = Object.values(NODE_OF_REF);
const TREE_MODE = "40000";

type LegacyRef = { rest: string; value: string };

/** What verification compares per thread: the registry row legacy readers saw, plus everything stored beside it. */
interface Facts {
  nodes: Array<[string, string]>;
  planScope: string[];
  proposals: Array<[string, string]>;
  row: ReturnType<typeof comparableGitArcRegistryRow> | null;
  /** Checkpoint commits in the thread's timeline. */
  timeline: string[];
}

export default class GitArcStateConversion {
  /** Reads and deletes legacy storage through legacy-mode readers, whatever the caller's mode. */
  static async convert(repository: WorkbenchGitRepository): Promise<GitArcStateConversionResult> {
    return await withLegacyGitArcStorage(async () => await this.#convert(repository));
  }

  static async #convert(repository: WorkbenchGitRepository): Promise<GitArcStateConversionResult> {
    const [registry, state] = await Promise.all([repository.readBlobAtRef(REGISTRY_REF), repository.readRef(GIT_ARC_STATE_REF)]);
    const legacyRefs = await repository.listRefsWithValues(GIT_ARC_THREAD_REFS);
    const tombstoned = !registry || registry.contents === LEGACY_REGISTRY_TOMBSTONE;
    const unchanged = { converted: false, deletedRefs: 0, threads: 0 };
    if (state && tombstoned && !legacyRefs.length) return unchanged;
    const rows = !registry || (state && tombstoned) ? [] : await new GitArcRegistry(repository).list();
    if (state) {
      // A cutover that found nothing writes no state, so a later operation can start one beside the empty registry.
      if (legacyRefs.length || rows.length || await repository.readRef(COMMIT_REWRITE_MAP_REF)) {
        throw new Error("Git arc storage holds both legacy refs and a state tree; refusing to convert twice.");
      }
      await repository.updateRefs([await this.#tombstone(repository, registry!.blob)], []);
      return unchanged;
    }
    const registryBlob = registry?.blob ?? null;

    const store = new GitCheckpointStore(repository);
    // Tens of thousands of objects: written unflushed, then packed (one flush) before any ref names them.
    const transaction = await GitArcStateTransaction.begin(repository, { durable: false });
    await stageGitArcStateRegistryRows(transaction, [], rows);
    const refsByThread = Map.groupBy(legacyRefs.flatMap(entry => {
      const parsed = parseGitArcThreadRef(entry.ref);
      return parsed ? [{ ...entry, ...parsed }] : [];
    }), ({ threadId }) => threadId);
    const rowsByThread = new Map(rows.map(row => [row.threadId, row]));
    const expected = new Map<string, Facts>();
    for (const threadId of new Set([...rowsByThread.keys(), ...refsByThread.keys()])) {
      expected.set(threadId, await this.#writeThread(repository, store, transaction, threadId, rowsByThread.get(threadId) ?? null, refsByThread.get(threadId) ?? []));
    }
    // Stack layers stay in their tip commits' parent chain until the stack owner reads `layers/`; a copy now would go stale.
    await this.#writeAliases(repository, transaction);

    const update = await transaction.commit("convert legacy git arc storage");
    if (!update) return { converted: false, deletedRefs: 0, threads: 0 };
    const converted = new GitArcStateTree(repository.root, update.newValue, transaction.view.tree);
    const convertedRows = new Map((await readGitArcStateRegistryRows(converted)).map(row => [row.threadId, row]));
    for (const [threadId, facts] of expected) {
      const actual = await this.#readFacts(converted, threadId, convertedRows.get(threadId) ?? null);
      if (!areDeeplyEqual(actual, facts)) {
        throw new Error(`Git arc state conversion of thread ${threadId} did not verify; legacy storage left untouched.`);
      }
    }

    const deleted = [
      ...legacyRefs.map(({ ref, value }) => ({ oldValue: value, ref })),
      ...await repository.readRef(COMMIT_REWRITE_MAP_REF).then(value => value ? [{ oldValue: value, ref: COMMIT_REWRITE_MAP_REF }] : []),
    ];
    const archive = await this.#archive(repository, [...deleted, ...registryBlob ? [{ oldValue: registryBlob, ref: REGISTRY_REF }] : []]);
    const tombstone = await this.#tombstone(repository, registryBlob);
    await this.#pack(repository, [update.newValue, archive]);
    await repository.updateRefs([update, { newValue: archive, oldValue: null, ref: LEGACY_ARCHIVE_REF }, tombstone], deleted);
    await repository.run(["prune-packed", "-q"]);
    return { converted: true, deletedRefs: deleted.length + (registryBlob ? 1 : 0), threads: expected.size };
  }

  static async #tombstone(repository: WorkbenchGitRepository, registryBlob: string | null) {
    return { newValue: await repository.writeBlob(LEGACY_REGISTRY_TOMBSTONE), oldValue: registryBlob, ref: REGISTRY_REF };
  }

  /**
   * The conversion's objects, written unflushed, become one flushed pack before any ref names them, so a crash never
   * leaves the state ref naming objects that did not reach the disk; object reads also stay fast without tens of
   * thousands of loose files. Objects an alternate holds are left out.
   */
  static async #pack(repository: WorkbenchGitRepository, tips: readonly string[]) {
    const objects = await repository.runWithInput(["rev-list", "--objects", "--no-object-names", "--stdin"], `${tips.join("\n")}\n`);
    const { objectsDirectory } = await gitRepositoryFacts(repository.root);
    await repository.runWithInput(["pack-objects", "--local", "--incremental", "-q", path.join(objectsDirectory, "pack", "pack")], objects);
  }

  /** Everything stored beside a thread's registry row: plan scope, proposals, outcomes and single-purpose nodes. */
  static async #writeThread(
    repository: WorkbenchGitRepository,
    store: GitCheckpointStore,
    transaction: GitArcStateTransaction,
    threadId: string,
    row: GitArcRegistryEntry | null,
    refs: readonly LegacyRef[],
  ): Promise<Facts> {
    const nodes: Array<[string, string]> = [];
    for (const { rest, value } of refs) {
      const node = NODE_OF_REF[rest];
      if (!node) continue;
      await transaction.setThreadNode(threadId, node, { links: { tip: value } });
      nodes.push([node, value]);
    }
    const planScope = row?.phase === "plan" ? (await store.readCheckpoint(threadId, row.checkpointCommit)).metadata?.scopePaths ?? [] : [];
    await transaction.setPlanScope(threadId, new Map(planScope.map(scoped => [scoped, true])));
    // One batched read and one tree write per collection: per-item writes made a large repository's conversion write
    // tens of thousands of intermediate trees.
    const proposalRefs = refs.filter(({ rest }) => rest.startsWith("checkpoint-proposals/"));
    const commits = (await repository.readCommits(proposalRefs.map(({ value }) => value))).commits;
    const proposals: Array<[string, string]> = [];
    const loaded = proposalRefs.map(({ rest, value }) => {
      const identity = commits.get(value);
      const metadata = identity ? parseMarkedMetadata<ProposalMetadata>(identity.message, PROPOSAL_METADATA_MARKER) : null;
      if (!metadata) throw new Error(`Legacy proposal ${rest} of thread ${threadId} is unreadable.`);
      proposals.push([metadata.proposalId, metadata.status]);
      return { contentCommit: value, metadata };
    });
    await transaction.setProposals(threadId, loaded);
    // Outcome refs already name their blobs, keyed by source checkpoint, so they move as they are.
    const outcomes = refs.filter(({ rest }) => rest.startsWith("arc-outcomes/"))
      .map(({ rest, value }) => ({ blob: value, sourceCheckpoint: rest.slice("arc-outcomes/".length), threadId }));
    // Every checkpoint ref joins the thread's timeline: lineage walks, stack layers and receipts read them by commit.
    const timeline = [...new Set(refs.filter(({ rest }) => rest.startsWith("checkpoints/")).map(({ value }) => value))].sort();
    if (timeline.length || outcomes.length) {
      await transaction.setTimeline(timeline.map(commit => ({ commit, present: true, threadId })), outcomes);
    }
    return {
      nodes: nodes.sort(), planScope: [...planScope].sort(), proposals: proposals.sort(),
      row: row ? comparableGitArcRegistryRow(row) : null, timeline,
    };
  }

  static async #readFacts(state: GitArcStateTree, threadId: string, row: GitArcRegistryEntry | null): Promise<Facts> {
    const nodes: Array<[string, string]> = [];
    for (const node of THREAD_NODES) {
      const tip = (await state.threadNode(threadId, node))?.links.get("tip");
      if (tip) nodes.push([node, tip]);
    }
    const proposals = await Promise.all((await state.proposalIds(threadId)).map(async id => (
      [id, (await state.proposal(threadId, id))!.metadata.status] as [string, string]
    )));
    const timeline = (await state.fanned(threadStatePath(threadId, "checkpoints"))).map(({ id }) => id).sort();
    return {
      nodes: nodes.sort(), planScope: await state.planScope(threadId), proposals: proposals.sort(),
      row: row ? comparableGitArcRegistryRow(row) : null, timeline,
    };
  }

  static async #writeAliases(repository: WorkbenchGitRepository, transaction: GitArcStateTransaction) {
    const map = await repository.readBlobAtRef(COMMIT_REWRITE_MAP_REF);
    if (!map) return;
    const parsed = JSON.parse(map.contents) as { aliases?: Record<string, string> } | Record<string, string>;
    const aliases = "aliases" in parsed && parsed.aliases && typeof parsed.aliases === "object" ? parsed.aliases : parsed as Record<string, string>;
    await transaction.setAliases(new Map(Object.entries(aliases).flatMap(([from, to]) => typeof to === "string" ? [[from, to] as const] : [])));
  }

  /** One commit whose tree links every legacy tip, so deleted storage stays recoverable until maintenance expires it. */
  static async #archive(repository: WorkbenchGitRepository, legacy: ReadonlyArray<{ oldValue: string; ref: string }>) {
    const objects = await GitObjectReadSession.read(repository.root, legacy.map(({ oldValue }) => oldValue), "info");
    const modes: Readonly<Record<string, string>> = { blob: "100644", commit: "160000", tree: TREE_MODE };
    const entries: GitTreeEntry[] = legacy.flatMap(({ oldValue, ref }, index) => {
      const mode = modes[objects[index]?.type ?? ""];
      const name = ref.replace(/\//gu, "~");
      return mode ? [{ id: oldValue, mode, name, nameBytes: Buffer.from(name, "utf8") }] : [];
    });
    const tree = await new GitTreeObjects(repository.root, new GitObjectWriter(repository.root)).writeTree(entries);
    return await repository.createCommitFromTree(tree, null, "legacy git arc storage archive");
  }
}
