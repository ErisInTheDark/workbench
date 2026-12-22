/*
 * Exports:
 * - default GitHistoryRebuild: one thread's resumable rebuild of a range of sources (sealed proposals or commits) into
 *   the entries a plan names, in memory: each entry merges its sources' own changes onto the tree so far, pausing on
 *   conflicts in self-ignoring scratch files, or settling a file by deferring or hoisting its change; dropped sources
 *   leave as their own hunks against an expected top (the old top with their changes reversed out); remembers hand
 *   resolutions by their merge inputs; rewinds and replans keep every step whose inputs are unchanged. Never touches the
 *   worktree or index; front ends own the range, their own refusals, apply and undo.
 * - GitHistorySource: one source's own change: its base commit, its tree, the files it changes and its description.
 * - GitHistoryRebuildStateSchema/GitHistoryRebuildState: the persisted rebuild every front end's session record extends.
 * - GitHistoryBuiltLayer/GitHistoryBuiltEntry: the rebuilt layers, each entry with its tree and changed files.
 * - GitHistoryRebuildOptions: a front end's session schema, storage folder, wording and source loading.
 */
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "workbench-shared/schema";

import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import {
  GitArcHistoryPlanSchema, GitArcHistoryStrategySchema, type GitArcHistoryPlan, type GitArcHistoryReport, type GitArcHistoryStrategy,
} from "workbench-shared/workbench/git/git-arc-history";
import type { GitArcStackedProposal } from "workbench-shared/workbench/git/git-arc-receipts";
import { normalizeThreadId } from "workbench-shared/workbench/git/git-arc-storage";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import GitArcFileReplay, { conflictTriple, sameEntry, settleFile, type GitArcConflictDecision, type GitArcFileTouch, type GitArcReplayConflict } from "./GitArcFileReplay";
import GitArcPathMerges, { type GitArcPathSides } from "./GitArcPathMerges";
import GitArcReplayTree from "./GitArcReplayTree";
import GitObjectReadSession from "./GitObjectReadSession";
import GitObjectWriter from "./GitObjectWriter";
import GitTreeObjects, { type GitTreeEdit } from "./GitTreeObjects";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import { hasGitConflictMarkers } from "./git-conflict-markers";
import gitRepositoryFacts from "./git-repository-facts";

export interface GitHistorySource {
  id: string;
  /** The commit the change was made on; null for a root commit. */
  base: string | null;
  tree: string;
  /** Files the change touches. */
  paths: string[];
  description: string;
}

const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
const EntrySchema = z.object({
  layer: z.number().int().nonnegative(),
  layerTitle: z.string(),
  title: z.string(),
  description: z.string(),
  /** Source ids in merge order; null takes `paths` straight from the expected top. */
  sources: z.array(z.string()).nullable(),
  paths: z.array(z.string()).nullable(),
  pinned: z.boolean(),
}).strict();
type Entry = z.infer<typeof EntrySchema>;
const StepSchema = z.object({
  input: z.string(),
  tree: sha,
  /** Files whose remaining change this step began carrying, with how. */
  carriedFrom: z.record(z.string(), z.enum(["defer", "defer-whole"])),
  /** Files this step wrote at their final content, absorbing what earlier steps carried. */
  absorbed: z.array(z.string()),
  /** Files whose overlapping hunks later entries hoisted into this step. */
  hoisted: z.array(z.string()),
  reused: z.array(z.string()),
}).strict();
type Step = z.infer<typeof StepSchema>;
const PendingSchema = z.object({
  entry: z.number().int().nonnegative(),
  /** Paused before running the entry (a rewind) rather than inside it. */
  held: z.boolean(),
  source: z.number().int().nonnegative(),
  before: sha,
  merged: sha,
  conflicts: z.array(z.string()),
  triples: z.record(z.string(), z.string()),
  /** Why no strategy may settle these files, when a pinned entry or a drop is in the way. */
  reason: z.string().nullable(),
}).strict();
type Pending = z.infer<typeof PendingSchema>;

export const GitHistoryRebuildStateSchema = z.object({
  version: z.literal(1),
  baseTree: sha,
  oldTopTree: sha,
  rangeIds: z.array(z.string()),
  /** Sources from outside the range the plan brings back, each under a new id. */
  revivedIds: z.array(z.string()).default([]),
  plan: GitArcHistoryPlanSchema,
  entries: z.array(EntrySchema),
  unplaced: z.array(z.string()),
  strategies: z.record(z.string(), GitArcHistoryStrategySchema),
  steps: z.array(StepSchema),
  pending: PendingSchema.nullable(),
}).strict();
export type GitHistoryRebuildState = z.infer<typeof GitHistoryRebuildStateSchema>;

const ResolutionsSchema = z.record(z.string(), z.object({ id: sha.nullable(), mode: z.string() }).strict());
type Resolutions = z.infer<typeof ResolutionsSchema>;

export interface GitHistoryBuiltEntry {
  entry: number;
  paths: string[];
  tree: string;
}
export interface GitHistoryBuiltLayer {
  baseTree: string;
  proposals: GitHistoryBuiltEntry[];
  title: string;
  tree: string;
}

export interface GitHistoryRebuildOptions<Session extends GitHistoryRebuildState> {
  threadId: string;
  /** The front end's whole session record. */
  schema: z.ZodType<Session>;
  /** Names `.git/workbench-<folder>/` for records and `.workbench/<folder>/` for scratch files. */
  folder: "arc-history" | "commit-history";
  words: {
    /** e.g. "stack history session". */
    session: string;
    /** The CLI prefix hints name, e.g. "wb git arc history". */
    command: string;
    /** What a range id names, e.g. "sealed proposal". */
    source: string;
    /** What a plan entry builds, e.g. "proposal". */
    unit: string;
  };
  loadSources(ids: readonly string[]): Promise<Map<string, GitHistorySource>>;
  /** Plan sources outside the range a front end lets come back; none by default. */
  revivable?(plan: GitArcHistoryPlan, range: ReadonlySet<string>): Promise<string[]>;
}

