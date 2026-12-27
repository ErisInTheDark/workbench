/*
 * Exports:
 * - default GitArcRegistry: preserve raw rows while owning canonical live claims and final-loss snapshot publication, and
 *   say whether any thread still holds arc work.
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
 * - getGitArcLiveClaimPaths: the live claims a row's lifecycle phase holds.
 * - getGitArcLifecycleProposalIds: the proposal ids of a row's current lifecycle.
 * - listGitArcUnclaimedPaths: changed paths no live claim covers; none on machine repositories.
 */
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import { logProcess } from "workbench-shared/process/process-log";
import {
  GitArcDirtStashSchema, GitArcSavedStashSchema, normalizeThreadId, type GitArcDirtStash, type GitArcSavedStash,
} from "workbench-shared/workbench/git/git-arc-storage";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type { DaemonReloadScope } from "workbench-shared/types";
import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { z } from "workbench-shared/schema";
import WorkbenchGitRepository, { type GitRefUpdate, type GitWorktreeSnapshot } from "./WorkbenchGitRepository";
import GitArcClaimLossStore from "./GitArcClaimLossStore";
import GitObjectReadSession from "./GitObjectReadSession";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import { GIT_ARC_STATE_REF } from "./arc-state/git-arc-state-paths";
import {
  readGitArcStateRegistryRow, readGitArcStateRegistryRows, stageGitArcStateRegistryRows,
} from "./arc-state/git-arc-state-registry-rows";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";
import {
  passthroughGitArcThreadIdentityResolver,
  type GitArcThreadIdentityResolver,
} from "./git-arc-thread-identity";

export const REGISTRY_REF = "refs/worktree/workbench/active-arcs";
export const GIT_ARC_REGISTRY_VERSION = 2;

/**
 * Owners report the state update as of their own staging, but the operation publishes its latest one, built on the same
 * base. Compensation therefore reverts whatever published on that base, and refuses if another state followed.
 */
async function publishedStateUpdate(repository: WorkbenchGitRepository, reported: GitRefUpdate): Promise<GitRefUpdate> {
  const current = await repository.readRef(GIT_ARC_STATE_REF);
  if (!current || current === reported.newValue) return reported;
  const [parent] = (await repository.readCommit(current)).parents;
  if ((parent ?? null) !== (reported.oldValue ?? null)) {
    throw new Error("Git arc state changed after this operation published, so it cannot be compensated.");
  }
  return { ...reported, newValue: current };
}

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
  /** Named dirt stashes, content only: they hold no claims. Absent when there are none. */
  dirtStashes?: GitArcDirtStash[];
  /** Top stack tip this thread's work builds on; tip metadata owns layer facts. */
  stackTip?: string | null;
  updatedAt: string;
}

export function getGitArcLiveClaimPaths(entry: Pick<GitArcRegistryEntry, "claimedPaths" | "phase" | "retainedArc">) {
  if (entry.phase === "resolved" || entry.phase === "stashed") return [];
  if (entry.phase === "plan") return entry.retainedArc?.claimedPaths ?? entry.claimedPaths;
  return entry.claimedPaths;
}

/** The current lifecycle's proposal ids: a plan's retained arc's, else the entry's own. */
export function getGitArcLifecycleProposalIds(entry: Pick<GitArcRegistryEntry, "phase" | "proposalIds" | "retainedArc">) {
  return (entry.phase === "plan" ? entry.retainedArc?.proposalIds : entry.proposalIds) ?? [];
}

