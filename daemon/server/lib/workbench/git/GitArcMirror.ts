/*
 * Exports:
 * - default GitArcMirror: both ends of mirroring one thread's held paths into another daemon's folder of its project.
 *   The source exports sends (`exportInstall`); the peer installs them as a replica holder entry (`receiveInstall`), so its
 *   own threads collide with them, returning paths that leave the replica to its HEAD (`removeReplica` for all of them);
 *   a remote command's changes travel back the same way (`exportPullBack`, `applyPullBack`).
 */
import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeThreadId } from "workbench-shared/workbench/git/git-arc-storage";
import {
  GIT_MIRROR_MANIFEST, GitMirrorManifestSchema, type GitMirrorClaim, type GitMirrorManifest, type GitMirrorPeerFacts,
  type GitMirrorReceiveResult,
} from "workbench-shared/workbench/git/git-mirror-contracts";
import { DaemonIdSchema, ProjectIdSchema } from "workbench-shared/workbench/identity";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import GitArcRegistry, { type GitArcRegistryEntry } from "./GitArcRegistry";
import GitCheckpointStore from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import WorkbenchGitRepository, { type GitRefUpdate, type GitTreeFile } from "./WorkbenchGitRepository";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import type GitArcStateTree from "./arc-state/GitArcStateTree";
import { GitArcMirrorNodeSchema, parseStateBlob, type GitArcMirrorNode } from "./arc-state/git-arc-state-schema";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";

const SEND_NAMESPACE = "refs/workbench/mirror-send";
const MAX_KEPT_REPORTS = 200;
/** Platforms whose default filesystems fold case, so two paths differing only in case cannot both exist. */
const CASE_FOLDING = new Set<NodeJS.Platform>(["win32", "darwin"]);

function sorted(paths: Iterable<string>) {
  return [...new Set(paths)].sort((left, right) => left.localeCompare(right));
}

function nodeData(value: GitArcMirrorNode) {
  return Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
}

