/*
 * Exports:
 * - NestedRootRecordReport: the checkout that records one moved submodule's HEAD, and why recording failed if it did.
 * - default WorkbenchNestedRootLanding: own recording Workbench-made submodule HEAD moves in the checkouts registering
 *   them. Pinned commits-mode submodules get one bump commit per checkout, folded into the newest unpushed bump commit of
 *   its linear history (older unpushed bump commits squash into it) when the rewrite merges cleanly; recording cascades
 *   into checkouts registering that checkout. Floating and patch-mode submodules record nothing here. Applied integrations
 *   record the same way.
 */
import path from "node:path";
import { logProcess } from "workbench-shared/process/process-log";
import { isSamePath } from "workbench-shared/same-path";
import type { GitPeerIntegrationResult } from "workbench-shared/workbench/git/git-peer-contracts";

import { resolveGitDirectory } from "../lib/git";
import { GitSubmodule, readGitSubmodules } from "../lib/git-config-text";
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

/** Runs an operation under a checkout's Git write lease. */
export interface NestedRootLandingLease {
  run<TValue>(checkout: string, operation: () => Promise<TValue>): Promise<TValue>;
}

interface PinMove { commit: string; lines: string[]; name: string; path: string }
interface RangeCommit { commit: string; metadata: GitCommitIdentity }

