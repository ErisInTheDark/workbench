/*
 * Exports:
 * - default GitArcRegistry: preserve raw rows while owning canonical live claims and final-loss snapshot publication.
 * - REGISTRY_REF/GIT_ARC_REGISTRY_VERSION: worktree-owned registry address and its thread-keyed stored version.
 * - GitArcStorageUnconvertedError: a provider-keyed registry reached before its storage conversion.
 * - GitArcIdentity: registry owner identity, the canonical thread id.
 * - GitArcAcceptedVisibility: accepted proposal ids status showed its owner or hid after a claim-free acceptance.
 * - GitArcRegistryEntry: stored arc lifecycle and claims.
 * - GitArcRegistryMutation: prepared canonical state and ref updates.
 * - GitArcRegistryReplaceOptions: replacement guards, remaps, claim-loss snapshot and detached stack tips.
 * - GitArcOwnerReplacement: guarded ownership row replacement within one ref transaction.
 * - GitArcPreparedOperation: one prepared transition with explicit member compensation.
 * - GitArcCollision: overlapping sibling claims.
 * - GitArcCollisionError: conflicting ownership rejection.
 * - findGitArcCollisions: detect overlapping live sibling claims.
 * - getGitArcLiveClaimPaths: derive live claims from arc lifecycle.
 * - listGitArcUnclaimedPaths: changed paths no live claim covers; none on machine repositories.
 */
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { logProcess } from "workbench-shared/process/process-log";
import { GitArcSavedStashSchema, type GitArcSavedStash } from "workbench-shared/workbench/git/git-arc-storage";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type { DaemonReloadScope } from "workbench-shared/types";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { z } from "zod";
import WorkbenchGitRepository, { type GitRefUpdate, type GitWorktreeSnapshot } from "./WorkbenchGitRepository";
import GitArcClaimLossStore from "./GitArcClaimLossStore";
import {
  passthroughGitArcThreadIdentityResolver,
  type GitArcThreadIdentityResolver,
} from "./git-arc-thread-identity";

export const REGISTRY_REF = "refs/worktree/workbench/active-arcs";
export const GIT_ARC_REGISTRY_VERSION = 2;

export interface GitArcIdentity {
  threadId: string;
}

/** Accepted proposal ids status has shown its owner, and ids a later claim-free acceptance hid. */
export interface GitArcAcceptedVisibility {
  dismissed: string[];
  viewed: string[];
}

export interface GitArcRegistryEntry extends GitArcIdentity {
  acceptedVisibility?: GitArcAcceptedVisibility | null;
  /** Current editable ownership. Absent rows use legacy projection from guards and pending stack metadata. */
  activeClaimedPaths?: string[];
  checkpointCommit: string;
  /** Collision guards: active ownership plus paths represented by pending sealed proposals. */
  claimedPaths: string[];
  intentDescription: string;
  intentName: string;
  phase?: "active" | "plan" | "stashed" | "resolved";
  proposalId?: string | null;
  proposalIds?: string[];
  reloadScopes?: DaemonReloadScope[];
  retainedArc?: {
    activeClaimedPaths?: string[];
    checkpointCommit: string;
    claimedPaths: string[];
    intentDescription: string;
    intentName: string;
    phase: "active" | "resolved";
    proposalIds: string[];
    reloadScopes?: DaemonReloadScope[];
  } | null;
  savedStash?: GitArcSavedStash | null;
  /** Top stack tip this thread's work builds on; tip metadata owns layer facts. */
  stackTip?: string | null;
  updatedAt: string;
}

export function getGitArcLiveClaimPaths(entry: Pick<GitArcRegistryEntry, "claimedPaths" | "phase" | "retainedArc">) {
  if (entry.phase === "resolved" || entry.phase === "stashed") return [];
  if (entry.phase === "plan") return entry.retainedArc?.claimedPaths ?? entry.claimedPaths;
  return entry.claimedPaths;
}

