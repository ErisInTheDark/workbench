/*
 * Exports:
 * - GitClaimHistoryDiscoveryInput: root to discover, with checkpoints already imported per ref.
 * - GitClaimHistoryDiscovery: typed checkpoint candidates plus unsupported history count.
 * - default GitClaimHistoryReader: decode actual Workbench claim checkpoints and expand declared scopes to workspace files.
 */
import path from "node:path";

import {
  CHECKPOINT_METADATA_MARKER,
  GIT_ARC_THREAD_REFS,
  parseGitArcThreadRef,
  parseMarkedMetadata,
  type CheckpointMetadata,
} from "workbench-shared/workbench/git/git-arc-storage";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import type { WorkbenchGitClaimImportDiscovery } from "../../../database/stats/WorkbenchStatsImportRepository";
import { comparablePath as comparable } from "../../comparable-path";
import GitObjectReadSession from "./GitObjectReadSession";
import { parseGitRawDate } from "./GitObjectWriter";
import WorkbenchGitRepository from "./WorkbenchGitRepository";

export interface GitClaimHistoryDiscoveryInput {
  projectId: string;
  rootId: string;
  workspaceRoot: string;
  /** Checkpoint commit already imported per ref; refs still at that commit are skipped without reading them. */
  imported?: ReadonlyMap<string, string>;
}

export interface GitClaimHistoryDiscovery {
  candidates: WorkbenchGitClaimImportDiscovery[];
  unsupported: number;
}

function parseOwner(ref: string) {
  const parsed = parseGitArcThreadRef(ref);
  return parsed?.rest.startsWith("checkpoints/") ? parsed.threadId : null;
}

function activeMetadata(message: string) {
  if (!message.trimStart().startsWith(CHECKPOINT_METADATA_MARKER)) return null;
  const metadata = parseMarkedMetadata<CheckpointMetadata>(message, CHECKPOINT_METADATA_MARKER);
  if (
    !metadata
    || (metadata.kind !== "arc" && metadata.kind !== "implement")
    || !Array.isArray(metadata.scopePaths)
    || metadata.scopePaths.some((candidate) => typeof candidate !== "string" || !candidate.trim())
  ) return null;
  return metadata;
}

/** Sorted by comparable form, computing each key once rather than per comparison. */
function sortComparable(paths: Iterable<string>) {
  return [...paths].map(value => ({ key: comparable(value), value }))
    .sort((left, right) => left.key.localeCompare(right.key))
    .map(({ value }) => value);
}

function relativeWithin(candidate: string, root: string) {
  const absolute = path.resolve(candidate);
  const relative = path.relative(root, absolute).replace(/\\/gu, "/");
  return relative === "" ? "." : relative.startsWith("../") || path.isAbsolute(relative) ? null : relative;
}

export default class GitClaimHistoryReader {
  async discover(input: GitClaimHistoryDiscoveryInput): Promise<GitClaimHistoryDiscovery> {
    const repository = await WorkbenchGitRepository.tryOpen(input.workspaceRoot);
    if (!repository) return { candidates: [], unsupported: 0 };
    const refs = await repository.listRefsWithValues(GIT_ARC_THREAD_REFS);
    // Every run rediscovers the whole history; reading tens of thousands of imported checkpoint messages again only to
    // rediscover them unchanged dominated the daemon's CPU and memory after each start.
    const checkpointRefs = refs.filter(({ objectType, ref, value }) => (
      objectType === "commit" && ref.includes("/checkpoints/") && input.imported?.get(ref) !== value
    ));
    const commits = await repository.readCommits(checkpointRefs.map(({ value }) => value));
    const candidates: WorkbenchGitClaimImportDiscovery[] = [];
    let unsupported = 0;
    for (const entry of checkpointRefs) {
      await GitObjectReadSession.yieldSlice();
      const identity = commits.commits.get(entry.value);
      const owner = parseOwner(entry.ref);
      if (!identity || !owner) {
        unsupported += 1;
        continue;
      }
      let metadata: CheckpointMetadata | null;
      try {
        metadata = activeMetadata(identity.message);
      } catch {
        unsupported += 1;
        continue;
      }
      if (!metadata) {
        if (!identity.message.trimStart().startsWith(CHECKPOINT_METADATA_MARKER)) unsupported += 1;
        continue;
      }
      const observedAt = parseGitRawDate(identity.committerDate);
      if (observedAt === null) {
        unsupported += 1;
        continue;
      }
      candidates.push({
        checkpointCommit: entry.value,
        checkpointRef: entry.ref,
        observedAt,
        projectId: input.projectId,
        repositoryRoot: repository.root,
        rootId: input.rootId,
        threadId: owner,
        workspaceRoot: path.resolve(input.workspaceRoot),
      });
    }
    return { candidates, unsupported };
  }

  async hydrate(candidate: WorkbenchGitClaimImportDiscovery) {
    const repository = new WorkbenchGitRepository(candidate.repositoryRoot);
    const commit = await repository.readCommit(candidate.checkpointCommit);
    const metadata = activeMetadata(commit.message);
    if (!metadata) throw new Error(`Claim checkpoint metadata is unavailable: ${candidate.checkpointRef}`);
    const expanded = await this.expandTreeScopes(repository, commit.tree, metadata.scopePaths);
    // A workspace at its repository's root already names files exactly as the repository does.
    if (comparable(candidate.workspaceRoot) === comparable(repository.root)) return expanded;
    const paths = new Set<string>();
    for (const repoPath of expanded) {
      const relative = relativeWithin(path.resolve(repository.root, repoPath), candidate.workspaceRoot);
      if (relative) paths.add(relative);
    }
    return sortComparable(paths);
  }

  async expandScopes(input: {
    checkpointCommit: string;
    repositoryRoot: string;
    scopePaths: string[];
  }) {
    const repository = new WorkbenchGitRepository(input.repositoryRoot);
    const commit = await repository.readCommit(input.checkpointCommit);
    return await this.expandTreeScopes(repository, commit.tree, input.scopePaths);
  }

  private async expandTreeScopes(
    repository: WorkbenchGitRepository,
    tree: string,
    scopePaths: string[],
  ) {
    const scopes = repository.normalizePaths(scopePaths);
    const paths = new GitArcPathSet(await repository.listTreePaths(tree, scopes));
    for (const scope of scopes) {
      const hasExpandedPath = scope === "." ? paths.size > 0 : paths.has(scope) || paths.contains(scope);
      if (!hasExpandedPath) paths.add(scope);
    }
    return sortComparable(paths.values());
  }
}
