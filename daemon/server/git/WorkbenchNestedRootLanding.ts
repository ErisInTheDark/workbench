/*
 * Exports:
 * - NestedRootRecordReport: the checkout that records one moved submodule's HEAD, and why recording failed if it did.
 * - NestedRootLandingLease: runs an operation under several repositories' Git write leases at once.
 * - default WorkbenchNestedRootLanding: own recording Workbench-made submodule HEAD moves in the checkouts registering
 *   them. Pinned commits-mode submodules get one bump commit per checkout, folded into the newest unpushed bump commit of
 *   its linear history (older unpushed bump commits squash into it) when the rewrite merges cleanly. Patch-mode
 *   submodules land each new commit as a commit of their patch file under its own message, then rebuild their baseline
 *   from it; an explicit pin record bumps their gitlink and patch as a bump commit. Floating submodules record nothing.
 *   Recording cascades into checkouts registering that checkout. Applied integrations record the same way, and move
 *   patch-mode submodules whose record they changed onto the new baseline when nothing there needs replaying.
 */
import path from "node:path";
import { logProcess } from "workbench-shared/process/process-log";
import { isSamePath } from "workbench-shared/same-path";
import type { GitPeerIntegrationResult } from "workbench-shared/workbench/git/git-peer-contracts";

import { resolveGitDirectory } from "../lib/git";
import { GitSubmodule, readGitSubmodules } from "../lib/git-config-text";
import {
  deriveBaseline, findDerivedBaseline, isBaselineOf, moveToBaseline, patchTree, readPatchRecord, regeneratePatch, type PatchRecord,
} from "../lib/workbench/git/git-patch-baseline";
import GitObjectReadSession from "../lib/workbench/git/GitObjectReadSession";
import { GITLINK_MODE, type GitTreeEdit } from "../lib/workbench/git/GitTreeObjects";
import WorkbenchGitHistoryRewriter from "../lib/workbench/git/WorkbenchGitHistoryRewriter";
import WorkbenchGitRepository, { GIT_STATE_GENERATION_REF, type GitCommitIdentity } from "../lib/workbench/git/WorkbenchGitRepository";

/** Unpushed commits a fold looks back through for bump commits; older history stays as it is. */
const FOLD_SCAN_LIMIT = 200;
/** Nested commit subjects one recorded move lists before summarising the rest. */
const MOVE_SUBJECT_LIMIT = 20;

export interface NestedRootRecordReport {
  checkout: string;
  /** Null once the pin is recorded or was already current. */
  failure: string | null;
}

export interface NestedRootLandingLease {
  runMany<TValue>(roots: readonly string[], operation: () => Promise<TValue>): Promise<TValue>;
}

type PatchSubmodule = GitSubmodule & { patch: string };

/** One submodule's record edits in its checkout: a gitlink, plus its patch file in patch mode. */
interface RecordMove { edits: Map<string, GitTreeEdit>; lines: string[]; name: string }
interface RangeCommit { commit: string; metadata: GitCommitIdentity }

/** A checkout's record paths, each naming its submodule; patch files also name the gitlink they move with. */
interface CheckoutRecords { names: Map<string, string>; patchGitlinks: Map<string, string> }

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
}

function isPatchSubmodule(submodule: GitSubmodule): submodule is PatchSubmodule {
  return submodule.patch !== null;
}

function syncHint(name: string) {
  return `run \`wb git submodule sync ${name}\``;
}

/** The checkout whose `.gitmodules` registers `root`: its nearest enclosing checkout, when that registers it. */
async function findRegistration(root: string) {
  for (let checkout = path.dirname(root); ; checkout = path.dirname(checkout)) {
    if (await resolveGitDirectory(checkout)) {
      const submodule = (await readGitSubmodules(checkout)).find(candidate => isSamePath(path.resolve(checkout, candidate.path), root));
      return submodule ? { checkout, submodule } : null;
    }
    if (path.dirname(checkout) === checkout) return null;
  }
}

async function readCheckoutRecords(checkout: string): Promise<CheckoutRecords> {
  const records: CheckoutRecords = { names: new Map(), patchGitlinks: new Map() };
  for (const submodule of await readGitSubmodules(checkout)) {
    if (isPatchSubmodule(submodule)) {
      records.names.set(submodule.path, submodule.name).set(submodule.patch, submodule.name);
      records.patchGitlinks.set(submodule.patch, submodule.path);
    } else if (GitSubmodule.recordsPins(submodule)) records.names.set(submodule.path, submodule.name);
  }
  return records;
}