export default class GitArcMirror {
  constructor(
    private readonly repository: WorkbenchGitRepository,
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {}

  static sendRef(sendId: string) {
    return `${SEND_NAMESPACE}/${sendId}`;
  }

  /** A thread's mirror node in `view`, and the content commit it last pushed (source) or applied (replica). */
  static async node(view: GitArcStateTree, threadId: string) {
    const node = await view.threadNode(threadId, "mirror");
    if (!node?.data) return null;
    return {
      value: parseStateBlob(GitArcMirrorNodeSchema, node.data, `threads/${normalizeThreadId(threadId)}/mirror`),
      content: node.links.get("content") ?? null,
    };
  }

  /** This daemon's facts a source needs to write commands for it. */
  static peerFacts(shell: GitMirrorPeerFacts["shell"]): GitMirrorPeerFacts {
    return { platform: process.platform, shell };
  }

  private async view() {
    return (await GitArcStateTransaction.forOperation(this.repository)).view;
  }

  async read(threadId: string) {
    return await GitObjectReadSession.run(async () => await GitArcMirror.node(await this.view(), threadId));
  }

  /** Every mirror node in this worktree, by thread. */
  async list() {
    return await GitObjectReadSession.run(async () => {
      const view = await this.view();
      const found: Array<{ threadId: string; value: GitArcMirrorNode; content: string | null }> = [];
      for (const threadId of await view.threadIds()) {
        const node = await GitArcMirror.node(view, threadId);
        if (node) found.push({ threadId, ...node });
      }
      return found;
    });
  }

  /** Replaces (null removes) a thread's mirror node, publishing it alone. */
  async writeNode(threadId: string, value: GitArcMirrorNode | null, content: string | null = null) {
    await GitObjectReadSession.run(async () => {
      const transaction = await GitArcStateTransaction.forOperation(this.repository);
      await transaction.setThreadNode(threadId, "mirror", value ? { data: nodeData(value), ...content ? { links: { content } } : {} } : null);
      await this.repository.updateRefs([]);
    });
  }

  /**
   * Packs `threadId`'s held paths and chosen ignored files into one send commit named by a short-lived send ref; the
   * caller deletes it once streamed. `claims` defaults to the published ones; a publication passes its staged ones.
   */
  async exportInstall(threadId: string, options: {
    title: string; hostname: string; rootPath: string; ignoredRoots: readonly string[]; claims?: readonly GitMirrorClaim[];
  }) {
    return await GitObjectReadSession.run(async () => {
      const repository = this.repository;
      const head = await repository.headOrNull();
      if (!head) throw new Error("Mirroring needs a checkout with commits.");
      const claims = options.claims ? [...options.claims]
        : [...await (await this.view()).claims(threadId)].map(([claimed, kind]) => ({ path: claimed, kind }));
      const paths = sorted(claims.map(claim => claim.path));
      let tree = paths.length ? await repository.writeScopedWorktreeTree(paths, head) : await repository.resolveTree(head);
      const ignored = options.ignoredRoots.length ? await repository.listIgnoredWorktreePaths([...options.ignoredRoots]) : [];
      if (ignored.length) {
        // Ignored files travel byte for byte: no filter ever claimed them.
        const files = new Map<string, GitTreeFile>();
        for (const filePath of ignored) {
          const absolute = repository.resolvePath(filePath);
          const [bytes, stats] = await Promise.all([fs.readFile(absolute), fs.stat(absolute)]);
          files.set(filePath, { bytes, mode: process.platform !== "win32" && (stats.mode & 0o111) ? "100755" : "100644" });
        }
        tree = await repository.writeTreeWithFiles(tree, files);
      }
      const content = await repository.createCommitFromTree(tree, head, "workbench mirror content\n");
      const sendId = randomUUID();
      const manifest: GitMirrorManifest = GitMirrorManifestSchema.parse({
        kind: "install", version: 1, sendId,
        thread: { threadId, title: options.title.slice(0, 512) },
        source: { hostname: options.hostname, rootPath: options.rootPath },
        base: head, content, claims: claims.sort((left, right) => left.path.localeCompare(right.path)), ignored,
      });
      return { ...await this.writeSend(manifest, content), manifest };
    });
  }

  /** One commit carrying the manifest, whose parent carries the content, named by a send ref. */
  private async writeSend(manifest: GitMirrorManifest, content: string) {
    const tree = await this.repository.writeTreeWithFiles(null, new Map([[GIT_MIRROR_MANIFEST, {
      bytes: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, "utf8"), mode: "100644",
    }]]));
    const commit = await this.repository.createCommitFromTree(tree, content, `workbench mirror send ${manifest.sendId}\n`);
    const sendRef = GitArcMirror.sendRef(manifest.sendId);
    await this.repository.updateRef(sendRef, commit, null);
    return { sendId: manifest.sendId, sendRef, commit };
  }

  /** The manifest a received send commit carries, checked against the content it names. */
  async readSend(commit: string): Promise<GitMirrorManifest> {
    const file = (await this.repository.readTreeFiles(commit, [GIT_MIRROR_MANIFEST])).get(GIT_MIRROR_MANIFEST);
    if (!file) throw new Error("The mirror send has no manifest.");
    const manifest = GitMirrorManifestSchema.parse(JSON.parse(file.bytes.toString("utf8")));
    if (!(await this.repository.readCommit(commit)).parents.includes(manifest.content)) {
      throw new Error("The mirror send does not carry the content its manifest names.");
    }
    return manifest;
  }

