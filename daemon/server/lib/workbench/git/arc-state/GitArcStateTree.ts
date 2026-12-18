/*
 * Exports:
 * - default GitArcStateTree: one immutable Git arc state, read lazily: only the trees on the paths a query names are
 *   read, each parsed once through the shared object cache, so a query costs what it touches, never the whole state.
 * - GitArcStateProposal: a stored proposal's metadata and the content commit its gitlink names.
 * - GitArcClaimHolder: one claimed path and the threads holding it.
 */
import type { ArcOutcome, ProposalMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import ByteBoundedCache from "../../../byte-bounded-cache";
import ownedBuffer from "../../../owned-buffer";
import GitObjectReadSession from "../GitObjectReadSession";
import GitObjectWriter from "../GitObjectWriter";
import GitTreeObjects, { type GitTreeEntry } from "../GitTreeObjects";
import type WorkbenchGitRepository from "../WorkbenchGitRepository";
import {
  CLAIM_MARKER, claimTriePath, fannedKey, GIT_ARC_STATE_REF, HOLDER_INDEX, isClaimComponent, repositoryPathOfClaimTrie,
  threadStatePath, type GitArcClaimKind, type GitArcClaimTrie, type GitArcThreadNode,
} from "./git-arc-state-paths";
import {
  GitArcStateEntrySchema, GitArcStateLayerSchema, GitArcStateLifecycleSchema, GitArcStateOutcomeSchema,
  GitArcStateProposalMetaSchema, parseStateBlob, type GitArcStateEntry, type GitArcStateLayer,
} from "./git-arc-state-schema";

const TREE_MODE = "40000";
const GITLINK_MODE = "160000";
const STATE_BLOB_BUDGET_BYTES = 32 * 1_024 * 1_024;
/** Rough cost of an entry beyond its bytes: key, record and map slot. */
const STATE_BLOB_OVERHEAD_BYTES = 120;
/**
 * State blobs by id, process-wide: markers, holder lists, entries and proposal metadata are small and immutable, and the
 * shared object cache keeps no blob contents, so without this every operation would read each one from the store again.
 */
const stateBlobs = ByteBoundedCache.processWide<Buffer>("gitArcStateBlobs", STATE_BLOB_BUDGET_BYTES);

export interface GitArcStateProposal {
  contentCommit: string;
  metadata: ProposalMetadata;
}

export interface GitArcClaimHolder {
  holders: string[];
  path: string;
}

function parseKind(contents: Buffer, where: string): GitArcClaimKind {
  const value = contents.toString("utf8").trim();
  if (value !== "active" && value !== "guard") throw new Error(`Git arc state claim marker ${where} is invalid.`);
  return value;
}

function parseHolders(contents: Buffer) {
  return contents.toString("utf8").split("\n").filter(Boolean);
}

export default class GitArcStateTree {
  /** The state the worktree's state ref names now; an absent ref is the empty state. */
  static async read(repository: WorkbenchGitRepository): Promise<GitArcStateTree> {
    const commit = await repository.readRef(GIT_ARC_STATE_REF);
    if (!commit) return new GitArcStateTree(repository.root, null, null);
    const [tree] = await GitObjectReadSession.read(repository.root, [`${commit}^{tree}`], "info");
    if (!tree) throw new Error(`Git arc state ${commit} has no readable tree.`);
    return new GitArcStateTree(repository.root, commit, tree.objectId);
  }

  readonly #trees: GitTreeObjects;
  /** Entries by state path; the state is immutable, so paths sharing a prefix look each folder up once. */
  readonly #nodes = new Map<string, Promise<GitTreeEntry | null>>();

  constructor(readonly root: string, readonly commit: string | null, readonly tree: string | null) {
    this.#trees = new GitTreeObjects(root, new GitObjectWriter(root));
  }

  /** The entry at `statePath`, reading only the trees along it. */
  node(statePath: string): Promise<GitTreeEntry | null> {
    let found = this.#nodes.get(statePath);
    if (!found) {
      found = this.#lookup(statePath);
      this.#nodes.set(statePath, found);
      found.catch(() => { this.#nodes.delete(statePath); });
    }
    return found;
  }

  async #lookup(statePath: string): Promise<GitTreeEntry | null> {
    if (!this.tree) return null;
    const slash = statePath.lastIndexOf("/");
    const parent = slash < 0 ? { id: this.tree, mode: TREE_MODE } : await this.node(statePath.slice(0, slash));
    if (parent?.mode !== TREE_MODE) return null;
    return (await this.#trees.readTreeIndex(parent.id)).get(statePath.slice(slash + 1)) ?? null;
  }

  async children(statePath: string) {
    const node = statePath ? await this.node(statePath) : this.tree ? { id: this.tree, mode: TREE_MODE } : null;
    return node?.mode === TREE_MODE ? await this.#trees.readTree(node.id) : [];
  }

  async blob(statePath: string) {
    const node = await this.node(statePath);
    if (!node) return null;
    if (node.mode === TREE_MODE || node.mode === GITLINK_MODE) throw new Error(`Git arc state ${statePath} is not a blob.`);
    return await this.#blobContents(node, statePath);
  }

  async threadIds() {
    return (await this.children("threads")).filter(entry => entry.mode === TREE_MODE).map(entry => entry.name);
  }

  async entry(threadId: string): Promise<GitArcStateEntry | null> {
    const statePath = threadStatePath(threadId, "entry");
    const contents = await this.blob(statePath);
    return contents ? parseStateBlob(GitArcStateEntrySchema, contents, statePath) : null;
  }

  /** Every claim in a thread's trie; costs its whole trie, so gating and transfers use `claimKinds` instead. */
  async claims(threadId: string, trie: GitArcClaimTrie = "claims") {
    const root = threadStatePath(threadId, trie);
    const claims = new Map<string, GitArcClaimKind>();
    await this.#walkMarkers(root, async (repositoryPath, marker) => {
      claims.set(repositoryPath, parseKind(await this.#blobContents(marker, `${root} marker`), `${root}:${repositoryPath}`));
    });
    return claims;
  }

  /** The marker kind at each exact path, or null; reads only the trees along those paths. */
  async claimKinds(threadId: string, paths: readonly string[], trie: GitArcClaimTrie = "claims") {
    const root = threadStatePath(threadId, trie);
    return new Map(await Promise.all(paths.map(async repositoryPath => {
      const contents = await this.blob(`${claimTriePath(root, repositoryPath)}/${CLAIM_MARKER}`);
      return [repositoryPath, contents ? parseKind(contents, `${root}:${repositoryPath}`) : null] as const;
    })));
  }

  /** Holders of each exact path in the repository-wide index. */
  async holders(paths: readonly string[]) {
    return new Map(await Promise.all(paths.map(async repositoryPath => {
      const contents = await this.blob(`${claimTriePath(HOLDER_INDEX, repositoryPath)}/${CLAIM_MARKER}`);
      return [repositoryPath, contents ? parseHolders(contents) : []] as const;
    })));
  }

  /**
   * Every claim that overlaps `repositoryPath`: claims on it or any folder above it, and every claim beneath it. Reads
   * the trees along the path, then only the subtree under it.
   */
  async overlappingHolders(repositoryPath: string): Promise<GitArcClaimHolder[]> {
    const found: GitArcClaimHolder[] = [];
    const components = repositoryPath.split("/");
    for (let depth = 1; depth < components.length; depth += 1) {
      const ancestor = components.slice(0, depth).join("/");
      const contents = await this.blob(`${claimTriePath(HOLDER_INDEX, ancestor)}/${CLAIM_MARKER}`);
      if (contents) found.push({ holders: parseHolders(contents), path: ancestor });
    }
    await this.#walkMarkers(claimTriePath(HOLDER_INDEX, repositoryPath), async (claimed, marker) => {
      found.push({ holders: parseHolders(await this.#blobContents(marker, `${HOLDER_INDEX} marker`)), path: claimed });
    }, HOLDER_INDEX);
    return found;
  }

  async proposal(threadId: string, proposalId: string): Promise<GitArcStateProposal | null> {
    const statePath = `${threadStatePath(threadId, "proposals")}/${fannedKey(proposalId)}`;
    const [meta, content] = await Promise.all([this.blob(`${statePath}/meta`), this.node(`${statePath}/content`)]);
    if (!meta) return null;
    if (content?.mode !== GITLINK_MODE) throw new Error(`Git arc state ${statePath} has no content commit.`);
    return { contentCommit: content.id, metadata: parseStateBlob(GitArcStateProposalMetaSchema, meta, `${statePath}/meta`) };
  }

  /** Every proposal id a thread stores, from its fan-out directories alone. */
  async proposalIds(threadId: string) {
    return (await this.fanned(threadStatePath(threadId, "proposals"))).map(entry => entry.name);
  }

  /** The leaf entries of a fan-out collection: proposals, checkpoints, outcomes, layers or rewrites. */
  async fanned(root: string) {
    const leaves: GitTreeEntry[] = [];
    for (const first of await this.children(root)) {
      for (const second of await this.children(`${root}/${first.name}`)) leaves.push(...await this.children(`${root}/${first.name}/${second.name}`));
    }
    return leaves;
  }

  /** An inactive plan's scope paths; costs the plan's trie. */
  async planScope(threadId: string) {
    const root = threadStatePath(threadId, "plan");
    const paths: string[] = [];
    await this.#walkMarkers(root, async repositoryPath => { paths.push(repositoryPath); });
    return paths.sort();
  }

  /** Ordered lifecycle proposal ids, and those of the arc an inactive plan sits on. */
  async lifecycles(threadId: string) {
    const statePath = threadStatePath(threadId, "lifecycle");
    const contents = await this.blob(statePath);
    return contents ? parseStateBlob(GitArcStateLifecycleSchema, contents, statePath) : { proposalIds: [], retainedProposalIds: [] };
  }

  async lifecycle(threadId: string) {
    return (await this.lifecycles(threadId)).proposalIds;
  }

  async outcome(threadId: string, sourceCheckpoint: string): Promise<ArcOutcome | null> {
    const statePath = `${threadStatePath(threadId, "outcomes")}/${fannedKey(sourceCheckpoint)}`;
    const contents = await this.blob(statePath);
    if (!contents) return null;
    const outcome = parseStateBlob(GitArcStateOutcomeSchema, contents, statePath);
    if (outcome.sourceCheckpoint !== sourceCheckpoint) throw new Error(`Git arc state ${statePath} names another checkpoint.`);
    return outcome;
  }

  async threadNode(threadId: string, node: GitArcThreadNode) {
    const statePath = threadStatePath(threadId, node);
    const entries = await this.children(statePath);
    if (!entries.length) return null;
    const links = new Map((await this.children(`${statePath}/links`))
      .filter(entry => entry.mode === GITLINK_MODE).map(entry => [entry.name, entry.id] as const));
    return { data: entries.some(entry => entry.name === "data") ? await this.blob(`${statePath}/data`) : null, links };
  }

  async layer(seq: string): Promise<GitArcStateLayer | null> {
    const statePath = `layers/${fannedKey(seq)}`;
    const contents = await this.blob(statePath);
    return contents ? parseStateBlob(GitArcStateLayerSchema, contents, statePath) : null;
  }

  async alias(commit: string) {
    return (await this.blob(`rewrites/${fannedKey(commit)}`))?.toString("utf8").trim() || null;
  }

  /** Commits a branch rewrite made `commit` from: one for an amend or replay, several for a squash. */
  async origins(commit: string) {
    return ((await this.blob(`origins/${fannedKey(commit)}`))?.toString("utf8") ?? "").split("\n").filter(Boolean);
  }

  /** A state blob's bytes; callers share the buffer and must not write to it. */
  async #blobContents(node: GitTreeEntry, where: string) {
    const cached = stateBlobs.get(node.id);
    if (cached) return cached;
    const [object] = await GitObjectReadSession.read(this.root, [node.id]);
    if (object?.type !== "blob" || !object.contents) throw new Error(`Git arc state ${where} is unreadable.`);
    const contents = ownedBuffer(object.contents);
    stateBlobs.set(node.id, contents, STATE_BLOB_OVERHEAD_BYTES + contents.length);
    return contents;
  }

  /** Visits each marker at or beneath `start`, naming the repository path relative to `root`. */
  async #walkMarkers(start: string, visit: (repositoryPath: string, marker: GitTreeEntry) => Promise<void>, root = start) {
    const node = await this.node(start);
    if (node?.mode !== TREE_MODE) return;
    const walk = async (id: string, triePath: string): Promise<void> => {
      await GitObjectReadSession.yieldSlice();
      const entries = await this.#trees.readTree(id);
      const visits: Array<Promise<void>> = [];
      for (const entry of entries) {
        if (entry.name === CLAIM_MARKER) {
          const repositoryPath = repositoryPathOfClaimTrie(root, triePath);
          if (repositoryPath !== null) visits.push(visit(repositoryPath, entry));
        } else if (entry.mode === TREE_MODE && isClaimComponent(entry.name)) {
          visits.push(walk(entry.id, `${triePath}/${entry.name}`));
        }
      }
      await Promise.all(visits);
    };
    await walk(node.id, start);
  }
}