/** Only record paths change, and a patch file only beside its pin; a patch file alone is a content landing. */
function isBumpCommit(changed: readonly string[], records: CheckoutRecords) {
  const touched = new Set(changed);
  return changed.length > 0 && changed.every(file => records.names.has(file))
    && [...records.patchGitlinks].every(([patch, gitlink]) => !touched.has(patch) || touched.has(gitlink));
}

/** A move's description lines: the nested commits it brings, newest first, `- name: subject`. */
async function moveLines(nested: WorkbenchGitRepository, name: string, from: string | null, to: string) {
  const range = from ? [`${from}..${to}`] : [to, "--max-count=1"];
  try {
    const subjects = (await nested.run(["log", "--first-parent", "--format=%s", `--max-count=${MOVE_SUBJECT_LIMIT + 1}`, ...range, "--"]))
      .split(/\r?\n/u).filter(Boolean);
    const lines = subjects.slice(0, MOVE_SUBJECT_LIMIT).map(subject => `- ${name}: ${subject}`);
    return subjects.length > MOVE_SUBJECT_LIMIT ? [...lines, `- ${name}: and more`] : lines;
  } catch {
    // The old pin may name a commit this checkout never fetched.
    return [`- ${name}: ${(await nested.readCommitMessage(to)).split("\n", 1)[0]}`];
  }
}

/** Kept description lines of a commit being folded: its own `- ` lines, else its title as one. */
function foldedLines(commitMessage: string) {
  const [title = "", ...body] = commitMessage.trim().split(/\r?\n/u);
  const lines = body.filter(line => line.startsWith("- "));
  return lines.length ? lines : [`- ${title}`];
}

function bumpMessage(names: readonly string[], lines: readonly string[]) {
  return `bump ${[...new Set(names)].join(", ")}\n\n${[...new Set(lines)].join("\n")}\n`;
}

/** Unpushed single-parent unsigned commits ending at `head`, oldest first: the history a fold may rewrite. */
async function rewritableRange(wrapper: WorkbenchGitRepository, head: string): Promise<RangeCommit[]> {
  const ids = (await wrapper.run(["rev-list", "--first-parent", `--max-count=${FOLD_SCAN_LIMIT}`, head, "--not", "--remotes", "--"]))
    .split(/\r?\n/u).map(value => value.trim()).filter(Boolean);
  const batch = await wrapper.readCommits(ids);
  const range: RangeCommit[] = [];
  for (const commit of ids) {
    const metadata = batch.commits.get(commit);
    if (!metadata || metadata.parents.length !== 1 || metadata.signed) break;
    range.unshift({ commit, metadata });
  }
  return range;
}

/**
 * The fold of `moves` into the newest unpushed bump commit, squashing older unpushed bump commits into it and replaying
 * everything after; null when the range holds no bump commit, or when a later commit builds on a patch file the fold
 * would move. Throws when a replay conflicts.
 */
