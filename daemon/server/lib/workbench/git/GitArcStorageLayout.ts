/*
 * Exports:
 * - GitArcLegacyOwnerResolver: map one provider-keyed arc owner, as its refs named it, to its canonical thread at a repository.
 * - GitArcStorageConversion: what one repository's conversion moved, kept and pruned.
 * - default GitArcStorageLayout: convert each repository's provider-keyed arc refs and registry to thread-keyed storage once,
 *   atomically, before its first gated Git transition in this process (across reloads), deleting what no admitted thread owns;
 *   once the state tree is enabled, then cut it over to the state tree (GitArcStateConversion) in the same lease.
 */
import { logProcess } from "workbench-shared/process/process-log";
import {
  GIT_ARC_THREAD_REFS,
  LEGACY_GIT_ARC_AGENT_REFS,
  normalizeThreadId,
} from "workbench-shared/workbench/git/git-arc-storage";
import { normalizePathKey } from "../../comparable-path";
import { GIT_ARC_REGISTRY_VERSION, REGISTRY_REF } from "./GitArcRegistry";
import GitObjectReadSession from "./GitObjectReadSession";
import GitArcStateConversion from "./arc-state/GitArcStateConversion";
import { GIT_ARC_STATE_LAYOUT_VERSION, GIT_ARC_STATE_REF } from "./arc-state/git-arc-state-paths";
import { gitArcStateEnabled, withLegacyGitArcStorage } from "./arc-state/git-arc-state-switch";
import WorkbenchGitRepository, { type GitRefUpdate } from "./WorkbenchGitRepository";
import { readGitRepositoryProcessState } from "./git-repository-process-state";

/** `harness` is null for the oldest refs, which named only a native provider thread id. */
export type GitArcLegacyOwnerResolver = (input: {
  harness: string | null;
  repositoryRoot: string;
  threadId: string;
}) => Promise<string | null>;

export interface GitArcStorageConversion {
  converted: boolean;
  movedRefs: number;
  /** Provider-keyed refs left in place: only sources another source shadowed with different contents. */
  keptRefs: number;
  /** Provider-keyed refs no admitted thread owns, or naming objects Git no longer has. */
  prunedRefs: number;
  /** Registry rows no admitted thread owns, and later duplicates of an owner's first row. */
  prunedRegistryEntries: number;
}

const STORAGE_KINDS = new Set(["arc-outcomes", "arc-stash", "checkpoint-proposals", "checkpoints", "claim-loss", "edit-session", "process-documents"]);

interface LegacyRef {
  harness: string | null;
  movable: boolean;
  rawId: string;
  ref: string;
  rest: string;
  value: string;
}

/** Older `agents/<nativeId>/<kind>` refs carry no provider; `agents/<harness>/<id>/<kind>` refs do. */
function parseLegacyRef(entry: { objectType: string; ref: string; value: string }): LegacyRef | null {
  const segments = entry.ref.slice(LEGACY_GIT_ARC_AGENT_REFS.length + 1).split("/");
  const movable = entry.objectType !== "missing";
  if (segments.length >= 2 && STORAGE_KINDS.has(segments[1]!)) {
    return { harness: null, movable, rawId: segments[0]!, ref: entry.ref, rest: segments.slice(1).join("/"), value: entry.value };
  }
  if (segments.length >= 3 && STORAGE_KINDS.has(segments[2]!)) {
    return { harness: segments[0]!, movable, rawId: segments[1]!, ref: entry.ref, rest: segments.slice(2).join("/"), value: entry.value };
  }
  return null;
}

/**
 * Reads before conversion preferred the provider namespace, then the provider-less one, each under the canonical id before
 * the native id; the first source keeps a contested name, so every thread reads what it read before.
 */
function sourceRank(source: LegacyRef, canonicalId: string) {
  return (normalizeThreadId(source.rawId) === normalizeThreadId(canonicalId) ? 0 : 2) + (source.harness === null ? 1 : 0);
}