/** Unclaimed machine changes are the machine itself, never someone's work, so machine repositories have none. */
export function listGitArcUnclaimedPaths(
  repository: Pick<WorkbenchGitRepository, "machine">,
  changedPaths: readonly string[],
  entries: readonly GitArcRegistryEntry[],
  excludedPaths: readonly string[] = [],
) {
  if (repository.machine) return [];
  const excluded = new GitArcPathSet([...excludedPaths, ...entries.flatMap(getGitArcLiveClaimPaths)]);
  return changedPaths.filter(candidate => !excluded.overlaps(candidate));
}

export interface GitArcCollision {
  entry: GitArcRegistryEntry;
  overlaps: Array<{ claimedPath: string; requestedPath: string }>;
}

export class GitArcCollisionError extends Error {
  constructor(readonly collisions: GitArcCollision[]) {
    const details = collisions.map(({ entry, overlaps }) => (
      `${entry.threadId} (${entry.intentName}): ${overlaps.map(({ claimedPath, requestedPath }) => `${claimedPath} <> ${requestedPath}`).join(", ")}`
    ));
    super(`Arc claims overlap active sibling work: ${details.join("; ")}`);
    this.name = "GitArcCollisionError";
  }
}

interface GitArcRegistryState {
  entries: GitArcRegistryEntry[];
  version: typeof GIT_ARC_REGISTRY_VERSION;
}

export class GitArcStorageUnconvertedError extends Error {
  constructor() {
    super("This repository's Git arc storage has not been converted to thread-keyed storage yet.");
    this.name = "GitArcStorageUnconvertedError";
  }
}

const pathsSchema = z.array(z.string().min(1));
const acceptedVisibilitySchema = z.object({
  dismissed: pathsSchema.default([]),
  viewed: pathsSchema.default([]),
}).passthrough();
const retainedArcSchema = z.object({
  activeClaimedPaths: pathsSchema.optional(),
  checkpointCommit: z.string().min(1),
  claimedPaths: pathsSchema.default([]),
  intentDescription: z.string().default(""),
  intentName: z.string().default(""),
  phase: z.enum(["active", "resolved"]).default("active"),
  proposalIds: pathsSchema.default([]),
  reloadScopes: pathsSchema.optional(),
}).passthrough();
const registryEntrySchema = z.object({
  acceptedVisibility: acceptedVisibilitySchema.nullable().optional(),
  activeClaimedPaths: pathsSchema.optional(),
  checkpointCommit: z.string().min(1),
  claimedPaths: pathsSchema.default([]),
  intentDescription: z.string().default(""),
  intentName: z.string().default(""),
  phase: z.enum(["active", "plan", "stashed", "resolved"]).optional(),
  proposalId: z.string().min(1).nullable().optional(),
  proposalIds: pathsSchema.optional(),
  reloadScopes: pathsSchema.optional(),
  retainedArc: retainedArcSchema.nullable().optional(),
  savedStash: GitArcSavedStashSchema.nullable().optional(),
  stackTip: z.string().min(1).nullable().optional(),
  threadId: z.string().min(1),
  updatedAt: z.string().default(""),
}).passthrough();
const registryStateSchema = z.object({
  entries: z.array(z.unknown()).default([]),
  version: z.literal(GIT_ARC_REGISTRY_VERSION),
}).passthrough();
const INVALID_ENTRY_DEFAULTS: z.input<typeof registryEntrySchema> = {
  checkpointCommit: "__invalid__",
  claimedPaths: [],
  intentDescription: "",
  intentName: "",
  threadId: "__invalid__",
  updatedAt: "",
};

export interface GitArcRegistryMutation {
  nextState: GitArcRegistryState;
  updates: GitRefUpdate[];
}

export interface GitArcRegistryReplaceOptions {
  commitRemaps?: ReadonlyMap<string, string>;
  expectedCheckpointCommit?: string;
  claimLossSnapshot?: GitWorktreeSnapshot;
  /** Other threads whose stack tips clear in the same write. */
  detachStackTips?: readonly GitArcIdentity[];
  /** Other threads whose stack tips move to `tip` in the same write. */
  followStackTip?: { identities: readonly GitArcIdentity[]; tip: string };
}