async function planFold(wrapper: WorkbenchGitRepository, head: string, moves: readonly RecordMove[], records: CheckoutRecords) {
  const range = await rewritableRange(wrapper, head);
  const changes = new Map<string, string[]>();
  for (const { commit, metadata } of range) changes.set(commit, await wrapper.listAllChangedPaths(metadata.parents[0]!, commit));
  const bumps = range.filter(({ commit }) => isBumpCommit(changes.get(commit)!, records)).map(({ commit }) => commit);
  const target = bumps.at(-1);
  if (!target) return null;
  const dropped = new Set(bumps.slice(0, -1));
  const start = range.findIndex(({ commit }) => dropped.has(commit) || commit === target);
  // The folded commit holds every record its bumps moved, at their latest values, plus this landing's moves.
  const bumpPaths = [...new Set(bumps.flatMap(commit => changes.get(commit)!))];
  const movedPatches = new Set([...bumpPaths, ...moves.flatMap(move => [...move.edits.keys()])].filter(file => records.patchGitlinks.has(file)));
  const buildsOnMovedPatch = range.slice(start).some(({ commit }) => !dropped.has(commit) && commit !== target
    && changes.get(commit)!.some(file => movedPatches.has(file)));
  if (buildsOnMovedPatch) return null;
  const latest = await wrapper.readTreeEntries(head, bumpPaths);
  const pins = new Map<string, GitTreeEdit>(bumpPaths.map(file => [file, latest.get(file) ?? null]));
  for (const move of moves) for (const [file, edit] of move.edits) pins.set(file, edit);
  const lines = [
    ...range.slice(start).flatMap(({ commit, metadata }) => dropped.has(commit) || commit === target ? foldedLines(metadata.message) : []),
    ...moves.flatMap(move => move.lines),
  ];
  const names = [...pins.keys()].map(file => records.names.get(file)!);

  const rebuilt: Array<{ commit: string; holds: number }> = [];
  const newCommits: string[] = [];
  let parent: string = range[start]!.metadata.parents[0]!;
  let replaying = false;
  for (const { commit, metadata } of range.slice(start)) {
    if (dropped.has(commit)) {
      replaying = true;
      rebuilt.push({ commit, holds: -1 });
      continue;
    }
    const folded = commit === target;
    // The fold changes only records, which `pins` sets outright, so its own change never needs merging.
    const tree: string = folded ? await wrapper.writeTreeWithEntries(parent, pins)
      : replaying ? await wrapper.mergeTree(metadata.parents[0]!, parent, commit) : metadata.tree;
    const commitMessage = folded ? bumpMessage(names, lines) : metadata.message;
    const next: string = tree === metadata.tree && parent === metadata.parents[0] && commitMessage === metadata.message
      ? commit : await wrapper.createCommitFromTree(tree, parent, commitMessage, metadata);
    replaying ||= next !== commit;
    rebuilt.push({ commit, holds: newCommits.length });
    newCommits.push(next);
    parent = next;
  }
  // Each old commit's history sits where everything up to it has landed; a squashed bump's own change lives in the fold.
  const foldIndex = rebuilt.find(({ commit }) => commit === target)!.holds;
  const branchCommits = new Map<string, string>();
  const aliases = new Map<string, string>();
  const origins = new Map<string, string[]>();
  let reached = -1;
  for (const { commit, holds } of rebuilt) {
    const holder = holds < 0 ? foldIndex : holds;
    reached = Math.max(reached, holder);
    if (newCommits[reached] !== commit) branchCommits.set(commit, newCommits[reached]!);
    const holding = newCommits[holder]!;
    if (holding === commit) continue;
    aliases.set(commit, holding);
    origins.set(holding, [...origins.get(holding) ?? [], commit]);
  }
  return { aliases, branchCommits, newHead: parent, origins };
}

/** Moves the worktree and index with HEAD, back again when publication fails, so a moved patch file lands on disk. */
async function moveWorktree(wrapper: WorkbenchGitRepository, oldHead: string, newHead: string, publish: () => Promise<unknown>) {
  await wrapper.checkoutTreeTransition(oldHead, newHead);
  try {
    await publish();
  } catch (publicationError) {
    try {
      await wrapper.checkoutTreeTransition(newHead, oldHead);
    } catch (rollbackError) {
      throw new AggregateError([publicationError, rollbackError], "Recording failed and the worktree could not be restored.", { cause: rollbackError });
    }
    throw publicationError;
  }
}

async function branchHead(wrapper: WorkbenchGitRepository, checkout: string) {
  const headRef = await wrapper.symbolicHead();
  if (!headRef) throw new Error(`${path.basename(checkout)} is not on a branch, so its submodule records were not written.`);
  return { head: await wrapper.currentHead(), headRef };
}