/** A dropped change whose reversal conflicts with later changes to the same file. */
interface UnresolvedDrop {
  dropped: string;
  marked: GitTreeEdit;
  triple: string;
}

/** The top a rebuild must reach: the old top without the dropped sources' own changes. */
interface ExpectedTop {
  tree: string;
  unresolved: ReadonlyMap<string, UnresolvedDrop>;
}

interface HoistedFile {
  /** Whether undoing a later change had to keep overlapping hunks, so the first toucher holds more than its own. */
  received: boolean;
  versions: ReadonlyMap<number, GitTreeEdit>;
}

/** What one replay pass shares across its steps. */
interface Replay {
  expected: ExpectedTop;
  hoists: Map<string, Promise<HoistedFile>>;
  merges: GitArcPathMerges;
  resolutions: Resolutions;
  touchers: ReadonlyMap<string, number[]>;
}

function isHoist(strategy: GitArcHistoryStrategy) {
  return strategy === "hoist" || strategy === "hoist-whole";
}

function digest(value: unknown) {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function slug(threadId: string) {
  return threadId.replace(/[^\w.-]/gu, "_");
}

/** Each thread's running history operation by repository root, folder and thread. */
const queues = new Map<string, Promise<unknown>>();

export default class GitHistoryRebuild<Session extends GitHistoryRebuildState> {
  readonly scratchRoot: string;
  private readonly trees: GitTreeObjects;
  /** Base commits to their trees; both immutable. */
  private readonly baseTrees = new Map<string, Promise<string>>();

  constructor(private readonly repository: WorkbenchGitRepository, private readonly options: GitHistoryRebuildOptions<Session>) {
    this.scratchRoot = path.join(repository.root, ".workbench", options.folder, slug(options.threadId));
    this.trees = new GitTreeObjects(repository.root, new GitObjectWriter(repository.root));
  }

  rejection(message: string): never {
    throw new GitArcRejectionError({ reason: "invalidRestackTarget" }, message);
  }

  /** Runs one operation after the thread's earlier ones, so none interleave on its session record. */
  async queue<Result>(work: () => Promise<Result>): Promise<Result> {
    const key = `${this.repository.root}\0${this.options.folder}\0${normalizeThreadId(this.options.threadId)}`;
    const queued = (queues.get(key) ?? Promise.resolve()).catch(() => undefined)
      .then(async () => await GitObjectReadSession.run(work));
    queues.set(key, queued);
    try {
      return await queued;
    } finally {
      if (queues.get(key) === queued) queues.delete(key);
    }
  }

  // ---- storage ----

  private async gitFile(suffix: string) {
    const { gitDirectory } = await gitRepositoryFacts(this.repository.root);
    return path.join(gitDirectory, `workbench-${this.options.folder}`, `${slug(this.options.threadId)}${suffix}`);
  }

  async readJson<T>(suffix: string, schema: z.ZodType<T>, fallback: T, label: string): Promise<T> {
    let text: string;
    try { text = await fs.readFile(await this.gitFile(suffix), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      throw error;
    }
    try { return schema.parse(JSON.parse(text)); }
    catch { throw new Error(`This thread's ${label} is unreadable. Run \`${this.options.words.command} end\` and start again.`); }
  }

  async writeJson(suffix: string, value: unknown) {
    const file = await this.gitFile(suffix);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(value));
    await fs.rename(temporary, file);
  }

  async removeFile(suffix: string) {
    await fs.rm(await this.gitFile(suffix), { force: true });
  }

  async read() {
    return await this.readJson(".json", this.options.schema.nullable(), null, this.options.words.session);
  }

  async require() {
    const session = await this.read();
    if (!session) throw new Error(`This thread has no ${this.options.words.session}. Run \`${this.options.words.command} start\`.`);
    return session;
  }

  /** Refuses a second session; the front end reads its range only after this passes. */
  async requireNone() {
    if (await this.read()) {
      throw new Error(`This thread already has a ${this.options.words.session}. Run \`${this.options.words.command} view\`, or \`end\` it first.`);
    }
  }

  private async write(session: Session) {
    await this.writeJson(".json", conformToZodSchema(this.options.schema, session, session).data);
  }

  private async resolutions() {
    return await this.readJson(".resolutions.json", ResolutionsSchema, {}, "remembered resolutions");
  }

  /** Drops the session record and scratch files, keeping remembered resolutions and any undo point. */
  async discard() {
    await this.removeFile(".json");
    await fs.rm(this.scratchRoot, { recursive: true, force: true });
  }

  // ---- plans ----

  async sources(session: GitHistoryRebuildState) {
    const ids = [...session.rangeIds, ...session.revivedIds];
    return await GitObjectReadSession.memo(
      `history-sources:${this.repository.root}:${this.options.folder}:${session.oldTopTree}:${ids.join(",")}`,
      async () => await this.options.loadSources(ids),
    );
  }

  /** Starts a session the front end describes, then builds as far as it can. */
  async begin(session: Session) {
    await this.adoptPlan(session, session.plan);
    await this.advance(session);
  }

  /** Validates `plan` against the range, listing every problem at once, and resolves it into entries. */
  private async adoptPlan(session: Session, plan: GitArcHistoryPlan) {
    const { source: sourceWord, unit } = this.options.words;
    const range = new Set(session.rangeIds);
    session.revivedIds = this.options.revivable ? await this.options.revivable(plan, range) : [];
    const revived = new Set(session.revivedIds);
    const sources = await this.sources(session);
    const problems: string[] = [];
    const pinned = new Set(plan.pinned);
    for (const id of plan.pinned) if (!range.has(id) && !revived.has(id)) problems.push(`${id} is not a ${sourceWord} in the range`);
    for (const id of plan.drop) if (!range.has(id)) problems.push(`${id} is not a ${sourceWord} in the range`);
    const placedWhole = new Map<string, number>();
    const placedPaths = new Map<string, Array<{ entry: number; paths: string[] }>>();
    const entries: Entry[] = [];
    let restAt: number | null = null;
    plan.layers.forEach((layer, layerIndex) => layer.proposals.forEach(proposal => {
      const index = entries.length;
      if (proposal.from === "rest") {
        if (restAt !== null) problems.push(`only one ${unit} may take "rest"`);
        restAt = index;
        entries.push({ layer: layerIndex, layerTitle: layer.title, title: proposal.title, description: proposal.description ?? "", sources: [], paths: null, pinned: false });
        return;
      }
      if (proposal.from === "*") {
        entries.push({ layer: layerIndex, layerTitle: layer.title, title: proposal.title, description: proposal.description ?? "", sources: null, paths: proposal.paths!, pinned: false });
        return;
      }
      const isPinned = proposal.from.some(id => pinned.has(id));
      if (isPinned && (proposal.from.length > 1 || proposal.paths)) problems.push(`pinned ${proposal.from.find(id => pinned.has(id))} must be a ${unit} of its own, whole`);
      for (const id of proposal.from) {
        if (revived.has(id)) {
          if (proposal.from.length > 1 || proposal.paths) problems.push(`revived ${id} must be a ${unit} of its own, whole`);
          if (placedWhole.has(id)) problems.push(`${id} is placed twice`);
          placedWhole.set(id, index);
          continue;
        }
        if (!range.has(id)) {
          problems.push(this.options.revivable
            ? `${id} is neither a ${sourceWord} in the range nor an own superseded or rescinded one`
            : `${id} is not a ${sourceWord} in the range`);
          continue;
        }
        if (plan.drop.includes(id)) problems.push(`${id} is both placed and dropped`);
        if (proposal.paths) placedPaths.set(id, [...placedPaths.get(id) ?? [], { entry: index, paths: proposal.paths }]);
        else if (placedWhole.has(id)) problems.push(`${id} is placed twice`);
        else placedWhole.set(id, index);
      }
      const inherited = proposal.from.length === 1 && !proposal.paths ? sources.get(proposal.from[0]!)?.description : undefined;
      entries.push({
        layer: layerIndex, layerTitle: layer.title, title: proposal.title, description: proposal.description ?? inherited ?? "",
        sources: proposal.from, paths: proposal.paths ?? null, pinned: isPinned,
      });
    }));
    const partition = new GitArcPathSet(entries.flatMap(({ sources: from, paths }) => from === null ? paths! : []));
    for (const [id, parts] of placedPaths) {
      if (placedWhole.has(id)) { problems.push(`${id} is placed whole and in parts`); continue; }
      const own = sources.get(id)!.paths.filter(file => !partition.covers(file));
      const seen = new Map<string, number>();
      for (const { entry, paths } of parts) {
        const selected = new GitArcPathSet(paths);
        for (const file of own.filter(candidate => selected.covers(candidate))) {
          if (seen.has(file)) problems.push(`${id}'s ${file} is covered by two of its parts`);
          seen.set(file, entry);
        }
      }
      const uncovered = own.filter(file => !seen.has(file));
      if (uncovered.length) problems.push(`${id}'s parts leave ${uncovered.join(", ")} unplaced`);
    }
    const unplaced = session.rangeIds.filter(id => !placedWhole.has(id) && !placedPaths.has(id) && !plan.drop.includes(id));
    if (restAt !== null) entries[restAt]!.sources = unplaced;
    else if (unplaced.length) problems.push(`unplaced (add them, drop them, or add a "rest" ${unit}): ${unplaced.join(", ")}`);
    if (problems.length) this.rejection(`The plan does not fit the range:\n${problems.map(problem => `  - ${problem}`).join("\n")}`);
    session.plan = plan;
    session.entries = entries.filter(({ sources: from }) => from === null || from.length);
    session.unplaced = restAt !== null ? unplaced : [];
  }

  // ---- replay ----

  /** Files each entry may touch, in entry order. */
  private async touchers(session: Session) {
    const sources = await this.sources(session);
    const partitionPaths = session.entries.flatMap(({ sources: from, paths }) => from === null ? paths! : []);
    const partition = new GitArcPathSet(partitionPaths);
    const touched = new Map<string, number[]>();
    const add = (file: string, entry: number) => {
      const list = touched.get(file) ?? [];
      if (list.at(-1) !== entry) list.push(entry);
      touched.set(file, list);
    };
    const partitionFiles = partitionPaths.length ? await this.repository.listChangedPaths(session.baseTree, session.oldTopTree, partitionPaths) : [];
    session.entries.forEach((entry, index) => {
      if (entry.sources === null) {
        const selected = new GitArcPathSet(entry.paths!);
        for (const file of partitionFiles) if (selected.covers(file)) add(file, index);
        return;
      }
      const selected = entry.paths ? new GitArcPathSet(entry.paths) : null;
      for (const id of entry.sources) {
        for (const file of sources.get(id)!.paths) {
          if (!partition.covers(file) && (!selected || selected.covers(file))) add(file, index);
        }
      }
    });
    return touched;
  }

  /**
   * The old top with each dropped source's own change undone, newest first, so later changes to the same files stay.
   * An undo that conflicts with a later change takes a remembered hand resolution of that exact merge, else stays
   * unresolved: the file's last toucher pauses for it, and nothing can check that file's end state against it.
   */
  private async expectedTop(session: Session, merges: GitArcPathMerges, resolutions: Resolutions): Promise<ExpectedTop> {
    const dropped = new Set(session.plan.drop);
    if (!dropped.size) return { tree: session.oldTopTree, unresolved: new Map() };
    const sources = await this.sources(session);
    const current = new Map<string, GitTreeEdit>();
    const unresolved = new Map<string, UnresolvedDrop>();
    for (const id of [...session.rangeIds].reverse().filter(candidate => dropped.has(candidate))) {
      const source = sources.get(id)!;
      const own = source.paths.filter(file => !unresolved.has(file));
      if (!own.length) continue;
      const unknown = own.filter(file => !current.has(file));
      if (unknown.length) for (const [file, entry] of await this.trees.entriesAt(session.oldTopTree, unknown)) current.set(file, entry);
      for (const file of unknown) if (!current.has(file)) current.set(file, null);
      const merging = new Map<string, GitArcPathSides>();
      for (const { base, file, theirs } of await this.touchesOf(source, own, false)) {
        const undo = { base: theirs, ours: current.get(file)!, theirs: base };
        const outcome = settleFile(undo);
        if (outcome === "theirs") current.set(file, undo.theirs);
        else if (outcome === "merge") merging.set(file, undo);
      }
      if (!merging.size) continue;
      const merged = await merges.mergeFiles(false, merging);
      const conflicted = new Set(merged.conflictedPaths.length || !merged.unsupportedConflictTypes.length ? merged.conflictedPaths : merging.keys());
      for (const [file, sides] of merging) {
        if (!conflicted.has(file)) {
          current.set(file, merged.entries.get(file) ?? null);
          continue;
        }
        const triple = conflictTriple(file, sides);
        const remembered = resolutions[triple];
        if (remembered && (remembered.id === null || await this.exists(remembered.id))) {
          current.set(file, remembered.id ? { id: remembered.id, mode: remembered.mode } : null);
          continue;
        }
        unresolved.set(file, { dropped: id, marked: merged.entries.get(file) ?? null, triple });
      }
    }
    const settled = new Map([...current].filter(([file]) => !unresolved.has(file)));
    return { tree: await this.trees.withEdits(session.oldTopTree, settled), unresolved };
  }

  /** Where a file's carried change lands, or why it cannot. */
  private carryTarget(session: Session, touchers: ReadonlyMap<string, number[]>, file: string, from: number, strategy: GitArcHistoryStrategy) {
    const { unit } = this.options.words;
    const list = touchers.get(file) ?? [from];
    const pinned = (index: number) => session.entries[index]!.pinned;
    if (isHoist(strategy)) {
      const target = list.find(index => !pinned(index));
      if (target === undefined) return { reason: `every ${unit} changing ${file} is pinned` };
      const later = list.find(index => index > target && pinned(index));
      if (later !== undefined) return { reason: `pinned "${session.entries[later]!.title}" changes ${file} after where hoisting would put it` };
      return { target };
    }
    const target = list.findLast(index => !pinned(index));
    if (target === undefined || target < from) return { reason: `no unpinned ${unit} from here on changes ${file}` };
    const later = list.find(index => index > target && pinned(index));
    if (later !== undefined) return { reason: `pinned "${session.entries[later]!.title}" changes ${file} after where deferring would put it` };
    return { target };
  }

  private dropReason(file: string, drop: UnresolvedDrop) {
    return `removing dropped ${drop.dropped}'s change from ${file} conflicts with later changes; write the file without it`;
  }

  /** Carry state the steps so far established. */
  private carried(session: Session, upTo: number) {
    const carried = new Map<string, "defer" | "defer-whole">();
    for (const step of session.steps.slice(0, upTo)) {
      for (const [file, mode] of Object.entries(step.carriedFrom)) carried.set(file, mode);
      for (const file of step.absorbed) carried.delete(file);
    }
    return carried;
  }

  /**
   * Everything a step's result depends on: its entry, the tree it starts on, what is being carried, the strategies, the
   * expected top, and where every file it touches is touched elsewhere (which decides carry targets).
   */
  private stepInput(session: Session, index: number, startTree: string, carried: ReadonlyMap<string, string>, replay: Replay) {
    const placements = [...replay.touchers].filter(([, list]) => list.includes(index))
      .map(([file, list]) => [file, list.map(entry => [entry, session.entries[entry]!.pinned])] as const);
    return digest({
      carried: [...carried].sort(), entry: session.entries[index], onConflict: session.plan.onConflict, placements,
      startTree, strategies: Object.entries(session.strategies).sort(), top: replay.expected.tree,
      unresolved: [...replay.expected.unresolved.keys()].sort(),
    });
  }

  startTree(session: GitHistoryRebuildState, index: number) {
    return index ? session.steps[index - 1]!.tree : session.baseTree;
  }

  /** Builds entries until one pauses or all are done, reusing recorded steps whose inputs match, saving either way. */
  private async advance(session: Session, recorded: readonly Step[] = []) {
    const merges = new GitArcPathMerges(this.repository);
    try {
      const resolutions = await this.resolutions();
      const touchers = await this.touchers(session);
      const replay: Replay = { expected: await this.expectedTop(session, merges, resolutions), hoists: new Map(), merges, resolutions, touchers };
      while (!session.pending && session.steps.length < session.entries.length) {
        const index = session.steps.length;
        const startTree = this.startTree(session, index);
        const carried = this.carried(session, index);
        const input = this.stepInput(session, index, startTree, carried, replay);
        const reusable = recorded[index];
        if (reusable?.input === input) {
          session.steps.push(reusable);
          continue;
        }
        const built = await this.buildEntry(session, index, startTree, carried, replay);
        if ("pending" in built) {
          session.pending = built.pending;
          await this.writeScratch(built.pending);
          break;
        }
        if ("rewindTo" in built) {
          session.steps.splice(built.rewindTo);
          continue;
        }
        session.steps.push({ ...built.step, input });
      }
    } finally {
      await merges.close();
    }
    await this.write(session);
  }

  /**
   * Where each hoisted file's change starts: its first unpinned toucher. A hoist a replan's pins now refuse, or a file
   * whose dropped change still needs a hand resolution, is left out, so the file replays normally and pauses with why.
   */
  private hoistTargets(session: Session, replay: Replay) {
    return new Map(Object.entries(session.strategies).filter(([file, strategy]) => isHoist(strategy) && !replay.expected.unresolved.has(file)).flatMap(([file, strategy]) => {
      const { target } = this.carryTarget(session, replay.touchers, file, 0, strategy);
      return target === undefined ? [] : [[file, { target, whole: strategy === "hoist-whole" }] as const];
    }));
  }

  private async baseTree(commit: string | null) {
    let tree = this.baseTrees.get(commit ?? "");
    if (!tree) {
      tree = this.repository.resolveTree(commit);
      this.baseTrees.set(commit ?? "", tree);
    }
    return await tree;
  }

  private async buildEntry(
    session: Session,
    index: number,
    startTree: string,
    carried: Map<string, "defer" | "defer-whole">,
    replay: Replay,
  ): Promise<{ step: Omit<Step, "input"> } | { pending: Pending } | { rewindTo: number }> {
    const { expected, merges, touchers } = replay;
    const entry = session.entries[index]!;
    const progress: Omit<Step, "input" | "tree" | "absorbed"> = { carriedFrom: {}, hoisted: [], reused: [] };
    let state = new GitArcReplayTree(this.trees, startTree);
    const sources = await this.sources(session);
    const partition = new GitArcPathSet(session.entries.flatMap(({ sources: from, paths }) => from === null ? paths! : []));
    const hoisted = this.hoistTargets(session, replay);
    // A whole-file carry, or a hoist from its target on, owns its file; partitions own theirs everywhere.
    const skipped = (file: string) => partition.covers(file)
      || carried.get(file) === "defer-whole"
      || (hoisted.get(file)?.target ?? Infinity) <= index;
    // Files whose end state this step writes from the expected top, which must be known for each of them.
    const unresolved = (files: Iterable<string>) => [...files].filter(file => expected.unresolved.has(file));
    if (entry.sources === null) {
      const selected = new GitArcPathSet(entry.paths!);
      const blocked = unresolved([...touchers].filter(([file, list]) => list.includes(index) && selected.covers(file)).map(([file]) => file));
      if (blocked.length) return await this.unresolvedPause(index, startTree, blocked, expected);
      state = new GitArcReplayTree(this.trees, await this.repository.writeTreeWithPathsFromSource(startTree, expected.tree, entry.paths!));
    } else {
      const selected = entry.paths ? new GitArcPathSet(entry.paths) : null;
      const touches = await Promise.all(entry.sources.map(async id => {
        const source = sources.get(id)!;
        const own = source.paths.filter(file => (!selected || selected.covers(file)) && !skipped(file));
        return own.length ? await this.touchesOf(source, own, own.length === source.paths.length) : [];
      }));
      const files = [...new Set(touches.flat().map(({ file }) => file))];
      const outcome = await new GitArcFileReplay(state, merges, async conflict => await this.settleConflict(session, index, conflict, carried, replay))
        .run(touches, await state.mayCollide(files));
      if (outcome.kind === "rewind") {
        session.strategies[outcome.file] = this.strategyFor(session, outcome.file, carried);
        return { rewindTo: outcome.to };
      }
      if (outcome.kind === "pause") {
        return {
          pending: {
            entry: index, held: false, source: outcome.source, before: await this.trees.withEdits(startTree, outcome.before),
            merged: await this.trees.withEdits(startTree, outcome.merged), conflicts: outcome.conflicts, triples: outcome.triples, reason: outcome.reason,
          },
        };
      }
      state.set(outcome.versions);
      progress.reused.push(...outcome.reused);
      for (const [file, mode] of outcome.carried) {
        carried.set(file, mode);
        progress.carriedFrom[file] = mode;
      }
    }
    for (const [file, { target, whole }] of hoisted) {
      if (whole || target > index || !touchers.get(file)?.includes(index)) continue;
      const { received, versions } = await this.hoistedFile(session, replay, file, target);
      state.set(new Map([[file, versions.get(index) ?? null]]));
      if (index === target && received) progress.hoisted.push(file);
    }
    // A file's last toucher writes its expected end state, absorbing carried hunks. Conflict-free plans absorb every file
    // there, also what a new order left out (a deletion moved before the creation it undoes merges as a no-op, not a
    // conflict); pausing plans leave other files alone, so a wrong hand resolution fails the top check. A pinned last
    // toucher keeps exactly its own change instead, so no earlier entry may write an end state that already holds it;
    // carries never reach past it, and the top check catches whatever its own change does not explain.
    const absorbsAll = session.plan.onConflict !== "pause";
    const finalHere = entry.pinned ? [] : [...touchers].filter(([file, list]) => {
      const hoist = hoisted.get(file);
      if (hoist) return hoist.whole && hoist.target === index;
      return (absorbsAll || carried.has(file)) && list.at(-1) === index;
    }).map(([file]) => file);
    const blocked = unresolved(finalHere);
    if (blocked.length) return await this.unresolvedPause(index, await state.write(), blocked, expected);
    const absorbed: string[] = [];
    if (finalHere.length) {
      const [now, end] = await Promise.all([state.entries(finalHere), this.trees.entriesAt(expected.tree, finalHere)]);
      const edits = new Map(finalHere.filter(file => !sameEntry(now.get(file)!, end.get(file) ?? null)).map(file => [file, end.get(file) ?? null] as const));
      absorbed.push(...edits.keys());
      state.set(edits);
    }
    return { step: { ...progress, absorbed, tree: await state.write() } };
  }

  /** A pause for files this step must write at their expected end state while removing a dropped change from them conflicts. */
  private async unresolvedPause(index: number, tree: string, files: readonly string[], expected: ExpectedTop): Promise<{ pending: Pending }> {
    const blocked = [...files].sort((left, right) => left.localeCompare(right));
    const drops = blocked.map(file => [file, expected.unresolved.get(file)!] as const);
    return {
      pending: {
        entry: index, held: false, source: 0, before: tree,
        merged: await this.trees.withEdits(tree, new Map(drops.map(([file, drop]) => [file, drop.marked]))),
        conflicts: blocked, triples: Object.fromEntries(drops.map(([file, drop]) => [file, drop.triple])),
        reason: drops.map(([file, drop]) => this.dropReason(file, drop)).join("; "),
      },
    };
  }

  /**
   * A source's own change to each file it changes within `own`. A restacked proposal's tree can differ from its recorded
   * base outside its paths too, so even the one-diff form keeps only what `own` covers: the plan placed exactly those.
   */
  private async touchesOf(source: GitHistorySource, own: readonly string[], whole: boolean): Promise<GitArcFileTouch[]> {
    const base = await this.baseTree(source.base);
    const scope = new GitArcPathSet(own);
    const changed = whole
      ? (await this.repository.listAllChangedPaths(base, source.tree)).filter(file => scope.covers(file))
      : await this.repository.listChangedPaths(base, source.tree, [...own]);
    const [before, after] = await Promise.all([this.trees.entriesAt(base, changed), this.trees.entriesAt(source.tree, changed)]);
    return changed.map(file => ({ base: before.get(file) ?? null, file, theirs: after.get(file) ?? null }));
  }

  private strategyFor(session: Session, file: string, carried: ReadonlyMap<string, "defer" | "defer-whole">) {
    return session.strategies[file] ?? carried.get(file) ?? session.plan.onConflict;
  }

  /** How a conflicting file settles at a step's source: a remembered resolution, a carry, a pause or a hoist's rewind. */
  private async settleConflict(
    session: Session, index: number, conflict: GitArcReplayConflict, carried: ReadonlyMap<string, "defer" | "defer-whole">, replay: Replay,
  ): Promise<GitArcConflictDecision> {
    const entry = session.entries[index]!;
    const { file, structural } = conflict;
    const chosen = this.strategyFor(session, file, carried);
    // A file/folder swap has no hand resolution: the current side stays and the last toucher writes the end state.
    const strategy = structural && !isHoist(chosen) ? "defer-whole" : chosen;
    // A hand resolution of this exact merge outranks any strategy: the agent wrote it for this file at this point.
    const remembered = structural ? undefined : replay.resolutions[conflict.triple];
    if (remembered && (remembered.id === null || await this.exists(remembered.id))) {
      return { settle: "edit", edit: remembered.id ? { id: remembered.id, mode: remembered.mode } : null, reused: true };
    }
    if (strategy === "pause" || entry.pinned) {
      if (structural) return { settle: "pause", reason: `pinned "${entry.title}" changes ${file}, which is a file on one side and a folder on the other; change the plan` };
      return { settle: "pause", reason: entry.pinned && strategy !== "pause" ? `pinned "${entry.title}" conflicts on ${file}; it keeps exactly its own change, so resolve it by hand` : null };
    }
    const drop = replay.expected.unresolved.get(file);
    if (drop && isHoist(strategy)) return { settle: "pause", reason: `${file} cannot hoist: ${this.dropReason(file, drop)}` };
    const target = this.carryTarget(session, replay.touchers, file, index, strategy);
    if (target.reason !== undefined) return { settle: "pause", reason: target.reason };
    if (strategy === "defer" || strategy === "defer-whole") return { settle: "carry", mode: strategy };
    return { settle: "rewind", to: target.target! };
  }

  /**
   * A hunk-level hoist, as defer run backwards from the expected top: each later toucher's own change is undone from
   * the end state, keeping whatever overlaps, so the overlapping hunks land in the first toucher and every other one
   * keeps the rest of its change. `versions` holds the file after each toucher from `target` on.
   */
  private async hoistedFile(session: Session, replay: Replay, file: string, target: number) {
    let hoisted = replay.hoists.get(file);
    if (!hoisted) {
      hoisted = (async () => {
        const sources = await this.sources(session);
        const touching = (replay.touchers.get(file) ?? []).filter(index => index >= target);
        let current = (await this.trees.entriesAt(replay.expected.tree, [file])).get(file) ?? null;
        const versions = new Map<number, GitTreeEdit>();
        let received = false;
        for (const index of [...touching].reverse()) {
          versions.set(index, current);
          if (index === target) break;
          for (const id of [...session.entries[index]!.sources ?? []].reverse()) {
            const source = sources.get(id)!;
            if (!source.paths.includes(file)) continue;
            const [before, after] = await Promise.all([
              this.trees.entriesAt(await this.baseTree(source.base), [file]), this.trees.entriesAt(source.tree, [file]),
            ]);
            const undo = { base: after.get(file) ?? null, ours: current, theirs: before.get(file) ?? null };
            const outcome = settleFile(undo);
            if (outcome === "theirs") current = undo.theirs;
            if (outcome !== "merge") continue;
            const plain = await replay.merges.mergeFiles(false, new Map([[file, undo]]));
            if (!plain.conflictedPaths.length && !plain.unsupportedConflictTypes.length) {
              current = plain.entries.get(file) ?? null;
              continue;
            }
            received = true;
            const favored = await replay.merges.mergeFiles(true, new Map([[file, undo]]));
            if (!favored.conflictedPaths.length) current = favored.entries.get(file) ?? null;
          }
        }
        return { received, versions };
      })();
      replay.hoists.set(file, hoisted);
    }
    return await hoisted;
  }

  private async exists(id: string) {
    return Boolean((await GitObjectReadSession.read(this.repository.root, [id], "info"))[0]);
  }

  // ---- scratch files ----

  private async writeScratch(pending: Pending) {
    await fs.rm(this.scratchRoot, { recursive: true, force: true });
    await fs.mkdir(this.scratchRoot, { recursive: true });
    // Self-ignoring, so no project needs an ignore rule for it.
    await fs.writeFile(path.join(path.dirname(this.scratchRoot), ".gitignore"), "*\n");
    const files = await this.repository.readTreeFiles(pending.merged, pending.conflicts);
    for (const conflict of pending.conflicts) {
      const file = files.get(conflict);
      if (!file) continue;
      const target = path.join(this.scratchRoot, ...conflict.split("/"));
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, file.bytes);
    }
  }

  // ---- operations ----

  async resolve(strategies: ReadonlyArray<{ path: string; strategy: GitArcHistoryStrategy }>, forget: readonly string[]) {
    const session = await this.require();
    const pending = session.pending;
    if (!pending) throw new Error(`Nothing is paused. Run \`${this.options.words.command} view\`.`);
    const resolutions = await this.resolutions();
    if (forget.length) {
      for (const file of forget) for (const key of Object.keys(resolutions)) if (key.startsWith(`${file}\0`)) delete resolutions[key];
      await this.writeJson(".resolutions.json", resolutions);
    }
    const touchers = await this.touchers(session);
    for (const { path: file, strategy } of strategies) {
      if (!pending.held && !pending.conflicts.includes(file)) throw new Error(`${file} is not one of the paused conflicts.`);
      if (strategy !== "pause") {
        const target = this.carryTarget(session, touchers, file, isHoist(strategy) ? 0 : pending.entry, strategy);
        if (target.reason !== undefined) throw new Error(`${file} cannot ${strategy}: ${target.reason}.`);
        // A hoist lands in an earlier step, so replay starts again from there.
        if (isHoist(strategy) && target.target! < session.steps.length) session.steps.splice(target.target!);
      }
      session.strategies[file] = strategy;
    }
    if (!pending.held) {
      const settledByStrategy = new Set(strategies.map(({ path: file }) => file));
      const marked: string[] = [];
      for (const conflict of pending.conflicts.filter(file => !settledByStrategy.has(file))) {
        const bytes = await fs.readFile(path.join(this.scratchRoot, ...conflict.split("/"))).catch((error: NodeJS.ErrnoException) => {
          if (error.code === "ENOENT") return null;
          throw error;
        });
        if (bytes && hasGitConflictMarkers(bytes.toString("utf8"))) {
          marked.push(conflict);
          continue;
        }
        const mode = (await this.repository.readTreeEntries(pending.merged, [conflict])).get(conflict)?.mode ?? "100644";
        const resolved = bytes ? await this.repository.writeTreeWithFiles(pending.merged, new Map([[conflict, { bytes, mode }]])) : null;
        const id = resolved ? (await this.repository.readTreeEntries(resolved, [conflict])).get(conflict)?.id ?? null : null;
        resolutions[pending.triples[conflict]!] = { id, mode };
      }
      if (marked.length) throw new Error(`Conflict markers remain in:\n${marked.map(file => `  ${this.scratchPath(file)}`).join("\n")}`);
      await this.writeJson(".resolutions.json", resolutions);
    }
    // The paused entry reruns from its start: remembered resolutions and strategies now settle what paused it.
    session.pending = null;
    await fs.rm(this.scratchRoot, { recursive: true, force: true });
    await this.advance(session);
  }

  async rewind(step: number) {
    const session = await this.require();
    if (!Number.isInteger(step) || step < 1 || step > session.steps.length + 1) {
      throw new Error(`Rewind to a step from 1 to ${session.steps.length + 1}.`);
    }
    session.steps.splice(step - 1);
    session.pending = {
      entry: step - 1, held: true, source: 0, before: this.startTree(session, step - 1), merged: this.startTree(session, step - 1),
      conflicts: [], triples: {}, reason: null,
    };
    await fs.rm(this.scratchRoot, { recursive: true, force: true });
    await this.write(session);
  }

  async replan(plan: GitArcHistoryPlan) {
    const session = await this.require();
    const recorded = session.steps;
    const previous = session.entries;
    await this.adoptPlan(session, plan);
    // Steps keep their records only while the entries before and at them are unchanged.
    const kept: Step[] = [];
    for (let index = 0; index < recorded.length && index < session.entries.length; index++) {
      if (digest(previous[index]) !== digest(session.entries[index])) break;
      kept.push(recorded[index]!);
    }
    session.steps = [];
    session.pending = null;
    await fs.rm(this.scratchRoot, { recursive: true, force: true });
    await this.advance(session, kept);
  }

  // ---- results ----

  private scratchPath(file: string) {
    return path.relative(this.repository.root, path.join(this.scratchRoot, ...file.split("/"))).replace(/\\/gu, "/");
  }

  requireFinished(session: Session) {
    if (session.pending || session.steps.length < session.entries.length) {
      throw new Error(`Finish the session first; \`${this.options.words.command} view\` shows where it stands.`);
    }
  }

  async build(session: GitHistoryRebuildState): Promise<GitHistoryBuiltLayer[]> {
    const layers: GitHistoryBuiltLayer[] = [];
    let previous = session.baseTree;
    let base = session.baseTree;
    session.entries.forEach((entry, index) => {
      if (!layers.length || layers.at(-1)!.title !== entry.layerTitle || session.entries[index - 1]?.layer !== entry.layer) {
        layers.push({ baseTree: base, proposals: [], title: entry.layerTitle, tree: base });
      }
      layers.at(-1)!.proposals.push({ entry: index, paths: [], tree: "" });
    });
    for (const layer of layers) {
      layer.baseTree = previous;
      for (const proposal of layer.proposals) {
        const tree = session.steps[proposal.entry]!.tree;
        const before = this.startTree(session, proposal.entry);
        proposal.paths = await this.repository.listAllChangedPaths(before, tree);
        proposal.tree = await this.repository.writeTreeWithPathsFromSource(layer.baseTree, tree, proposal.paths);
        layer.tree = tree;
      }
      previous = layer.tree;
      base = layer.tree;
    }
    return layers.map(layer => ({ ...layer, proposals: layer.proposals.filter(({ paths }) => paths.length) })).filter(({ proposals }) => proposals.length);
  }

  /**
   * Planned entries whose step changed nothing: a strategy carried all their hunks onward, or the order left nothing of
   * them. Applying would leave their sources behind with nowhere to live, so these refuse until the plan says what to do.
   */
  emptyEntries(session: Session) {
    const { unit } = this.options.words;
    return session.entries.flatMap((entry, index) => session.steps[index]?.tree !== this.startTree(session, index) ? [] : [entry.pinned
      ? `pinned "${entry.title}" (planned ${unit} ${index + 1}) rebuilds empty: its own change is already in place before it; drop it or move it`
      : `"${entry.title}" (planned ${unit} ${index + 1}) rebuilds empty: its changes were carried into later ${unit}s or are already in place; pin it to keep its own change, or drop it`]);
  }

  /**
   * The rebuilt top against the old one (`differing`) and against the expected top (`unexpected`): only dropped changes
   * may leave, and only as themselves. A file whose drop still conflicts cannot be checked, so it never counts as unexpected.
   */
  async topCheck(session: Session, layers: readonly GitHistoryBuiltLayer[]) {
    const top = layers.at(-1)?.tree ?? session.baseTree;
    const merges = new GitArcPathMerges(this.repository);
    try {
      const expected = await this.expectedTop(session, merges, await this.resolutions());
      const [differing, unexpected] = await Promise.all([
        this.repository.listAllChangedPaths(session.oldTopTree, top),
        this.repository.listAllChangedPaths(expected.tree, top),
      ]);
      return { differing, unexpected: unexpected.filter(file => !expected.unresolved.has(file)) };
    } finally {
      await merges.close();
    }
  }

  /** Every rebuilt entry's per-file totals, counted all at once. */
  async changeTotals(layers: readonly GitHistoryBuiltLayer[]) {
    const counted = await Promise.all(layers.flatMap(layer => layer.proposals.map(async proposal => (
      [proposal, await this.repository.buildChangeTotals(layer.baseTree, proposal.tree, proposal.paths)] as const
    ))));
    return new Map<GitHistoryBuiltEntry, GitArcStackedProposal["changes"]>(counted);
  }

  private carrySummary(session: Session) {
    const notes = new Map<number, string[]>();
    const note = (entry: number, text: string) => notes.set(entry, [...notes.get(entry) ?? [], text]);
    session.steps.forEach((step, index) => {
      for (const [file, mode] of Object.entries(step.carriedFrom)) note(index, `${mode === "defer" ? "carries overlapping hunks of" : "carries the rest of"} ${file} onward`);
      for (const file of step.hoisted) note(index, `takes overlapping hunks of ${file} hoisted from later ${this.options.words.unit}s`);
      for (const file of step.absorbed) note(index, `writes the final ${file}, absorbing carried changes`);
      for (const file of step.reused) note(index, `reused your resolution of ${file}`);
    });
    return notes;
  }

  /**
   * Where the session stands. `size` is the source range as the front end counts it; `refusals` adds the front end's own
   * apply refusals once the rebuild finished.
   */
  async view(
    session: Session,
    size: { proposals: number; layers: number },
    refusals: (layers: readonly GitHistoryBuiltLayer[]) => Promise<string[]>,
  ): Promise<GitArcHistoryReport> {
    const base = {
      source: size,
      rebuilt: { proposals: session.entries.length, layers: new Set(session.entries.map(({ layer }) => layer)).size },
      steps: { done: session.steps.length, total: session.entries.length },
      unplaced: session.unplaced,
      paused: null, layers: [], top: null, refusals: [], movedThreads: [], releasedClaims: [], uncommitted: [], undoable: false,
    };
    const pending = session.pending;
    if (pending) {
      const entry = session.entries[pending.entry]!;
      return {
        ...base,
        phase: pending.held ? "held" : "paused",
        paused: {
          step: pending.entry + 1, title: entry.title, merging: pending.held ? null : entry.sources?.[pending.source] ?? null,
          reason: pending.reason, files: pending.conflicts,
          scratchRoot: path.relative(this.repository.root, this.scratchRoot).replace(/\\/gu, "/"),
        },
      };
    }
    const layers = await this.build(session);
    const summary = this.carrySummary(session);
    const allTotals = await this.changeTotals(layers);
    const { differing, unexpected } = await this.topCheck(session, layers);
    return {
      ...base,
      phase: "finished",
      rebuilt: { proposals: layers.reduce((sum, layer) => sum + layer.proposals.length, 0), layers: layers.length },
      layers: layers.map(layer => ({
        title: layer.title,
        proposals: layer.proposals.map(proposal => {
          const entry = session.entries[proposal.entry]!;
          const totals = allTotals.get(proposal)!;
          return {
            number: proposal.entry + 1, title: entry.title, pinned: entry.pinned, files: proposal.paths.length,
            additions: totals.reduce((sum, { additions }) => sum + additions, 0),
            deletions: totals.reduce((sum, { deletions }) => sum + deletions, 0),
            notes: summary.get(proposal.entry) ?? [],
          };
        }),
      })),
      top: { differing, unexplained: unexpected },
      refusals: [...this.emptyEntries(session), ...await refusals(layers)],
    };
  }

  async diff(selector: string) {
    const session = await this.require();
    this.requireFinished(session);
    const layers = await this.build(session);
    const all = layers.flatMap(layer => layer.proposals.map(proposal => ({ layer, proposal })));
    const found = all.find(({ proposal }) => String(proposal.entry + 1) === selector || session.entries[proposal.entry]!.title === selector);
    if (!found) throw new Error(`No rebuilt ${this.options.words.unit} is numbered or titled ${selector}.`);
    const changes = await this.repository.buildFileChanges(found.layer.baseTree, found.proposal.tree, found.proposal.paths);
    const notes = this.carrySummary(session).get(found.proposal.entry) ?? [];
    return `${[`${found.proposal.entry + 1}. ${session.entries[found.proposal.entry]!.title}`, ...notes.map(text => `   ${text}`), ""].join("\n")}${changes.map(({ diff }) => diff).join("")}`;
  }

  /** The finished rebuild apply lands, refused while entries rebuild empty or the top differs from the expected one. */
  async finished(session: Session) {
    this.requireFinished(session);
    const empty = this.emptyEntries(session);
    if (empty.length) this.rejection(`Apply refuses:\n${empty.map(problem => `  ${problem}`).join("\n")}`);
    const layers = await this.build(session);
    const top = await this.topCheck(session, layers);
    if (top.unexpected.length) this.rejection(`Apply refuses: the rebuilt top changes ${top.unexpected.join(", ")}, which no dropped ${this.options.words.unit} explains.`);
    return { layers, top };
  }
}