export interface GitArcPreparedOperation<Result> {
  result: Result;
  apply(): Promise<Result>;
  rollback(): Promise<void>;
}

export interface GitArcOwnerReplacement {
  identity: GitArcIdentity;
  expectedCheckpointCommit: string | null;
  next: Omit<GitArcRegistryEntry, "updatedAt"> | null;
}

function normalizeIdentityPart(value: string, label: string) {
  const normalized = String(value ?? "").trim().toLowerCase();
  if (!normalized) throw new Error(`An arc ${label} is required.`);
  return normalized;
}

function identityKey(identity: GitArcIdentity) {
  return normalizeIdentityPart(identity.threadId, "thread id");
}

/** Provider-keyed (version 1) registries convert before any gated Git transition, so reaching one here fails closed. */
function storedVersion(candidate: unknown) {
  return candidate && typeof candidate === "object" && !Array.isArray(candidate) ? Reflect.get(candidate, "version") : undefined;
}

export function findGitArcCollisions(
  entries: readonly GitArcRegistryEntry[],
  identity: GitArcIdentity,
  requestedPaths: readonly string[],
) {
  const key = identityKey(identity);
  const requested = new GitArcPathSet(requestedPaths);
  return entries
    .filter((candidate) => identityKey(candidate) !== key)
    .filter((candidate) => getGitArcLiveClaimPaths(candidate).length > 0)
    .map((candidate): GitArcCollision => ({
      entry: candidate,
      overlaps: getGitArcLiveClaimPaths(candidate).flatMap((claimedPath) => requested.overlapping(claimedPath)
        .map((requestedPath) => ({ claimedPath, requestedPath }))),
    }))
    .filter((collision) => collision.overlaps.length > 0);
}

/** Rebuilt entries that omit visibility keep the stored value, so old accepted rows never resurface. */
function keptAcceptedVisibility(
  entry: Pick<GitArcRegistryEntry, "acceptedVisibility">,
  current: Pick<GitArcRegistryEntry, "acceptedVisibility"> | null,
) {
  const visibility = entry.acceptedVisibility === undefined ? current?.acceptedVisibility : entry.acceptedVisibility;
  return visibility ? { acceptedVisibility: visibility } : {};
}

function proposalIdList(value: unknown) {
  return Array.isArray(value) ? value.filter((proposalId): proposalId is string => typeof proposalId === "string" && Boolean(proposalId.trim())) : [];
}