/** Records `moves` on `checkout`'s branch at `head` as one bump commit, returning the new HEAD; runs under its write lease. */
async function recordBump(checkout: string, branch: { head: string; headRef: string }, moves: readonly RecordMove[]) {
  const wrapper = new WorkbenchGitRepository(checkout);
  const { head, headRef } = branch;
  const records = await readCheckoutRecords(checkout);
  const generation = await wrapper.readRef(GIT_STATE_GENERATION_REF);
  try {
    const fold = await planFold(wrapper, head, moves, records);
    if (fold) {
      await moveWorktree(wrapper, head, fold.newHead, async () => await new WorkbenchGitHistoryRewriter(wrapper).publish({
        branchCommits: fold.branchCommits, expectedStateGeneration: generation, headRef, newHead: fold.newHead, normalizePaths: null,
        oldHead: head, prepare: { aliases: fold.aliases, freezeSettledProposals: true, origins: fold.origins, remapCommitFacts: false },
      }));
      return fold.newHead;
    }
  } catch (error) {
    // A fold only saves a commit; any history it cannot rewrite cleanly gets a fresh bump instead.
    logProcess({ source: "GIT", subject: `submodule record fold in ${path.basename(checkout)}`, status: "skipped", detail: "landing a fresh bump commit", error });
  }
  const tree = await wrapper.writeTreeWithEntries(head, new Map(moves.flatMap(move => [...move.edits])));
  const commit = await wrapper.createCommitFromTree(tree, head, bumpMessage(moves.map(move => move.name), moves.flatMap(move => move.lines)));
  await moveWorktree(wrapper, head, commit, async () => await wrapper.updateRefs(
    [{ ref: headRef, newValue: commit, oldValue: head }], [], { expectedStateGeneration: generation },
  ));
  return commit;
}

/** Records `moved` pinned commits-mode HEADs in `checkout`; true when its HEAD moved. Runs under its write lease. */
async function recordPins(checkout: string, moved: ReadonlyArray<{ root: string; submodule: GitSubmodule }>) {
  WorkbenchGitRepository.forgetRefFacts(checkout);
  const wrapper = new WorkbenchGitRepository(checkout);
  return await GitObjectReadSession.run(async () => {
    const branch = await branchHead(wrapper, checkout);
    const pinned = await wrapper.readTreeEntries(branch.head, moved.map(({ submodule }) => submodule.path));
    const moves: RecordMove[] = [];
    for (const { root, submodule } of moved) {
      WorkbenchGitRepository.forgetRefFacts(root);
      const nested = new WorkbenchGitRepository(root);
      const commit = await nested.currentHead();
      const recorded = pinned.get(submodule.path);
      const from = recorded?.mode === GITLINK_MODE ? recorded.id : null;
      if (from === commit) continue;
      moves.push({
        edits: new Map([[submodule.path, { id: commit, mode: GITLINK_MODE }]]),
        lines: await moveLines(nested, submodule.name, from, commit), name: submodule.name,
      });
    }
    if (!moves.length) return false;
    await recordBump(checkout, branch, moves);
    return true;
  });
}

/**
 * Records a patch-mode submodule's new commits in `checkout`, one patch-file commit each under its own message, then
 * rebuilds the submodule's baseline from the result; true when `checkout`'s HEAD moved. `pinMoved` first records a
 * baseline replayed onto a new pin as a bump. Runs under both repositories' write leases.
 */
async function recordPatch(checkout: string, root: string, submodule: PatchSubmodule, { pinMoved = false } = {}) {
  WorkbenchGitRepository.forgetRefFacts(checkout);
  WorkbenchGitRepository.forgetRefFacts(root);
  const wrapper = new WorkbenchGitRepository(checkout);
  const nested = new WorkbenchGitRepository(root);
  return await GitObjectReadSession.run(async () => {
    const nestedRef = await nested.symbolicHead();
    if (!nestedRef) throw new Error(`${submodule.name} is not on a branch; ${syncHint(submodule.name)}.`);
    const nestedHead = await nested.currentHead();
    const derived = await findDerivedBaseline(nested, nestedHead);
    if (!derived) throw new Error(`${submodule.name} has no patch baseline; ${syncHint(submodule.name)}.`);
    const branch = await branchHead(wrapper, checkout);
    let record = await readPatchRecord(wrapper, branch.head, submodule);
    let bumped = false;
    if (pinMoved && record?.pin !== derived.pin) {
      bumped = true;
      const patch = await carriedPatch(nested, submodule.name, derived.pin, derived.baseline);
      branch.head = await recordBump(checkout, branch, [{
        edits: new Map([[submodule.path, { id: derived.pin, mode: GITLINK_MODE }], [submodule.patch, { id: await wrapper.writeBlob(patch), mode: "100644" }]]),
        lines: await moveLines(nested, submodule.name, record?.pin ?? null, derived.pin), name: submodule.name,
      }]);
      record = { pin: derived.pin, patch };
    }
    if (!record) throw new Error(`${path.basename(checkout)} records no pin for ${submodule.name}.`);
    if (!await isBaselineOf(nested, derived, record)) {
      throw new Error(`${submodule.name} does not build on the patch ${path.basename(checkout)} records; ${syncHint(submodule.name)}.`);
    }
    const landed = await landPatchCommits(wrapper, branch, submodule, nested, record, derived.unrecorded);
    // Every device derives the same baseline from the same record, so the submodule always ends on it.
    const baseline = await deriveBaseline(nested, record.pin, landed?.patch ?? record.patch);
    const replaced = [derived.baseline, ...derived.unrecorded.map(({ commit }) => commit)].filter(commit => commit !== baseline);
    if (replaced.length) await moveToBaseline(nested, { baseline, headRef: nestedRef, oldHead: nestedHead, replaced });
    return bumped || landed !== null;
  });
}