function message(error: unknown) {
  return error instanceof Error ? error.message : String(error);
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
 * everything after; null when the range holds no bump commit. Throws when a replay conflicts.
 */
async function planFold(wrapper: WorkbenchGitRepository, head: string, moves: readonly PinMove[], recorded: ReadonlyMap<string, string>) {
  const range = await rewritableRange(wrapper, head);
  const bumps: Array<{ changed: string[]; commit: string }> = [];
  for (const { commit, metadata } of range) {
    const changed = await wrapper.listAllChangedPaths(metadata.parents[0]!, commit);
    if (changed.length && changed.every(file => recorded.has(file))) bumps.push({ changed, commit });
  }
  const target = bumps.at(-1);
  if (!target) return null;
  const dropped = new Set(bumps.slice(0, -1).map(({ commit }) => commit));
  const start = range.findIndex(({ commit }) => dropped.has(commit) || commit === target.commit);
  // The folded commit holds every pin its bumps moved, at their latest values, plus this landing's moves.
  const bumpPaths = [...new Set(bumps.flatMap(({ changed }) => changed))];
  const latest = await wrapper.readTreeEntries(head, bumpPaths);
  const pins = new Map<string, GitTreeEdit>(bumpPaths.map(file => [file, latest.get(file) ?? null]));
  for (const move of moves) pins.set(move.path, { id: move.commit, mode: GITLINK_MODE });
  const lines = [
    ...range.slice(start).flatMap(({ commit, metadata }) => dropped.has(commit) || commit === target.commit ? foldedLines(metadata.message) : []),
    ...moves.flatMap(move => move.lines),
  ];
  const names = [...pins.keys()].map(file => recorded.get(file)!);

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
    const folded = commit === target.commit;
    // The fold changes only pins, which `pins` sets outright, so its own change never needs merging.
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
  const foldIndex = rebuilt.find(({ commit }) => commit === target.commit)!.holds;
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

/** Records `moved` in `checkout` as one bump; true when its HEAD moved. Runs under the checkout's write lease. */
async function recordPins(checkout: string, moved: ReadonlyArray<{ root: string; submodule: GitSubmodule }>) {
  WorkbenchGitRepository.forgetRefFacts(checkout);
  const wrapper = new WorkbenchGitRepository(checkout);
  return await GitObjectReadSession.run(async () => {
    const headRef = await wrapper.symbolicHead();
    if (!headRef) throw new Error(`${path.basename(checkout)} is not on a branch, so its submodule pins were not recorded.`);
    const head = await wrapper.currentHead();
    const pinned = await wrapper.readTreeEntries(head, moved.map(({ submodule }) => submodule.path));
    const moves: PinMove[] = [];
    for (const { root, submodule } of moved) {
      WorkbenchGitRepository.forgetRefFacts(root);
      const nested = new WorkbenchGitRepository(root);
      const commit = await nested.currentHead();
      const recorded = pinned.get(submodule.path);
      const from = recorded?.mode === GITLINK_MODE ? recorded.id : null;
      if (from === commit) continue;
      moves.push({ commit, lines: await moveLines(nested, submodule.name, from, commit), name: submodule.name, path: submodule.path });
    }
    if (!moves.length) return false;
    const recorded = new Map((await readGitSubmodules(checkout)).filter(GitSubmodule.recordsPins).map(submodule => [submodule.path, submodule.name]));
    const paths = moves.map(move => move.path);
    const generation = await wrapper.readRef(GIT_STATE_GENERATION_REF);
    try {
      const fold = await planFold(wrapper, head, moves, recorded);
      if (fold) {
        await new WorkbenchGitHistoryRewriter(wrapper).publish({
          branchCommits: fold.branchCommits, expectedStateGeneration: generation, headRef, newHead: fold.newHead,
          normalizePaths: paths, oldHead: head,
          prepare: { aliases: fold.aliases, freezeSettledProposals: true, origins: fold.origins, remapCommitFacts: false },
        });
        return true;
      }
    } catch (error) {
      // A fold only saves a commit; any history it cannot rewrite cleanly gets a fresh bump instead.
      logProcess({ source: "GIT", subject: `submodule pin fold in ${path.basename(checkout)}`, status: "skipped", detail: "landing a fresh bump commit", error });
    }
    const tree = await wrapper.writeTreeWithEntries(head, new Map(moves.map(move => [move.path, { id: move.commit, mode: GITLINK_MODE }])));
    const commit = await wrapper.createCommitFromTree(tree, head, bumpMessage(moves.map(move => move.name), moves.flatMap(move => move.lines)));
    await wrapper.publishRefsAfterIndexNormalization({ indexCommit: commit, paths, updates: [{ ref: headRef, newValue: commit, oldValue: head }] });
    return true;
  });
}

export default class WorkbenchNestedRootLanding {
  constructor(private readonly lease: NestedRootLandingLease) {}

  /**
   * After Workbench moved these repositories' HEADs, records each pinned commits-mode submodule's new HEAD in the checkout
   * registering it, keyed by the moved root. Call outside every write lease these roots and their checkouts take.
   */
  async recordHeadMoves(roots: readonly string[]): Promise<Map<string, NestedRootRecordReport>> {
    const reports = new Map<string, NestedRootRecordReport>();
    const byCheckout = new Map<string, Array<{ root: string; submodule: GitSubmodule }>>();
    for (const root of new Set(roots.map(candidate => path.resolve(candidate)))) {
      const registration = await findRegistration(root).catch(() => null);
      if (!registration || !GitSubmodule.recordsPins(registration.submodule)) continue;
      byCheckout.set(registration.checkout, [...byCheckout.get(registration.checkout) ?? [], { root, submodule: registration.submodule }]);
    }
    for (const [checkout, moved] of byCheckout) {
      let failure: string | null = null;
      let headMoved = false;
      try {
        headMoved = await this.lease.run(checkout, async () => await recordPins(checkout, moved));
      } catch (error) {
        failure = message(error).slice(0, 500);
      }
      for (const { root } of moved) reports.set(root, { checkout, failure });
      if (headMoved) for (const [root, report] of await this.recordHeadMoves([checkout])) reports.set(root, report);
    }
    return reports;
  }

  /** An applied integration into `root` records like any other move; a failed record joins its warnings. */
  async recordIntegration(root: string, result: GitPeerIntegrationResult): Promise<GitPeerIntegrationResult> {
    if (result.kind !== "applied") return result;
    const failures = [...(await this.recordHeadMoves([root])).values()].flatMap(({ failure }) => failure ? [failure.slice(0, 512)] : []);
    return failures.length ? { ...result, warnings: [...result.warnings, ...failures] } : result;
  }
}