function parseState(contents: string): GitArcRegistryState {
  let candidate: unknown = null;
  try {
    candidate = JSON.parse(contents);
  } catch {
    // Conformance below reports and repairs an unreadable registry to its empty safe state.
  }
  if (storedVersion(candidate) === 1) throw new GitArcStorageUnconvertedError();
  const root = conformToZodSchema(registryStateSchema, candidate, { entries: [], version: GIT_ARC_REGISTRY_VERSION });
  const repaired: string[] = root.repairedPaths.map(path => path.join(".") || "(root)");
  const parsedEntries = root.data.entries.flatMap((raw, index) => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      repaired.push(`entries.${index}`);
      return [];
    }
    const conformed = conformToZodSchema(registryEntrySchema, raw, INVALID_ENTRY_DEFAULTS);
    repaired.push(...conformed.repairedPaths.map(path => `entries.${index}${path.length ? `.${path.join(".")}` : ""}`));
    return conformed.data.threadId === "__invalid__"
      || conformed.data.checkpointCommit === "__invalid__"
      ? []
      : [conformed.data];
  });
  if (repaired.length) {
    logProcess({ source: "GIT", subject: "arc registry", status: "recovered", detail: `repaired stored fields: ${repaired.slice(0, 10).join(", ")}` });
  }
  return {
    entries: parsedEntries.map((entry) => {
      const proposalIds = Array.isArray(entry.proposalIds)
        ? proposalIdList(entry.proposalIds)
        : entry.proposalId ? [entry.proposalId] : [];
      const phase = entry.phase ?? "active";
      const { reloadScopes: _storedReloadScopes, ...storedEntry } = entry;
      const retainedArc = entry.retainedArc;
      const storedRetainedArc = retainedArc ? (() => {
        const { reloadScopes: _storedRetainedReloadScopes, ...value } = retainedArc;
        return value;
      })() : null;
      return {
        ...storedEntry,
        ...(entry.acceptedVisibility ? { acceptedVisibility: {
          dismissed: proposalIdList(entry.acceptedVisibility.dismissed),
          viewed: proposalIdList(entry.acceptedVisibility.viewed),
        } } : {}),
        ...(entry.savedStash !== undefined ? {
          savedStash: entry.savedStash === null ? null : GitArcSavedStashSchema.parse(entry.savedStash),
        } : {}),
        claimedPaths: phase === "resolved" ? [] : entry.claimedPaths,
        phase,
        proposalId: proposalIds.at(-1) ?? null,
        proposalIds,
        retainedArc: storedRetainedArc ? {
          ...storedRetainedArc,
          intentDescription: storedRetainedArc.intentDescription ?? entry.intentDescription,
          intentName: storedRetainedArc.intentName ?? entry.intentName,
          phase: storedRetainedArc.phase ?? "active",
          proposalIds: storedRetainedArc.proposalIds ?? [],
        } : null,
      };
    }),
    version: GIT_ARC_REGISTRY_VERSION,
  };
}

function serializeState(state: GitArcRegistryState) {
  return `${JSON.stringify({ entries: state.entries, version: GIT_ARC_REGISTRY_VERSION } satisfies GitArcRegistryState)}\n`;
}

function remapState(state: GitArcRegistryState, commits?: ReadonlyMap<string, string>): GitArcRegistryState {
  if (!commits?.size) return state;
  return {
    entries: state.entries.map((entry) => ({
      ...entry,
      checkpointCommit: commits.get(entry.checkpointCommit) ?? entry.checkpointCommit,
      ...(entry.stackTip ? { stackTip: commits.get(entry.stackTip) ?? entry.stackTip } : {}),
      ...(entry.retainedArc ? {
        retainedArc: {
          ...entry.retainedArc,
          checkpointCommit: commits.get(entry.retainedArc.checkpointCommit) ?? entry.retainedArc.checkpointCommit,
        },
      } : {}),
      ...(entry.savedStash ? {
        savedStash: {
          ...entry.savedStash,
          checkpointCommit: commits.get(entry.savedStash.checkpointCommit) ?? entry.savedStash.checkpointCommit,
        },
      } : {}),
    })),
    version: GIT_ARC_REGISTRY_VERSION,
  };
}

export default class GitArcRegistry {
  static async rollbackRefs(
    repository: WorkbenchGitRepository,
    updates: readonly GitRefUpdate[],
    deletes: readonly { oldValue?: string; ref: string }[] = [],
  ) {
    const restored: GitRefUpdate[] = [];
    const removed: Array<{ oldValue: string; ref: string }> = [];
    for (const update of updates) {
      if (update.oldValue === undefined) throw new Error("Cannot compensate an unguarded Git ref update.");
      if (update.oldValue === null) removed.push({ ref: update.ref, oldValue: update.newValue });
      else restored.push({ ref: update.ref, newValue: update.oldValue, oldValue: update.newValue });
    }
    for (const deletion of deletes) {
      if (!deletion.oldValue) throw new Error("Cannot compensate an unguarded Git ref deletion.");
      restored.push({ ref: deletion.ref, newValue: deletion.oldValue, oldValue: null });
    }
    await repository.updateRefs(restored, removed);
  }

