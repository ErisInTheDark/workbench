/*
 * Exports:
 * - PATCH_BASELINE_BRANCH: the branch a patch-mode submodule keeps its work on.
 * - PatchRecord: a patch-mode submodule's pin and patch bytes as one containing-repository commit records them.
 * - readPatchRecord: that record at a containing-repository commit; null without a gitlink there.
 * - patchTree: the tree a pin plus patch describes.
 * - deriveBaseline: the deterministic baseline commit of a pin plus patch, the same on every device.
 * - regeneratePatch: the one squashed, binary-safe patch from a pin to a tree.
 * - findDerivedBaseline: the newest baseline commit on a submodule's first-parent history, with the commits after it.
 * - isBaselineOf: whether a found baseline holds a record's pin and patch.
 * - moveToBaseline: move a submodule's branch onto a baseline replacing its old one, arc work and worktree following.
 * - BaselineReplay/planBaselineSync/planBaselineUpdate: the integration-session replay onto a containing repository's
 *   current record, or onto a new pin carrying the patch three-way.
 */
import GitArcHistoryRewriter from "./GitArcHistoryRewriter";
import { GITLINK_MODE } from "./GitTreeObjects";
import WorkbenchGitIntegration from "./WorkbenchGitIntegration";
import { GIT_STATE_GENERATION_REF, type GitCommitIdentity } from "./WorkbenchGitRepository";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";

export const PATCH_BASELINE_BRANCH = "workbench/patch";

/** A fixed actor and date make a baseline's id depend only on its pin and patch. */
const BASELINE_ACTOR = { name: "Workbench patch baseline", email: "patch-baseline@workbench.invalid", date: "0 +0000" };
const BASELINE_MESSAGE = "workbench patch baseline\n";
/** First-parent commits a baseline search walks back from HEAD. */
const BASELINE_SEARCH_LIMIT = 200;
const PATCH_MAX_BYTES = 256 * 1024 * 1024;
/** Options fixed against user diff config, so every device writes the same patch for the same trees. */
const PATCH_DIFF = [
  "diff", "--binary", "--full-index", "--no-renames", "--no-color", "--no-ext-diff", "--no-textconv", "--no-relative",
  "--src-prefix=a/", "--dst-prefix=b/",
];

export interface PatchRecord {
  pin: string;
  patch: Buffer;
}

/** `submodule.patch` is relative to the containing repository; a missing patch file records no changes. */
export async function readPatchRecord(
  wrapper: WorkbenchGitRepository,
  commit: string,
  submodule: { path: string; patch: string },
): Promise<PatchRecord | null> {
  const entries = await wrapper.readTreeEntries(commit, [submodule.path]);
  const pin = entries.get(submodule.path);
  if (pin?.mode !== GITLINK_MODE) return null;
  const patch = (await wrapper.readTreeFiles(commit, [submodule.patch])).get(submodule.patch)?.bytes ?? Buffer.alloc(0);
  return { pin: pin.id, patch };
}

/** Throws Git's reason when the patch does not apply to the pin. */
export async function patchTree(nested: WorkbenchGitRepository, pin: string, patch: Uint8Array) {
  if (!patch.length) return await nested.resolveTree(pin);
  return await nested.withTemporaryIndex(async (indexPath) => {
    const env = { ...process.env, GIT_INDEX_FILE: indexPath };
    await nested.run(["read-tree", pin], env);
    await nested.runBufferWithInput(["apply", "--cached", "--whitespace=nowarn"], patch, env);
    return (await nested.run(["write-tree"], env)).trim();
  });
}

export async function deriveBaseline(nested: WorkbenchGitRepository, pin: string, patch: Uint8Array) {
  return await nested.createCommitFromTree(await patchTree(nested, pin, patch), pin, BASELINE_MESSAGE, {
    authorDate: BASELINE_ACTOR.date, authorEmail: BASELINE_ACTOR.email, authorName: BASELINE_ACTOR.name,
    committerDate: BASELINE_ACTOR.date, committerEmail: BASELINE_ACTOR.email, committerName: BASELINE_ACTOR.name,
  });
}

/** Empty when the tree equals the pin's. */
export async function regeneratePatch(nested: WorkbenchGitRepository, pin: string, treeish: string) {
  return await nested.runBufferWithInput([...PATCH_DIFF, pin, treeish, "--"], "", process.env, { maxBuffer: PATCH_MAX_BYTES });
}