  /**
   * Installs a source thread's send as its replica here: its claims become a live entry every local thread collides
   * with, its content and ignored files land in the worktree, and paths that left the replica return to HEAD. Denies,
   * changing nothing, when another thread holds a path, a newly mirrored path has other uncommitted changes here, or a
   * path differs only in case from one here on a case-folding filesystem. Runs under the worktree's write lease.
   */
  async receiveInstall(source: { daemonId: string; projectId: string }, manifest: Extract<GitMirrorManifest, { kind: "install" }>,
    staged: { ref: string; commit: string }, peer: GitMirrorPeerFacts): Promise<GitMirrorReceiveResult> {
    return await GitObjectReadSession.run(async () => {
      const repository = this.repository;
      const { threadId } = manifest.thread;
      const head = await repository.headOrNull();
      if (!head) return { kind: "denied", reason: "This folder has no commits yet.", paths: [] };
      const previous = await GitArcMirror.node(await this.view(), threadId);
      if (previous && (previous.value.role !== "replica" || previous.value.source.daemonId !== source.daemonId
        || previous.value.source.projectId !== source.projectId)) {
        return { kind: "denied", reason: "This thread already mirrors from another folder or works here itself.", paths: [] };
      }
      const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
      const before = previous?.value.role === "replica" ? previous.value : null;
      const paths = sorted(manifest.claims.map(claim => claim.path));
      const previousPaths = sorted(before?.claims.map(claim => claim.path) ?? []);
      const kept = new GitArcPathSet(paths);
      const added = paths.filter(claimed => !previousPaths.includes(claimed));
      const removed = previousPaths.filter(claimed => !kept.covers(claimed));

      const collisions = await registry.collisions({ threadId }, paths);
      if (collisions.length) {
        return {
          kind: "denied",
          reason: `Other threads here hold mirrored paths: ${collisions.map(({ entry, overlaps }) =>
            `${entry.threadId} (${overlaps.map(({ claimedPath }) => claimedPath).join(", ")})`).join("; ")}`.slice(0, 2048),
          paths: sorted(collisions.flatMap(({ overlaps }) => overlaps.map(({ requestedPath }) => requestedPath))).slice(0, 200),
        };
      }
      const clashes = await this.caseClashes([...added, ...manifest.ignored]);
      const clashedClaims = clashes.filter(clash => kept.covers(clash));
      if (clashedClaims.length) {
        return { kind: "denied", reason: "Paths differ only in case from paths here, which this filesystem cannot hold side by side.", paths: clashedClaims.slice(0, 200) };
      }
      if (added.length) {
        const worktree = await repository.writeScopedWorktreeTree(added, head);
        const dirty = await repository.listChangedPaths(head, worktree, added);
        // Content already matching the source loses nothing, as when a pulled-back change is claimed at the source.
        const conflicting = dirty.length ? await repository.listChangedPaths(manifest.content, worktree, dirty) : [];
        if (conflicting.length) {
          return { kind: "denied", reason: "Newly mirrored paths have other uncommitted changes in this folder.", paths: conflicting.slice(0, 200) };
        }
      }

      const reports: Array<{ path: string; reason: string }> = [];
      const restored = removed.length ? await this.restoreLeaving(removed, before ? previous!.content : null, head, reports) : 0;
      const current = paths.length ? await repository.writeScopedWorktreeTree(paths, head) : null;
      const changed = current ? await repository.listChangedPaths(manifest.content, current, paths) : [];
      const ignoredWritten = await this.writeIgnored(manifest, before?.ignored ?? [], new Set(clashes), reports);
      for (const clash of clashes) if (!kept.covers(clash)) reports.push({ path: clash, reason: "differs only in case from a file here" });

      const updates: GitRefUpdate[] = [];
      const transaction = await GitArcStateTransaction.forOperation(repository);
      const node: GitArcMirrorNode = {
        version: 1, role: "replica",
        source: {
          daemonId: DaemonIdSchema.parse(source.daemonId), projectId: ProjectIdSchema.parse(source.projectId),
          hostname: manifest.source.hostname, rootPath: manifest.source.rootPath, title: manifest.thread.title,
        },
        claims: manifest.claims, ignored: manifest.ignored.filter(filePath => !clashes.includes(filePath)),
      };
      // The node first, so this thread resolves as a replica owner when the registry stages its row.
      await transaction.setThreadNode(threadId, "mirror", { data: nodeData(node), links: { content: manifest.content } });
      const entry = await registry.find({ threadId });
      if (paths.length) {
        const intentName = `mirror of "${manifest.thread.title}" on ${manifest.source.hostname}`.slice(0, 512);
        const intentDescription = `Held for thread ${threadId} mirroring from ${manifest.source.hostname}:${manifest.source.rootPath}.`;
        const checkpoint = await new GitCheckpointStore(repository).prepareCheckpoint(threadId, await repository.resolveTree(head), head, {
          amendedFrom: null, intentName, intentDescription, kind: "arc", registryLifecycle: true, scopePaths: paths, version: 3,
        });
        updates.push(checkpoint.update);
        const row: Omit<GitArcRegistryEntry, "updatedAt"> = {
          threadId, checkpointCommit: checkpoint.checkpointCommit, claimedPaths: paths, activeClaimedPaths: paths,
          intentName, intentDescription, phase: "active", proposalIds: [], proposalId: null, stackTip: null,
          retainedArc: null, savedStash: null,
        };
        const mutation = entry ? await registry.prepareSet(row, entry.checkpointCommit) : await registry.prepareClaim(row);
        updates.push(...mutation.updates);
      } else if (entry) {
        const mutation = await registry.prepareRelease({ threadId });
        if (mutation) updates.push(...mutation.updates);
      }
      await repository.replaceWorktreePaths(manifest.content, changed);
      try {
        await repository.updateRefs(updates, [{ oldValue: staged.commit, ref: staged.ref }]);
      } catch (error) {
        await repository.replaceWorktreePaths(before ? previous!.content : head, changed);
        throw error;
      }
      return {
        kind: "installed", written: changed.length + ignoredWritten, restored,
        kept: reports.slice(0, MAX_KEPT_REPORTS), peer,
      };
    });
  }