  constructor(
    private readonly repository: WorkbenchGitRepository,
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {}

  private async readStored() {
    const resolved = await this.repository.readBlobAtRef(REGISTRY_REF);
    if (!resolved) return { blob: null, state: { entries: [], version: GIT_ARC_REGISTRY_VERSION } satisfies GitArcRegistryState };
    return { blob: resolved.blob, state: parseState(resolved.contents) };
  }

  private async resolveIdentity(identity: GitArcIdentity) {
    return await this.resolveThreadIdentity({ repositoryRoot: this.repository.root, threadId: identity.threadId });
  }

  private async resolveEntries(entries: readonly GitArcRegistryEntry[]) {
    const candidates = await Promise.all(entries.map(async raw => {
      const identity = await this.resolveIdentity(raw);
      return identity ? { raw, resolved: { ...raw, threadId: identity.threadId } } : null;
    }));
    return candidates.filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null);
  }

  private async withStackTips(state: GitArcRegistryState, identities: readonly GitArcIdentity[], stackTip: string | null) {
    if (!identities.length) return state;
    const keys = new Set(identities.map(identityKey));
    const rows = new Map((await this.resolveEntries(state.entries)).map(({ raw, resolved }) => [raw, resolved]));
    const entries = state.entries.map((entry) => {
      const resolved = rows.get(entry);
      return resolved && keys.has(identityKey(resolved)) ? { ...entry, stackTip } : entry;
    });
    return { ...state, entries } satisfies GitArcRegistryState;
  }

  private async prepareMutation(
    nextState: GitArcRegistryState,
    update: GitRefUpdate | null,
    current: GitArcRegistryEntry | null,
    next: GitArcRegistryEntry | null,
    snapshot?: GitWorktreeSnapshot,
  ): Promise<GitArcRegistryMutation> {
    const updates = update ? [update] : [];
    const previousClaims = current ? getGitArcLiveClaimPaths(current) : [];
    if (update && current && previousClaims.length && (!next || !getGitArcLiveClaimPaths(next).length)) {
      updates.push(await new GitArcClaimLossStore(this.repository)
        .prepare(next ?? current, previousClaims, snapshot, { frozen: next?.phase === "stashed" }));
    }
    return { nextState, updates };
  }

  async read() {
    const stored = await this.readStored();
    const entries = (await this.resolveEntries(stored.state.entries)).map(candidate => candidate.resolved);
    return { blob: stored.blob, state: { entries, version: GIT_ARC_REGISTRY_VERSION } satisfies GitArcRegistryState };
  }

  async find(identity: GitArcIdentity) {
    const resolved = await this.resolveIdentity(identity);
    if (!resolved) return null;
    const { state } = await this.read();
    const key = identityKey({ ...identity, threadId: resolved.threadId });
    return state.entries.find((entry) => identityKey(entry) === key) ?? null;
  }

  async list() {
    return (await this.read()).state.entries;
  }

  async prepareCommitRemap(commits: ReadonlyMap<string, string>) {
    const { blob, state } = await this.readStored();
    if (!blob) return null;
    const remapped = remapState(state, commits);
    if (areDeeplyEqual(remapped, state)) return null;
    const nextBlob = await this.repository.writeBlob(serializeState(remapped));
    return { newValue: nextBlob, oldValue: blob, ref: REGISTRY_REF };
  }