/** The patch from `pin` to `commit`'s tree, refused when applying it would not give that tree back. */
async function carriedPatch(nested: WorkbenchGitRepository, name: string, pin: string, commit: string) {
  const patch = await regeneratePatch(nested, pin, commit);
  if (await patchTree(nested, pin, patch) !== await nested.resolveTree(commit)) {
    throw new Error(`${name} ${commit.slice(0, 12)} holds changes a patch cannot carry, such as file modes or symlinks.`);
  }
  return patch;
}

/** One patch-file commit per unrecorded commit that changes anything; null when none does. */
async function landPatchCommits(
  wrapper: WorkbenchGitRepository,
  { head, headRef }: { head: string; headRef: string },
  submodule: PatchSubmodule,
  nested: WorkbenchGitRepository,
  record: PatchRecord,
  unrecorded: ReadonlyArray<{ commit: string; metadata: GitCommitIdentity }>,
) {
  let tree = await patchTree(nested, record.pin, record.patch);
  let parent = head;
  let patch = record.patch;
  for (const { commit, metadata } of unrecorded) {
    if (metadata.tree === tree) continue;
    patch = await carriedPatch(nested, submodule.name, record.pin, commit);
    tree = metadata.tree;
    const wrapperTree = await wrapper.writeTreeWithFiles(parent, new Map([[submodule.patch, { bytes: patch, mode: "100644" }]]));
    parent = await wrapper.createCommitFromTree(wrapperTree, parent, metadata.message, {
      authorDate: metadata.authorDate, authorEmail: metadata.authorEmail, authorName: metadata.authorName,
    });
  }
  if (parent === head) return null;
  const generation = await wrapper.readRef(GIT_STATE_GENERATION_REF);
  await moveWorktree(wrapper, head, parent, async () => await wrapper.updateRefs(
    [{ ref: headRef, newValue: parent, oldValue: head }], [], { expectedStateGeneration: generation },
  ));
  return { patch };
}

export default class WorkbenchNestedRootLanding {
  constructor(private readonly lease: NestedRootLandingLease) {}

  /**
   * After Workbench moved these repositories' HEADs, records each pinned commits-mode or patch-mode submodule's new HEAD
   * in the checkout registering it, keyed by the moved root. Call outside every write lease these roots and their
   * checkouts take.
   */
  async recordHeadMoves(roots: readonly string[]): Promise<Map<string, NestedRootRecordReport>> {
    const reports = new Map<string, NestedRootRecordReport>();
    const pinsByCheckout = new Map<string, Array<{ root: string; submodule: GitSubmodule }>>();
    const patches: Array<{ checkout: string; root: string; submodule: PatchSubmodule }> = [];
    for (const root of new Set(roots.map(candidate => path.resolve(candidate)))) {
      const registration = await findRegistration(root).catch(() => null);
      if (!registration) continue;
      const { checkout, submodule } = registration;
      if (isPatchSubmodule(submodule)) patches.push({ checkout, root, submodule });
      else if (GitSubmodule.recordsPins(submodule)) pinsByCheckout.set(checkout, [...pinsByCheckout.get(checkout) ?? [], { root, submodule }]);
    }
    const record = async (checkout: string, moved: readonly string[], leased: readonly string[], write: () => Promise<boolean>) => {
      let failure: string | null = null;
      let headMoved = false;
      try {
        headMoved = await this.lease.runMany(leased, write);
      } catch (error) {
        failure = message(error).slice(0, 500);
      }
      for (const root of moved) reports.set(root, { checkout, failure });
      if (headMoved) for (const [root, report] of await this.recordHeadMoves([checkout])) reports.set(root, report);
    };
    for (const [checkout, moved] of pinsByCheckout) {
      await record(checkout, moved.map(({ root }) => root), [checkout], async () => await recordPins(checkout, moved));
    }
    for (const { checkout, root, submodule } of patches) {
      await record(checkout, [root], [checkout, root], async () => await recordPatch(checkout, root, submodule));
    }
    return reports;
  }