  /**
   * Returns paths leaving a replica to HEAD, deleting those HEAD lacks, except where the bytes changed since the mirror
   * wrote them (`written`), which stay and are reported. Returns how many it restored.
   */
  private async restoreLeaving(paths: string[], written: string | null, head: string, reports: Array<{ path: string; reason: string }>) {
    const repository = this.repository;
    const base = written ?? head;
    const current = await repository.writeScopedWorktreeTree(paths, base);
    const changed = new GitArcPathSet(await repository.listChangedPaths(base, current, paths));
    const restorable = paths.filter(claimed => !changed.covers(claimed) && !changed.overlapping(claimed).length);
    for (const claimed of paths) if (!restorable.includes(claimed)) reports.push({ path: claimed, reason: "changed here since the mirror wrote it" });
    await repository.replaceWorktreePaths(head, restorable);
    return restorable.length;
  }

  /** Writes the send's ignored files whose bytes differ here, and deletes ones earlier sends wrote that this one lacks. */
  private async writeIgnored(manifest: Extract<GitMirrorManifest, { kind: "install" }>, previous: readonly string[],
    skipped: ReadonlySet<string>, reports: Array<{ path: string; reason: string }>) {
    const repository = this.repository;
    const wanted = manifest.ignored.filter(filePath => !skipped.has(filePath));
    const files = wanted.length ? await repository.readTreeFiles(manifest.content, wanted) : new Map<string, GitTreeFile | null>();
    let written = 0;
    for (const [filePath, file] of files) {
      if (!file) continue;
      const absolute = repository.resolvePath(filePath);
      const existing = await fs.readFile(absolute).catch(() => null);
      if (existing?.equals(file.bytes)) continue;
      try {
        await fs.mkdir(path.dirname(absolute), { recursive: true });
        await fs.writeFile(absolute, file.bytes);
        if (process.platform !== "win32") await fs.chmod(absolute, file.mode === "100755" ? 0o755 : 0o644);
        written += 1;
      } catch (error) {
        reports.push({ path: filePath, reason: (error instanceof Error ? error.message : "could not be written").slice(0, 512) });
      }
    }
    const keep = new Set(manifest.ignored);
    for (const filePath of previous) {
      if (keep.has(filePath)) continue;
      await fs.rm(repository.resolvePath(filePath), { force: true });
      written += 1;
    }
    return written;
  }

  /** Incoming paths naming a file or folder that exists here in another case, on case-folding filesystems only. */
  private async caseClashes(paths: readonly string[]) {
    if (!CASE_FOLDING.has(process.platform) || !paths.length) return [];
    const listings = new Map<string, Promise<string[]>>();
    const names = (directory: string) => {
      let listing = listings.get(directory);
      if (!listing) {
        listing = fs.readdir(this.repository.resolvePath(directory || ".")).catch(() => []);
        listings.set(directory, listing);
      }
      return listing;
    };
    const clashes: string[] = [];
    for (const filePath of paths) {
      const parts = filePath.split("/");
      for (let depth = 0; depth < parts.length; depth += 1) {
        const name = parts[depth]!;
        const present = await names(parts.slice(0, depth).join("/"));
        if (present.some(entry => entry !== name && entry.toLowerCase() === name.toLowerCase())) {
          clashes.push(filePath);
          break;
        }
      }
    }
    return clashes;
  }