  async prepareOwners(replacements: readonly GitArcOwnerReplacement[]): Promise<GitArcRegistryMutation> {
    const { blob, state } = await this.readStored();
    const resolved = await this.resolveEntries(state.entries);
    const changes = await Promise.all(replacements.map(async replacement => {
      const identity = await this.resolveIdentity(replacement.identity);
      if (!identity) throw new Error("The Git arc owner identity is unavailable.");
      const key = identityKey({ ...replacement.identity, threadId: identity.threadId });
      const owned = resolved.filter(row => identityKey(row.resolved) === key);
      const current = owned[0]?.resolved ?? null;
      if ((current?.checkpointCommit ?? null) !== replacement.expectedCheckpointCommit) {
        throw new Error("Git arc ownership changed before its transfer completed.");
      }
      const next = replacement.next ? {
        ...replacement.next, threadId: identity.threadId,
        ...keptAcceptedVisibility(replacement.next, current),
        savedStash: replacement.next.savedStash === undefined ? current?.savedStash ?? null : replacement.next.savedStash,
        stackTip: replacement.next.stackTip === undefined ? current?.stackTip ?? null : replacement.next.stackTip,
        updatedAt: new Date().toISOString(),
      } satisfies GitArcRegistryEntry : null;
      return { key, owned, current, next };
    }));
    if (new Set(changes.map(change => change.key)).size !== changes.length) {
      throw new Error("Git arc ownership replacements must identify distinct threads.");
    }
    const replaced = new Set(changes.flatMap(change => change.owned.map(row => row.raw)));
    const entries = [...state.entries.filter(row => !replaced.has(row)), ...changes.flatMap(change => change.next ?? [])]
      .sort((left, right) => identityKey(left).localeCompare(identityKey(right)));
    const canonical = [
      ...resolved.filter(row => !replaced.has(row.raw)).map(row => row.resolved),
      ...changes.flatMap(change => change.next ?? []),
    ];
    for (const change of changes) {
      if (!change.next) continue;
      const collisions = findGitArcCollisions(canonical, change.next, getGitArcLiveClaimPaths(change.next));
      if (collisions.length) throw new GitArcCollisionError(collisions);
    }
    const nextBlob = await this.repository.writeBlob(serializeState({ ...state, entries }));
    const updates: GitRefUpdate[] = [{ ref: REGISTRY_REF, newValue: nextBlob, oldValue: blob }];
    for (const change of changes) {
      const previous = change.current ? getGitArcLiveClaimPaths(change.current) : [];
      if (change.current && previous.length && (!change.next || !getGitArcLiveClaimPaths(change.next).length)) {
        updates.push(await new GitArcClaimLossStore(this.repository).prepare(change.current, previous));
      }
    }
    return { nextState: { entries: canonical, version: GIT_ARC_REGISTRY_VERSION }, updates };
  }

  async prepareClaim(
    entry: Omit<GitArcRegistryEntry, "updatedAt">,
    options?: GitArcRegistryReplaceOptions,
  ): Promise<GitArcRegistryMutation> {
    const { blob, state: storedState } = await this.readStored();
    const resolvedInput = await this.resolveIdentity(entry);
    if (!resolvedInput) throw new Error("The Git arc owner identity is unavailable.");
    const canonicalEntry = { ...entry, threadId: resolvedInput.threadId };
    const key = identityKey(canonicalEntry);
    const state = remapState(storedState, options?.commitRemaps);
    const resolvedEntries = await this.resolveEntries(state.entries);
    const owned = resolvedEntries.filter(candidate => identityKey(candidate.resolved) === key);
    const current = owned[0]?.resolved ?? null;
    if (options?.expectedCheckpointCommit) {
      if (!current) throw new Error("This thread no longer owns an active Git arc.");
      if (current.checkpointCommit !== options.expectedCheckpointCommit) {
        throw new Error("This thread's active Git arc changed before the registry update completed.");
      }
    } else if (current) {
      if (current.checkpointCommit === canonicalEntry.checkpointCommit) {
        return { nextState: { entries: resolvedEntries.map(candidate => candidate.resolved), version: GIT_ARC_REGISTRY_VERSION }, updates: [] };
      }
      throw new Error("This thread already owns a different active Git arc.");
    }
    const collisions = findGitArcCollisions(
      resolvedEntries.map(candidate => candidate.resolved),
      canonicalEntry,
      getGitArcLiveClaimPaths(canonicalEntry),
    );
    if (collisions.length) throw new GitArcCollisionError(collisions);
    const proposalIds = canonicalEntry.proposalIds ?? (canonicalEntry.proposalId ? [canonicalEntry.proposalId] : []);
    const { reloadScopes: _inputReloadScopes, ...storedEntry } = canonicalEntry;
    const nextEntry: GitArcRegistryEntry = {
      ...storedEntry,
      ...keptAcceptedVisibility(canonicalEntry, current),
      phase: canonicalEntry.phase ?? "active",
      proposalId: proposalIds.at(-1) ?? null,
      proposalIds,
      retainedArc: canonicalEntry.retainedArc ?? null,
      savedStash: canonicalEntry.savedStash === undefined ? current?.savedStash ?? null : canonicalEntry.savedStash,
      stackTip: canonicalEntry.stackTip === undefined ? current?.stackTip ?? null : canonicalEntry.stackTip,
      updatedAt: new Date().toISOString(),
    };
    const ownedRaw = new Set(owned.map(candidate => candidate.raw));
    const entries = [...state.entries.filter(candidate => !ownedRaw.has(candidate)), nextEntry]
      .sort((left, right) => identityKey(left).localeCompare(identityKey(right)));
    const canonicalRows = new Map(resolvedEntries.map(candidate => [candidate.raw, candidate.resolved]));
    canonicalRows.set(nextEntry, nextEntry);
    const nextState = {
      entries: entries.flatMap(raw => canonicalRows.get(raw) ?? []),
      version: GIT_ARC_REGISTRY_VERSION,
    } satisfies GitArcRegistryState;
    const nextBlob = await this.repository.writeBlob(serializeState({ ...state, entries }));
    return await this.prepareMutation(nextState,
      { newValue: nextBlob, oldValue: blob, ref: REGISTRY_REF },
      current, nextEntry, options?.claimLossSnapshot);
  }