function readRegistry(contents: string | null) {
  if (contents === null) return { entries: [] as unknown[], version: null as unknown };
  const parsed = JSON.parse(contents) as { entries?: unknown; version?: unknown };
  return { entries: Array.isArray(parsed.entries) ? parsed.entries : [], version: parsed.version };
}

function stringField(row: unknown, field: string) {
  const value = row && typeof row === "object" && !Array.isArray(row) ? Reflect.get(row, field) : undefined;
  return typeof value === "string" && value.trim() ? value : null;
}

export default class GitArcStorageLayout {
  /** One conversion attempt per repository and registry version in this process, shared by every layout and generation. */
  private readonly ensured = readGitRepositoryProcessState().arcStorageChecks;

  constructor(private readonly resolveOwner: GitArcLegacyOwnerResolver, private readonly platform: NodeJS.Platform = process.platform) {}

  /**
   * Converts the worktree's repository once per process, inside `exclusive`, the repository's own transition lease: the
   * provider-keyed conversion, then, when the state tree is on, its cutover. The cutover has its own once-key, so a reload
   * that turns the state tree on still cuts over repositories an earlier generation already checked; a failed cutover
   * fails the caller (and the next caller retries), since state-tree reads of an unconverted repository would see no arcs.
   */
  async ensure(worktreePath: string, exclusive: (operation: () => Promise<void>) => Promise<void>) {
    const repository = await WorkbenchGitRepository.tryOpen(worktreePath);
    if (!repository) return;
    const root = normalizePathKey(repository.root, this.platform);
    await this.#once(`${GIT_ARC_REGISTRY_VERSION}\0${root}`, exclusive, `arc storage conversion ${repository.root}`, false, async () => {
      const result = await GitArcStorageLayout.convert(repository, this.resolveOwner);
      if (!result.converted) return;
      logProcess({
        source: "GIT", subject: `arc storage conversion ${repository.root}`, status: "ok",
        detail: `moved ${result.movedRefs} refs, kept ${result.keptRefs} shadowed, pruned ${result.prunedRefs} unowned refs`
          + ` and ${result.prunedRegistryEntries} registry entries`,
      });
    });
    if (!gitArcStateEnabled()) return;
    const subject = `arc state cutover ${repository.root}`;
    await this.#once(`state-v${GIT_ARC_STATE_LAYOUT_VERSION}\0${root}`, exclusive, subject, true, async () => {
      const startedAt = performance.now();
      const cutover = await GitObjectReadSession.run(async () => await GitArcStateConversion.convert(repository));
      if (!cutover.converted) return;
      logProcess({
        source: "GIT", subject, status: "ok", elapsedMs: performance.now() - startedAt,
        detail: `${cutover.threads} threads verified, ${cutover.deletedRefs} legacy refs archived and deleted`,
      });
    });
  }

  async #once(
    key: string,
    exclusive: (operation: () => Promise<void>) => Promise<void>,
    subject: string,
    failClosed: boolean,
    operation: () => Promise<void>,
  ) {
    let pending = this.ensured.get(key);
    if (!pending) {
      const attempt: Promise<void> = exclusive(operation).catch((error: unknown) => {
        if (this.ensured.get(key) === attempt) this.ensured.delete(key);
        logProcess({ source: "GIT", subject, status: "failed", error });
        if (failClosed) throw error;
      });
      pending = attempt;
      this.ensured.set(key, pending);
    }
    await pending;
  }

  /**
   * Moves every owned provider-keyed ref and registry row to thread-keyed storage and deletes what no admitted thread owns,
   * all in one ref transaction.
   */
  static async convert(repository: WorkbenchGitRepository, resolveOwner: GitArcLegacyOwnerResolver): Promise<GitArcStorageConversion> {
    return await withLegacyGitArcStorage(async () => await this.#convert(repository, resolveOwner));
  }

  static async #convert(repository: WorkbenchGitRepository, resolveOwner: GitArcLegacyOwnerResolver): Promise<GitArcStorageConversion> {
    const unchanged = { converted: false, keptRefs: 0, movedRefs: 0, prunedRefs: 0, prunedRegistryEntries: 0 };
    // A cut-over repository's registry is a tombstone that only looks provider-keyed, to stop legacy readers.
    if (await repository.readRef(GIT_ARC_STATE_REF)) return unchanged;
    const stored = await repository.readBlobAtRef(REGISTRY_REF);
    const registry = readRegistry(stored?.contents ?? null);
    if (registry.version === GIT_ARC_REGISTRY_VERSION) return unchanged;
    const legacy = (await repository.listRefsWithValues(LEGACY_GIT_ARC_AGENT_REFS)).flatMap(entry => parseLegacyRef(entry) ?? []);
    if (!stored && !legacy.length) return unchanged;

    const owners = new Map<string, Promise<string | null>>();
    const resolve = (harness: string | null, rawId: string) => {
      const key = `${harness ?? ""}\0${rawId}`;
      let owner = owners.get(key);
      if (!owner) {
        owner = resolveOwner({ harness, repositoryRoot: repository.root, threadId: rawId });
        owners.set(key, owner);
      }
      return owner;
    };

    const targets = new Map<string, Array<{ canonicalId: string; source: LegacyRef }>>();
    const deletes: Array<{ oldValue: string; ref: string }> = [];
    let keptRefs = 0;
    let movedRefs = 0;
    let prunedRefs = 0;
    for (const source of legacy) {
      const canonicalId = source.movable ? await resolve(source.harness, source.rawId) : null;
      // Nothing could read a ref no thread owns or whose object is gone; conversion is its last chance to be collected.
      if (!canonicalId) {
        deletes.push({ oldValue: source.value, ref: source.ref });
        prunedRefs += 1;
        continue;
      }
      const target = `${GIT_ARC_THREAD_REFS}/${normalizeThreadId(canonicalId)}/${source.rest}`;
      targets.set(target, [...targets.get(target) ?? [], { canonicalId, source }]);
    }
    const existing = new Map((await repository.listRefsWithValues(GIT_ARC_THREAD_REFS)).map(({ ref, value }) => [ref, value]));
    const updates: GitRefUpdate[] = [];
    for (const [target, candidates] of targets) {
      const [winner, ...shadowed] = [...candidates].sort((left, right) => (
        sourceRank(left.source, left.canonicalId) - sourceRank(right.source, right.canonicalId)
        || (left.source.harness ?? "").localeCompare(right.source.harness ?? "")
      ));
      const current = existing.get(target);
      if (current !== undefined && current !== winner!.source.value) {
        keptRefs += candidates.length;
        continue;
      }
      if (current === undefined) updates.push({ newValue: winner!.source.value, oldValue: null, ref: target });
      deletes.push({ oldValue: winner!.source.value, ref: winner!.source.ref });
      movedRefs += 1;
      for (const { source } of shadowed) {
        if (source.value !== winner!.source.value) {
          keptRefs += 1;
          continue;
        }
        deletes.push({ oldValue: source.value, ref: source.ref });
        movedRefs += 1;
      }
    }

    const entries: unknown[] = [];
    const owned = new Set<string>();
    for (const row of registry.entries) {
      const rawId = stringField(row, "threadId");
      const canonicalId = rawId ? await resolve(stringField(row, "harness"), rawId) : null;
      // Reads before conversion answered each owner with its first stored row; later duplicates were never visible.
      if (!canonicalId || owned.has(normalizeThreadId(canonicalId))) continue;
      owned.add(normalizeThreadId(canonicalId));
      const { harness: _harness, ...rest } = row as Record<string, unknown>;
      entries.push({ ...rest, threadId: canonicalId });
    }
    const blob = await repository.writeBlob(`${JSON.stringify({ entries, version: GIT_ARC_REGISTRY_VERSION })}\n`);
    await repository.updateRefs([...updates, { newValue: blob, oldValue: stored?.blob ?? null, ref: REGISTRY_REF }], deletes);
    return {
      converted: true, keptRefs, movedRefs, prunedRefs, prunedRegistryEntries: registry.entries.length - entries.length,
    };
  }
}