  /**
   * After a patch-mode submodule's baseline moved onto a new pin, records that pin and the carried patch as a bump, then
   * its newer commits as patch landings. Call outside every write lease the root and its checkout take.
   */
  async recordPatchPin(root: string): Promise<NestedRootRecordReport> {
    const resolved = path.resolve(root);
    const registration = await findRegistration(resolved);
    if (!registration || !isPatchSubmodule(registration.submodule)) throw new Error("Only patch-mode submodules record a pin this way.");
    const { checkout, submodule } = registration;
    let failure: string | null = null;
    try {
      const headMoved = await this.lease.runMany([checkout, resolved], async () => await recordPatch(checkout, resolved, submodule, { pinMoved: true }));
      if (headMoved) {
        const cascaded = [...(await this.recordHeadMoves([checkout])).values()].find(report => report.failure);
        if (cascaded) failure = cascaded.failure;
      }
    } catch (error) {
      failure = message(error).slice(0, 500);
    }
    return { checkout, failure };
  }

  /**
   * An applied integration into `root` records like any other move, and moves each patch-mode submodule whose record it
   * changed onto the new baseline; a failed record or move joins its warnings.
   */
  async recordIntegration(root: string, result: GitPeerIntegrationResult): Promise<GitPeerIntegrationResult> {
    if (result.kind !== "applied") return result;
    const failures = [...(await this.recordHeadMoves([root])).values()].flatMap(({ failure }) => failure ? [failure] : []);
    const submodules: GitSubmodule[] = await readGitSubmodules(root).catch(() => []);
    for (const submodule of submodules.filter(isPatchSubmodule)) {
      const failure = await this.followPatchRecord(root, submodule, result.fromSha, result.toSha);
      if (failure) failures.push(failure);
    }
    return failures.length ? { ...result, warnings: [...result.warnings, ...failures.map(failure => failure.slice(0, 512))] } : result;
  }

  /**
   * Moves a populated patch-mode submodule onto the baseline `to` records when `from` recorded another, as long as it
   * built on `from`'s baseline with no newer commits; anything else is left for `wb git submodule sync`.
   */
  private async followPatchRecord(checkout: string, submodule: PatchSubmodule, from: string, to: string) {
    const root = path.resolve(checkout, submodule.path);
    if (!await resolveGitDirectory(root)) return null;
    try {
      const wrapper = new WorkbenchGitRepository(checkout);
      const [before, after] = await Promise.all([readPatchRecord(wrapper, from, submodule), readPatchRecord(wrapper, to, submodule)]);
      if (!after || (before && before.pin === after.pin && before.patch.equals(after.patch))) return null;
      await this.lease.runMany([root], async () => {
        WorkbenchGitRepository.forgetRefFacts(root);
        const nested = new WorkbenchGitRepository(root);
        await GitObjectReadSession.run(async () => {
          const headRef = await nested.symbolicHead();
          const head = await nested.currentHead();
          const derived = await findDerivedBaseline(nested, head);
          if (derived && await isBaselineOf(nested, derived, after)) return;
          if (!headRef || !derived || derived.unrecorded.length || !before || !await isBaselineOf(nested, derived, before)) {
            throw new Error("its commits need replaying onto the new patch");
          }
          await moveToBaseline(nested, {
            baseline: await deriveBaseline(nested, after.pin, after.patch), headRef, oldHead: head, replaced: [derived.baseline],
          });
        });
      });
      return null;
    } catch (error) {
      return `${submodule.name} stays on its old patch (${message(error)}); ${syncHint(submodule.name)}.`;
    }
  }
}