  async prepareRelease(identity: GitArcIdentity, options?: GitArcRegistryReplaceOptions): Promise<GitArcRegistryMutation | null> {
    const { blob, state: storedState } = await this.readStored();
    const resolvedInput = await this.resolveIdentity(identity);
    if (!resolvedInput) return null;
    const key = identityKey({ ...identity, threadId: resolvedInput.threadId });
    const resolvedStoredEntries = await this.resolveEntries(storedState.entries);
    const current = resolvedStoredEntries.find(candidate => identityKey(candidate.resolved) === key)?.resolved ?? null;
    if (options?.expectedCheckpointCommit) {
      if (!current) throw new Error("This thread no longer owns an active Git arc.");
      if (current.checkpointCommit !== options.expectedCheckpointCommit) {
        throw new Error("This thread's active Git arc changed before the registry update completed.");
      }
    }
    if (!blob || !current) return null;
    if (current.savedStash) throw new Error("Git arc ownership cannot be released while adopted saved work remains.");
    const ownedRaw = new Set(
      resolvedStoredEntries.filter(candidate => identityKey(candidate.resolved) === key).map(candidate => candidate.raw),
    );
    const stored = remapState({
      ...storedState,
      entries: storedState.entries.filter(candidate => !ownedRaw.has(candidate)),
    }, options?.commitRemaps);
    const nextState = remapState({
      entries: resolvedStoredEntries.filter(candidate => !ownedRaw.has(candidate.raw)).map(candidate => candidate.resolved),
      version: GIT_ARC_REGISTRY_VERSION,
    }, options?.commitRemaps);
    const nextBlob = await this.repository.writeBlob(serializeState(stored));
    return await this.prepareMutation(nextState, { newValue: nextBlob, oldValue: blob, ref: REGISTRY_REF }, current, null);
  }

  async claim(entry: Omit<GitArcRegistryEntry, "updatedAt">) {
    const mutation = await this.prepareClaim(entry);
    if (mutation.updates.length) await this.repository.updateRefs(mutation.updates);
    const resolved = await this.resolveIdentity(entry);
    return mutation.nextState.entries.find(candidate => (
      resolved && identityKey(candidate) === identityKey({ ...entry, threadId: resolved.threadId })
    ))!;
  }