  /** Drops a replica: its paths return to HEAD as leaving paths do, its ignored files stay, and its whole node goes. */
  async removeReplica(threadId: string) {
    return await GitObjectReadSession.run(async () => {
      const repository = this.repository;
      const previous = await GitArcMirror.node(await this.view(), threadId);
      if (!previous || previous.value.role !== "replica") return { restored: 0, kept: [] };
      const head = await repository.headOrNull();
      const reports: Array<{ path: string; reason: string }> = [];
      const paths = sorted(previous.value.claims.map(claim => claim.path));
      const restored = head && paths.length ? await this.restoreLeaving(paths, previous.content, head, reports) : 0;
      const transaction = await GitArcStateTransaction.forOperation(repository);
      await transaction.deleteThread(threadId);
      await repository.updateRefs([]);
      return { restored, kept: reports.slice(0, MAX_KEPT_REPORTS) };
    });
  }

  /**
   * Packs what one command changed in this replica folder between two worktree snapshots, except paths other threads
   * here hold, as a send over the replica's last applied content. Null when nothing it may bring back changed.
   */
  async exportPullBack(threadId: string, before: string, after: string) {
    return await GitObjectReadSession.run(async () => {
      const repository = this.repository;
      const replica = await GitArcMirror.node(await this.view(), threadId);
      if (!replica || replica.value.role !== "replica" || !replica.content) return null;
      const changed = await repository.listAllChangedPaths(before, after);
      if (!changed.length) return null;
      const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
      const held = new GitArcPathSet((await registry.collisions({ threadId }, changed))
        .flatMap(({ overlaps }) => overlaps.map(({ requestedPath }) => requestedPath)));
      const paths = changed.filter(changedPath => !held.covers(changedPath));
      if (!paths.length) return null;
      const tree = await repository.writeTreeWithPathsFromSource(replica.content, after, paths);
      const content = await repository.createCommitFromTree(tree, replica.content, "workbench mirror pull-back\n");
      const manifest: GitMirrorManifest = GitMirrorManifestSchema.parse({
        kind: "pullBack", version: 1, sendId: randomUUID(), threadId, base: replica.content, content, paths,
      });
      return { ...await this.writeSend(manifest, content), paths: paths.length };
    });
  }

  /**
   * Writes a pulled-back command's changes into this source folder: only paths unchanged here since the push it
   * measured from, and not held by other threads here; the rest stay and are reported. Drops the staged send.
   */
  async applyPullBack(threadId: string, manifest: Extract<GitMirrorManifest, { kind: "pullBack" }>, staged: { ref: string; commit: string }) {
    return await GitObjectReadSession.run(async () => {
      const repository = this.repository;
      const reports: Array<{ path: string; reason: string }> = [];
      const local = await repository.writeScopedWorktreeTree(manifest.paths, manifest.base);
      const changedHere = new GitArcPathSet(await repository.listChangedPaths(manifest.base, local, manifest.paths));
      const registry = new GitArcRegistry(repository, this.resolveThreadIdentity);
      const held = new Map((await registry.collisions({ threadId }, manifest.paths)).flatMap(({ entry, overlaps }) =>
        overlaps.map(({ requestedPath }) => [requestedPath, entry.threadId] as const)));
      const writable: string[] = [];
      for (const changedPath of manifest.paths) {
        if (changedHere.covers(changedPath)) reports.push({ path: changedPath, reason: "changed here while the command ran" });
        else if (held.has(changedPath)) reports.push({ path: changedPath, reason: `held here by thread ${held.get(changedPath)}` });
        else writable.push(changedPath);
      }
      await repository.replaceWorktreePaths(manifest.content, writable);
      await repository.deleteRef(staged.ref, staged.commit);
      return { written: writable.length, kept: reports.slice(0, MAX_KEPT_REPORTS) };
    });
  }
}