/** A baseline replayed onto a new pin keeps its actor and message, so it still reads as that pin's baseline. */
function isBaseline(commit: GitCommitIdentity) {
  return commit.parents.length === 1 && commit.authorName === BASELINE_ACTOR.name && commit.authorEmail === BASELINE_ACTOR.email
    && commit.message.trim() === BASELINE_MESSAGE.trim();
}

/** `unrecorded`: the commits after the baseline, oldest first. Null when none lies within the search limit. */
export async function findDerivedBaseline(nested: WorkbenchGitRepository, head: string) {
  const ids = (await nested.run(["rev-list", "--first-parent", `--max-count=${BASELINE_SEARCH_LIMIT}`, head, "--"]))
    .split(/\r?\n/u).map(value => value.trim()).filter(Boolean);
  const batch = await nested.readCommits(ids);
  const after: Array<{ commit: string; metadata: GitCommitIdentity }> = [];
  for (const commit of ids) {
    const metadata = batch.commits.get(commit);
    if (!metadata) return null;
    if (isBaseline(metadata)) return { baseline: commit, pin: metadata.parents[0]!, unrecorded: after.reverse() };
    after.push({ commit, metadata });
  }
  return null;
}

/**
 * Whether a found baseline is `record`'s, compared by pin and tree: commit bytes may differ between Git versions and
 * replays that keep the same content.
 */
export async function isBaselineOf(nested: WorkbenchGitRepository, derived: { baseline: string; pin: string }, record: PatchRecord) {
  return derived.pin === record.pin && await nested.resolveTree(derived.baseline) === await patchTree(nested, record.pin, record.patch);
}

/**
 * Moves `headRef` from `oldHead` onto `baseline`, which replaces `replaced` (an old baseline and the commits after it):
 * arc work built on them follows by clean three-way merges and the worktree moves too, in one publication. Any arc
 * conflict, dirty file in the way or concurrent change throws with nothing moved.
 */
export async function moveToBaseline(nested: WorkbenchGitRepository, move: {
  baseline: string;
  headRef: string;
  oldHead: string;
  replaced: readonly string[];
}) {
  const commits = new Map(move.replaced.map(commit => [commit, move.baseline]));
  const generation = await nested.readRef(GIT_STATE_GENERATION_REF);
  const arcPlan = await new GitArcHistoryRewriter(nested).prepare(commits, {
    aliases: commits, freezeSettledProposals: true, origins: new Map([[move.baseline, [...move.replaced]]]), remapCommitFacts: false,
  });
  await new WorkbenchGitIntegration(nested).apply({
    kind: "replace", ahead: 0, behind: 0, incomingPaths: [], headRef: move.headRef, oldHead: move.oldHead, newHead: move.baseline,
    generation, arcPlan,
  });
}

/** The replay an integration session builds to move a patch-mode submodule onto a new baseline. */
export interface BaselineReplay {
  incoming: string;
  /** Replaying `local` starts from `base`; `replaces` leaves history, so arc work built on it follows `incoming`. */
  replay: { base: string; local: string[]; replaces: string | null };
}

/**
 * Onto `record`'s baseline, replaying the commits after the current one: what a changed containing-repository record
 * needs. Null when HEAD already builds on it; commits after it are then the landing's to record.
 */
export async function planBaselineSync(nested: WorkbenchGitRepository, head: string, record: PatchRecord): Promise<BaselineReplay | null> {
  const incoming = await deriveBaseline(nested, record.pin, record.patch);
  const derived = await findDerivedBaseline(nested, head);
  if (!derived) {
    // A checkout still at its raw pin moves onto the baseline as a fast-forward.
    if (head === record.pin) return { incoming, replay: { base: head, local: [], replaces: null } };
    throw new Error("No patch baseline found in this submodule's recent history; check out its pin first.");
  }
  if (await isBaselineOf(nested, derived, record)) return null;
  return {
    incoming, replay: { base: derived.baseline, local: derived.unrecorded.map(({ commit }) => commit), replaces: derived.baseline },
  };
}

/** Onto `pin`, replaying the current baseline (which carries the patch three-way) and the commits after it. */
export async function planBaselineUpdate(nested: WorkbenchGitRepository, head: string, pin: string): Promise<BaselineReplay> {
  const derived = await findDerivedBaseline(nested, head);
  if (!derived) throw new Error("No patch baseline found in this submodule's recent history; sync it first.");
  return {
    incoming: pin,
    replay: { base: derived.pin, local: [derived.baseline, ...derived.unrecorded.map(({ commit }) => commit)], replaces: null },
  };
}