  async set(entry: Omit<GitArcRegistryEntry, "updatedAt">, expectedCheckpointCommit?: string) {
    const mutation = await this.prepareSet(entry, expectedCheckpointCommit);
    if (mutation.updates.length) await this.repository.updateRefs(mutation.updates);
    const resolved = await this.resolveIdentity(entry);
    return mutation.nextState.entries.find(candidate => (
      resolved && identityKey(candidate) === identityKey({ ...entry, threadId: resolved.threadId })
    ))!;
  }

  async prepareSet(
    entry: Omit<GitArcRegistryEntry, "updatedAt">,
    expectedCheckpointCommit?: string,
    options?: Pick<GitArcRegistryReplaceOptions, "claimLossSnapshot" | "detachStackTips" | "followStackTip">,
  ): Promise<GitArcRegistryMutation> {
    const { blob, state: storedState } = await this.readStored();
    const detached = await this.withStackTips(storedState, options?.detachStackTips ?? [], null);
    const state = await this.withStackTips(detached, options?.followStackTip?.identities ?? [], options?.followStackTip?.tip ?? null);
    const resolvedInput = await this.resolveIdentity(entry);
    if (!resolvedInput) throw new Error("The Git arc owner identity is unavailable.");
    const canonicalEntry = { ...entry, threadId: resolvedInput.threadId };
    const key = identityKey(canonicalEntry);
    const resolvedEntries = await this.resolveEntries(state.entries);
    const owned = resolvedEntries.filter(candidate => identityKey(candidate.resolved) === key);
    const current = owned[0]?.resolved ?? null;
    if (expectedCheckpointCommit && current?.checkpointCommit !== expectedCheckpointCommit) {
      throw new Error("This thread's current Git arc changed before the registry update completed.");
    }
    const proposalIds = canonicalEntry.proposalIds ?? (canonicalEntry.proposalId ? [canonicalEntry.proposalId] : []);
    const { reloadScopes: _inputReloadScopes, ...storedEntry } = canonicalEntry;
    const nextEntry: GitArcRegistryEntry = {
      ...storedEntry,
      ...keptAcceptedVisibility(canonicalEntry, current),
      claimedPaths: canonicalEntry.phase === "resolved" ? [] : canonicalEntry.claimedPaths,
      phase: canonicalEntry.phase ?? "active",
      proposalId: proposalIds.at(-1) ?? null,
      proposalIds,
      retainedArc: canonicalEntry.retainedArc ?? null,
      savedStash: canonicalEntry.savedStash === undefined ? current?.savedStash ?? null : canonicalEntry.savedStash,
      stackTip: canonicalEntry.stackTip === undefined ? current?.stackTip ?? null : canonicalEntry.stackTip,
      updatedAt: new Date().toISOString(),
    };
    const ownedRaw = new Set(owned.map(candidate => candidate.raw));
    const entries = [...state.entries.filter(candidate => !ownedRaw.has(candidate)), nextEntry]
      .sort((left, right) => identityKey(left).localeCompare(identityKey(right)));
    const nextBlob = await this.repository.writeBlob(serializeState({ ...state, entries }));
    const canonicalRows = new Map(resolvedEntries.map(candidate => [candidate.raw, candidate.resolved]));
    canonicalRows.set(nextEntry, nextEntry);
    const nextState = {
      entries: entries.flatMap(raw => canonicalRows.get(raw) ?? []),
      version: GIT_ARC_REGISTRY_VERSION,
    } satisfies GitArcRegistryState;
    return await this.prepareMutation(
      nextState,
      { newValue: nextBlob, oldValue: blob, ref: REGISTRY_REF },
      current,
      nextEntry,
      options?.claimLossSnapshot,
    );
  }

  async release(identity: GitArcIdentity) {
    const mutation = await this.prepareRelease(identity);
    if (mutation) await this.repository.updateRefs(mutation.updates);
  }
}