/** Writers that omit dirt stashes keep the stored ones, like saved stash and stack tip. */
function keptDirtStashes(
  entry: Pick<GitArcRegistryEntry, "dirtStashes">,
  current: Pick<GitArcRegistryEntry, "dirtStashes"> | null,
) {
  const stashes = entry.dirtStashes === undefined ? current?.dirtStashes : entry.dirtStashes;
  return stashes?.length ? { dirtStashes: stashes } : {};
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
}).loose();
const retainedArcSchema = z.object({
  activeClaimedPaths: pathsSchema.optional(),
  checkpointCommit: z.string().min(1),
  claimedPaths: pathsSchema.default([]),
  intentDescription: z.string().default(""),
  intentName: z.string().default(""),
  phase: z.enum(["active", "resolved"]).default("active"),
  proposalIds: pathsSchema.default([]),
  reloadScopes: pathsSchema.optional(),
}).loose();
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
  dirtStashes: z.array(GitArcDirtStashSchema).optional(),
  stackTip: z.string().min(1).nullable().optional(),
  threadId: z.string().min(1),
  updatedAt: z.string().default(""),
}).loose();
const registryStateSchema = z.object({
  entries: z.array(z.unknown()).default([]),
  version: z.literal(GIT_ARC_REGISTRY_VERSION),
}).loose();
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
    for (const reported of updates) {
      const update = reported.ref === GIT_ARC_STATE_REF ? await publishedStateUpdate(repository, reported) : reported;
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

  /**
   * Legacy storage keeps one registry blob; the state tree keeps rows as tries, read through the operation's transaction
   * so a later step sees an earlier one's staged rows. `blob` is the legacy blob, or null in the state tree.
   */
  private async readStored(only?: GitArcIdentity | readonly GitArcIdentity[]): Promise<{ blob: string | null; state: GitArcRegistryState }> {
    if (gitArcStateEnabled()) {
      const view = (await GitArcStateTransaction.forOperation(this.repository)).view;
      if (only) {
        // A change to some threads needs only their rows; publishing diffs rows, so the others stay untouched.
        const identities = Array.isArray(only) ? only : [only as GitArcIdentity];
        const ids = new Set((await Promise.all(identities.map(async identity => await this.resolveIdentity(identity))))
          .flatMap(resolved => resolved ? [normalizeThreadId(resolved.threadId)] : []));
        const rows = await Promise.all([...ids].map(async threadId => await readGitArcStateRegistryRow(view, threadId)));
        return { blob: null, state: { entries: rows.flatMap(row => row ? [row] : []), version: GIT_ARC_REGISTRY_VERSION } };
      }
      return { blob: null, state: { entries: await readGitArcStateRegistryRows(view), version: GIT_ARC_REGISTRY_VERSION } };
    }
    const resolved = await this.repository.readBlobAtRef(REGISTRY_REF);
    if (!resolved) return { blob: null, state: { entries: [], version: GIT_ARC_REGISTRY_VERSION } satisfies GitArcRegistryState };
    return { blob: resolved.blob, state: parseState(resolved.contents) };
  }

  /** Publishes `next` stored rows: a new legacy blob, or the rows' changes staged into the operation's state transaction. */
  private async publish(blob: string | null, before: GitArcRegistryState, next: GitArcRegistryState): Promise<GitRefUpdate> {
    if (!gitArcStateEnabled()) {
      return { newValue: await this.repository.writeBlob(serializeState(next)), oldValue: blob, ref: REGISTRY_REF };
    }
    const transaction = await GitArcStateTransaction.forOperation(this.repository);
    await stageGitArcStateRegistryRows(transaction, before.entries, next.entries);
    const update = await transaction.commit("arc registry");
    if (!update) throw new Error("Git arc registry publication staged no change.");
    return update;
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
    const key = identityKey({ ...identity, threadId: resolved.threadId });
    if (gitArcStateEnabled()) {
      // Rows live under their canonical thread id, so one subtree answers without rebuilding every row.
      const view = (await GitArcStateTransaction.forOperation(this.repository)).view;
      const row = await readGitArcStateRegistryRow(view, normalizeThreadId(resolved.threadId));
      const [candidate] = row ? await this.resolveEntries([row]) : [];
      return candidate && identityKey(candidate.resolved) === key ? candidate.resolved : null;
    }
    const { state } = await this.read();
    return state.entries.find((entry) => identityKey(entry) === key) ?? null;
  }

  async list() {
    return (await this.read()).state.entries;
  }

  /** Whether any thread holds unresolved arc work here: live claims, a saved stash, a stack or proposals. */
  async holdsWork() {
    const entries = await GitObjectReadSession.run(async () => await this.list());
    return entries.some(entry => entry.phase !== "resolved"
      && (getGitArcLiveClaimPaths(entry).length || entry.savedStash || entry.stackTip || entry.proposalIds?.length));
  }

  /**
   * Other threads' live claims overlapping `requestedPaths`. With Git arc state on, the holder index answers per requested
   * path, so the cost follows the request, never every thread's claims.
   */
  async collisions(
    identity: GitArcIdentity,
    requestedPaths: readonly string[],
    /** Threads whose claims the caller checks itself, such as every side of a transfer. */
    alsoExcluding: readonly GitArcIdentity[] = [],
  ): Promise<GitArcCollision[]> {
    if (!gitArcStateEnabled()) return findGitArcCollisions(await this.list(), identity, requestedPaths);
    const excluded = new Set((await Promise.all([identity, ...alsoExcluding].map(async candidate => await this.resolveIdentity(candidate))))
      .flatMap(resolved => resolved ? [normalizeThreadId(resolved.threadId)] : []));
    const view = (await GitArcStateTransaction.forOperation(this.repository)).view;
    const overlaps = new Map<string, Array<{ claimedPath: string; requestedPath: string }>>();
    for (const requestedPath of requestedPaths) {
      for (const { holders, path: claimedPath } of await view.overlappingHolders(requestedPath)) {
        for (const holder of holders) {
          if (excluded.has(holder)) continue;
          const found = overlaps.get(holder);
          if (found) found.push({ claimedPath, requestedPath });
          else overlaps.set(holder, [{ claimedPath, requestedPath }]);
        }
      }
    }
    const collisions: GitArcCollision[] = [];
    for (const [holder, found] of [...overlaps].sort(([left], [right]) => left.localeCompare(right))) {
      const row = await readGitArcStateRegistryRow(view, holder);
      const [candidate] = row ? await this.resolveEntries([row]) : [];
      if (!candidate) continue;
      found.sort((left, right) => left.claimedPath.localeCompare(right.claimedPath) || left.requestedPath.localeCompare(right.requestedPath));
      collisions.push({ entry: candidate.resolved, overlaps: found });
    }
    return collisions;
  }

  /** Changed paths no live claim overlaps; with Git arc state on, the holder index answers per path. */
  async unclaimedPaths(changedPaths: readonly string[], excludedPaths: readonly string[] = []) {
    if (!gitArcStateEnabled()) return listGitArcUnclaimedPaths(this.repository, changedPaths, await this.list(), excludedPaths);
    if (this.repository.machine) return [];
    const excluded = new GitArcPathSet(excludedPaths);
    const view = (await GitArcStateTransaction.forOperation(this.repository)).view;
    const unclaimed: string[] = [];
    for (const candidate of changedPaths) {
      if (!excluded.overlaps(candidate) && !(await view.overlappingHolders(candidate)).length) unclaimed.push(candidate);
    }
    return unclaimed;
  }

  /** What thread state transitions gate on; with Git arc state on, read from the entry's counters without its paths. */
  async gatingFacts(identity: GitArcIdentity): Promise<{ liveClaims: number; saved: boolean } | null> {
    if (gitArcStateEnabled()) {
      const resolved = await this.resolveIdentity(identity);
      if (!resolved) return null;
      const entry = await (await GitArcStateTransaction.forOperation(this.repository)).view.entry(normalizeThreadId(resolved.threadId));
      return entry ? { liveClaims: entry.counts.active + entry.counts.guard, saved: entry.phase === "stashed" || Boolean(entry.savedStash) } : null;
    }
    const entry = await this.find(identity);
    return entry ? { liveClaims: getGitArcLiveClaimPaths(entry).length, saved: entry.phase === "stashed" || Boolean(entry.savedStash) } : null;
  }

  async prepareCommitRemap(commits: ReadonlyMap<string, string>) {
    const { blob, state } = await this.readStored();
    if (!blob && !gitArcStateEnabled()) return null;
    const remapped = remapState(state, commits);
    if (areDeeplyEqual(remapped, state)) return null;
    return await this.publish(blob, state, remapped);
  }

  async prepareOwners(replacements: readonly GitArcOwnerReplacement[], commitRemaps?: ReadonlyMap<string, string>): Promise<GitArcRegistryMutation> {
    const involved = replacements.map(({ identity }) => identity);
    const { blob, state } = await this.readStored(commitRemaps?.size ? undefined : involved);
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
        ...keptDirtStashes(replacement.next, current),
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
      const paths = getGitArcLiveClaimPaths(change.next);
      // With only the involved rows read, the holder index answers for every other thread.
      const collisions = [
        ...findGitArcCollisions(canonical, change.next, paths),
        ...gitArcStateEnabled() ? await this.collisions(change.next, paths, involved) : [],
      ];
      if (collisions.length) throw new GitArcCollisionError(collisions);
    }
    const nextState = remapState({ ...state, entries }, commitRemaps);
    const updates: GitRefUpdate[] = [await this.publish(blob, state, nextState)];
    for (const change of changes) {
      const previous = change.current ? getGitArcLiveClaimPaths(change.current) : [];
      if (change.current && previous.length && (!change.next || !getGitArcLiveClaimPaths(change.next).length)) {
        updates.push(await new GitArcClaimLossStore(this.repository).prepare(change.current, previous));
      }
    }
    return { nextState: remapState({ entries: canonical, version: GIT_ARC_REGISTRY_VERSION }, commitRemaps), updates };
  }

  async prepareClaim(
    entry: Omit<GitArcRegistryEntry, "updatedAt">,
    options?: GitArcRegistryReplaceOptions,
  ): Promise<GitArcRegistryMutation> {
    // Commit remaps rewrite every row, so only a plain claim reads its own row alone.
    const { blob, state: storedState } = await this.readStored(options?.commitRemaps ? undefined : entry);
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
    const collisions = gitArcStateEnabled() && !options?.commitRemaps
      ? await this.collisions(canonicalEntry, getGitArcLiveClaimPaths(canonicalEntry))
      : findGitArcCollisions(resolvedEntries.map(candidate => candidate.resolved), canonicalEntry, getGitArcLiveClaimPaths(canonicalEntry));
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
      ...keptDirtStashes(canonicalEntry, current),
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
    return await this.prepareMutation(nextState,
      await this.publish(blob, storedState, { ...state, entries }),
      current, nextEntry, options?.claimLossSnapshot);
  }

  async prepareRelease(identity: GitArcIdentity, options?: GitArcRegistryReplaceOptions): Promise<GitArcRegistryMutation | null> {
    const { blob, state: storedState } = await this.readStored(options?.commitRemaps ? undefined : identity);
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
    if ((!blob && !gitArcStateEnabled()) || !current) return null;
    if (current.savedStash) throw new Error("Git arc ownership cannot be released while adopted saved work remains.");
    if (current.dirtStashes?.length) throw new Error("Git arc ownership cannot be released while dirt stashes remain.");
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
    return await this.prepareMutation(nextState, await this.publish(blob, storedState, stored), current, null);
  }

  // Prepare and publish share one read scope, so every owner staging into the state tree lands in one transaction.
  async claim(entry: Omit<GitArcRegistryEntry, "updatedAt">) {
    const mutation = await GitObjectReadSession.run(async () => {
      const prepared = await this.prepareClaim(entry);
      if (prepared.updates.length) await this.repository.updateRefs(prepared.updates);
      return prepared;
    });
    const resolved = await this.resolveIdentity(entry);
    return mutation.nextState.entries.find(candidate => (
      resolved && identityKey(candidate) === identityKey({ ...entry, threadId: resolved.threadId })
    ))!;
  }

  async set(entry: Omit<GitArcRegistryEntry, "updatedAt">, expectedCheckpointCommit?: string) {
    const mutation = await GitObjectReadSession.run(async () => {
      const prepared = await this.prepareSet(entry, expectedCheckpointCommit);
      if (prepared.updates.length) await this.repository.updateRefs(prepared.updates);
      return prepared;
    });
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
    // Stack tip follows and detaches touch other threads' rows; otherwise only this row changes.
    const touchesOthers = Boolean(options?.detachStackTips?.length || options?.followStackTip?.identities.length);
    const { blob, state: storedState } = await this.readStored(touchesOthers ? undefined : entry);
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
      ...keptDirtStashes(canonicalEntry, current),
      stackTip: canonicalEntry.stackTip === undefined ? current?.stackTip ?? null : canonicalEntry.stackTip,
      updatedAt: new Date().toISOString(),
    };
    const ownedRaw = new Set(owned.map(candidate => candidate.raw));
    const entries = [...state.entries.filter(candidate => !ownedRaw.has(candidate)), nextEntry]
      .sort((left, right) => identityKey(left).localeCompare(identityKey(right)));
    const update = await this.publish(blob, storedState, { ...state, entries });
    const canonicalRows = new Map(resolvedEntries.map(candidate => [candidate.raw, candidate.resolved]));
    canonicalRows.set(nextEntry, nextEntry);
    const nextState = {
      entries: entries.flatMap(raw => canonicalRows.get(raw) ?? []),
      version: GIT_ARC_REGISTRY_VERSION,
    } satisfies GitArcRegistryState;
    return await this.prepareMutation(
      nextState,
      update,
      current,
      nextEntry,
      options?.claimLossSnapshot,
    );
  }

  async release(identity: GitArcIdentity) {
    await GitObjectReadSession.run(async () => {
      const mutation = await this.prepareRelease(identity);
      if (mutation) await this.repository.updateRefs(mutation.updates);
    });
  }
}
