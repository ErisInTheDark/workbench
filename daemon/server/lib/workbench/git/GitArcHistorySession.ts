/*
 * Exports:
 * - default GitArcHistorySession: one thread's resumable rewrite of its own sealed stack into the shape a plan names,
 *   built in memory: each new proposal merges its sources' own changes onto the tree so far, pausing on conflicts in
 *   self-ignoring scratch files, or settling a file by deferring or hoisting its change so the top tree stays identical;
 *   remembers hand resolutions by their merge inputs; rewinds and replans keep every step whose inputs are unchanged;
 *   applies atomically through GitArcStackPublication with an exact undo until anything builds on the result. Never
 *   touches the worktree or index.
 * - GitArcHistoryOperation: the operations a session answers, each with a GitArcHistoryReport except `diff`.
 * - gitArcHistoryOperation: the operation an `arcHistory` request names.
 */
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { z } from "workbench-shared/schema";

import GitArcPathSet from "workbench-shared/workbench/git/GitArcPathSet";
import type { GitCheckpointRequest } from "workbench-shared/workbench/git/checkpoint-contracts";
import { GitArcRejectionError } from "workbench-shared/workbench/git/git-arc-rejections";
import {
  GitArcHistoryPlanSchema, GitArcHistoryStrategySchema, type GitArcHistoryPlan, type GitArcHistoryReport, type GitArcHistoryStrategy,
} from "workbench-shared/workbench/git/git-arc-history";
import type { GitArcStackedProposal } from "workbench-shared/workbench/git/git-arc-receipts";
import { normalizeThreadId, type CheckpointMetadata } from "workbench-shared/workbench/git/git-arc-storage";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import GitArcRegistry, { getGitArcLiveClaimPaths, type GitArcRegistryEntry } from "./GitArcRegistry";
import GitArcStackController, { type GitArcStackLayer } from "./GitArcStackController";
import GitArcFileReplay, { sameEntry, settleFile, type GitArcConflictDecision, type GitArcFileTouch, type GitArcReplayConflict } from "./GitArcFileReplay";
import GitArcPathMerges from "./GitArcPathMerges";
import GitArcReplayTree from "./GitArcReplayTree";
import GitArcStackPublication, { type GitArcStackPublishedProposal, type GitArcStackRetiredProposal } from "./GitArcStackPublication";
import GitCheckpointStore, { type StoredProposal } from "./GitCheckpointStore";
import GitObjectReadSession from "./GitObjectReadSession";
import GitObjectWriter from "./GitObjectWriter";
import GitTreeObjects, { type GitTreeEdit } from "./GitTreeObjects";
import type WorkbenchGitRepository from "./WorkbenchGitRepository";
import { hasGitConflictMarkers } from "./git-conflict-markers";
import { passthroughGitArcThreadIdentityResolver, type GitArcThreadIdentityResolver } from "./git-arc-thread-identity";
import GitArcStateTransaction from "./arc-state/GitArcStateTransaction";
import GitArcStateTree from "./arc-state/GitArcStateTree";
import { GIT_ARC_STATE_REF, threadStatePath } from "./arc-state/git-arc-state-paths";
import { readGitArcStateRegistryRow } from "./arc-state/git-arc-state-registry-rows";
import { gitArcStateEnabled } from "./arc-state/git-arc-state-switch";

export type GitArcHistoryOperation =
  | { operation: "start"; plan: GitArcHistoryPlan | null; from: string | null }
  | { operation: "view" }
  | { operation: "resolve"; strategies: ReadonlyArray<{ path: string; strategy: GitArcHistoryStrategy }>; forget: readonly string[] }
  | { operation: "rewind"; step: number }
  | { operation: "replan"; plan: GitArcHistoryPlan }
  | { operation: "diff"; proposal: string }
  | { operation: "apply" }
  | { operation: "undo" }
  | { operation: "end" };

/** The session operation a history request names; the request schema guarantees each operation's fields. */
export function gitArcHistoryOperation(input: Extract<GitCheckpointRequest, { action: "arcHistory" }>): GitArcHistoryOperation {
  switch (input.operation) {
    case "start": return { operation: "start", plan: input.plan ?? null, from: input.from ?? null };
    case "resolve": return { operation: "resolve", strategies: input.strategies, forget: input.forget };
    case "rewind": return { operation: "rewind", step: input.step! };
    case "replan": return { operation: "replan", plan: input.plan! };
    case "diff": return { operation: "diff", proposal: input.proposal! };
    default: return { operation: input.operation };
  }
}

const EMPTY_REPORT: Omit<GitArcHistoryReport, "phase"> = {
  source: null, rebuilt: null, steps: null, unplaced: [], paused: null, layers: [], top: null, refusals: [], movedThreads: [], releasedClaims: [], undoable: false,
};

const sha = z.string().regex(/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/u);
const EntrySchema = z.object({
  layer: z.number().int().nonnegative(),
  layerTitle: z.string(),
  title: z.string(),
  description: z.string(),
  /** Source proposal ids in merge order; null takes `paths` straight from the old top. */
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
  /** Files whose overlapping hunks later proposals hoisted into this step. */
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
  /** Why no strategy may settle these files, when a pinned proposal is in the way. */
  reason: z.string().nullable(),
}).strict();
type Pending = z.infer<typeof PendingSchema>;
const SessionSchema = z.object({
  version: z.literal(1),
  /** The owner's stack tip when the session started; apply refuses once it moved. */
  stackTip: sha,
  baseCommit: sha.nullable(),
  baseTree: sha,
  oldTop: sha,
  oldTopTree: sha,
  rangeTips: z.array(sha),
  rangeIds: z.array(z.string()),
  /** Own superseded or rescinded proposals the plan brings back as sources, each under a new id. */
  revivedIds: z.array(z.string()).default([]),
  plan: GitArcHistoryPlanSchema,
  entries: z.array(EntrySchema),
  unplaced: z.array(z.string()),
  strategies: z.record(z.string(), GitArcHistoryStrategySchema),
  steps: z.array(StepSchema),
  pending: PendingSchema.nullable(),
}).strict();
type Session = z.infer<typeof SessionSchema>;
const ResolutionsSchema = z.record(z.string(), z.object({ id: sha.nullable(), mode: z.string() }).strict());
type Resolutions = z.infer<typeof ResolutionsSchema>;
const UndoSchema = z.object({
  version: z.literal(1),
  before: sha,
  after: sha,
  /** The owner first, then every thread whose tips the apply moved. */
  threads: z.array(z.string()),
  aliases: z.array(z.string()),
  appliedTip: sha,
}).strict();
type Undo = z.infer<typeof UndoSchema>;

interface BuiltProposal {
  entry: number;
  paths: string[];
  tree: string;
}
interface BuiltLayer {
  baseTree: string;
  proposals: BuiltProposal[];
  title: string;
  tree: string;
}

interface HoistedFile {
  /** Whether undoing a later change had to keep overlapping hunks, so the first toucher holds more than its own. */
  received: boolean;
  versions: ReadonlyMap<number, GitTreeEdit>;
}

/** What one replay pass shares across its steps. */
interface Replay {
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

function rejection(message: string): never {
  throw new GitArcRejectionError({ reason: "invalidRestackTarget" }, message);
}

/** Each thread's running history operation by repository root and thread. */
const sessionQueues = new Map<string, Promise<GitArcHistoryReport | string>>();

export default class GitArcHistorySession {
  private readonly scratchRoot: string;
  private readonly trees: GitTreeObjects;
  private readonly store: GitCheckpointStore;
  private readonly identity: { threadId: string };
  /** Proposal base commits to their trees; both immutable. */
  private readonly baseTrees = new Map<string, Promise<string>>();

  constructor(
    private readonly repository: WorkbenchGitRepository,
    threadId: string,
    private readonly resolveThreadIdentity: GitArcThreadIdentityResolver = passthroughGitArcThreadIdentityResolver,
  ) {
    this.identity = { threadId };
    this.scratchRoot = path.join(repository.root, ".workbench", "arc-history", slug(threadId));
    this.trees = new GitTreeObjects(repository.root, new GitObjectWriter(repository.root));
    this.store = new GitCheckpointStore(repository);
  }

  /**
   * A report for every operation but `diff`, which answers a unified diff. Only apply and undo run under the repository
   * lease, so one thread's operations queue here instead, never interleaving on its session record.
   */
  async run(request: GitArcHistoryOperation): Promise<GitArcHistoryReport | string> {
    const key = `${this.repository.root}\0${normalizeThreadId(this.identity.threadId)}`;
    const queued = (sessionQueues.get(key) ?? Promise.resolve()).catch(() => undefined).then(async () => await this.perform(request));
    sessionQueues.set(key, queued);
    try {
      return await queued;
    } finally {
      if (sessionQueues.get(key) === queued) sessionQueues.delete(key);
    }
  }

  private async perform(request: GitArcHistoryOperation): Promise<GitArcHistoryReport | string> {
    return await GitObjectReadSession.run(async () => {
      switch (request.operation) {
        case "start": return await this.start(request.plan, request.from);
        case "view": return await this.view();
        case "resolve": return await this.resolve(request.strategies, request.forget);
        case "rewind": return await this.rewind(request.step);
        case "replan": return await this.replan(request.plan);
        case "diff": return await this.diff(request.proposal);
        case "apply": return await this.apply();
        case "undo": return await this.undo();
        case "end": return await this.end();
      }
    });
  }

  // ---- storage ----

  private async gitFile(suffix: string) {
    const gitDir = path.resolve(this.repository.root, (await this.repository.run(["rev-parse", "--git-dir"])).trim());
    return path.join(gitDir, "workbench-arc-history", `${slug(this.identity.threadId)}${suffix}`);
  }

  private async readJson<T>(suffix: string, schema: z.ZodType<T>, fallback: T, label: string): Promise<T> {
    let text: string;
    try { text = await fs.readFile(await this.gitFile(suffix), "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return fallback;
      throw error;
    }
    try { return schema.parse(JSON.parse(text)); }
    catch { throw new Error(`This thread's ${label} is unreadable. Run \`wb git arc history end\` and start again.`); }
  }

  private async writeJson(suffix: string, value: unknown) {
    const file = await this.gitFile(suffix);
    await fs.mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    await fs.writeFile(temporary, JSON.stringify(value));
    await fs.rename(temporary, file);
  }

  private async removeFile(suffix: string) {
    await fs.rm(await this.gitFile(suffix), { force: true });
  }

  private async read() {
    return await this.readJson(".json", SessionSchema.nullable(), null, "stack history session");
  }

  private async require() {
    const session = await this.read();
    if (!session) throw new Error("This thread has no stack history session. Run `wb git arc history start`.");
    return session;
  }

  private async write(session: Session) {
    await this.writeJson(".json", conformToZodSchema(SessionSchema, session, session).data);
  }

  private async resolutions() {
    return await this.readJson(".resolutions.json", ResolutionsSchema, {}, "remembered resolutions");
  }

  // ---- start and plans ----

  private async start(plan: GitArcHistoryPlan | null, from: string | null) {
    if (await this.read()) throw new Error("This thread already has a stack history session. Run `wb git arc history view`, or `end` it first.");
    const registry = new GitArcRegistry(this.repository, this.resolveThreadIdentity);
    const entry = await registry.find(this.identity);
    if (!entry?.stackTip) throw new GitArcRejectionError({ reason: "noOwnStackLayer" });
    const stack = new GitArcStackController(this.repository, this.resolveThreadIdentity);
    const chain = await stack.readChain(entry.stackTip);
    const owner = normalizeThreadId(this.identity.threadId);
    const own = (layer: GitArcStackLayer) => normalizeThreadId(layer.layer.threadId) === owner;
    const lowestOwn = chain.findIndex(own);
    if (lowestOwn < 0 || !own(chain.at(-1)!)) throw new GitArcRejectionError({ reason: "noOwnStackLayer" });
    const fromId = plan?.from ?? from;
    let startIndex = lowestOwn;
    if (fromId) {
      startIndex = chain.findIndex(layer => layer.layer.proposalIds.includes(fromId));
      if (startIndex < 0) rejection(`Proposal ${fromId} is not sealed in this thread's stack.`);
    }
    const range = chain.slice(startIndex);
    if (range.some(layer => !own(layer))) rejection("The range holds a layer this thread inherited; start above it.");
    const rangeIds = range.flatMap(({ layer }) => layer.proposalIds);
    const baseCommit = range[0]!.parent;
    const session: Session = {
      version: 1,
      stackTip: entry.stackTip,
      baseCommit,
      baseTree: await this.repository.resolveTree(baseCommit),
      oldTop: range.at(-1)!.tipCommit,
      oldTopTree: await this.repository.resolveTree(range.at(-1)!.tipCommit),
      rangeTips: range.map(({ tipCommit }) => tipCommit),
      rangeIds,
      revivedIds: [],
      plan: plan ?? this.currentShape(range),
      entries: [],
      unplaced: [],
      strategies: {},
      steps: [],
      pending: null,
    };
    await this.adoptPlan(session, session.plan);
    await this.advance(session);
    return await this.view();
  }

  /** The stack as it stands, so a session without a plan rewrites only what replan or strategies change. */
  private currentShape(range: readonly GitArcStackLayer[]): GitArcHistoryPlan {
    return {
      onConflict: "pause",
      pinned: [],
      drop: [],
      layers: range.map(({ layer }) => ({
        title: layer.title,
        proposals: layer.proposalIds.map(id => {
          const stacked = layer.proposals?.find(({ proposalId }) => proposalId === id);
          return { from: [id], title: stacked?.title ?? id, description: stacked?.description ?? "" };
        }),
      })),
    };
  }

  private async unsealedPending(entry: GitArcRegistryEntry, chain: readonly GitArcStackLayer[]) {
    const sealed = new Set(chain.flatMap(({ layer }) => layer.proposalIds));
    const ids = (entry.proposalIds ?? []).filter(id => !sealed.has(id));
    const summaries = await this.store.readProposalSummaries(this.identity.threadId, ids);
    return summaries.filter(({ status }) => status === "proposed").map(({ proposalId }) => proposalId);
  }

  private async proposals(session: Session) {
    const ids = [...session.rangeIds, ...session.revivedIds];
    return await GitObjectReadSession.memo(`arc-history-proposals:${this.repository.root}:${session.oldTop}:${session.revivedIds.join(",")}`, async () => (
      new Map(await Promise.all(ids.map(async id => [id, await this.store.readProposal(this.identity.threadId, id)] as const)))
    ));
  }

  /**
   * Plan sources outside the range that are the owner's superseded or rescinded proposals: their own change comes back,
   * which restores a proposal an earlier rewrite folded away (placed before the proposal that absorbed it, both sides
   * then made the same change, so the later one merges cleanly without it).
   */
  private async revivable(plan: GitArcHistoryPlan, range: ReadonlySet<string>) {
    const outside = [...new Set(plan.layers.flatMap(layer => layer.proposals.flatMap(({ from }) => Array.isArray(from) ? from : [])))]
      .filter(id => !range.has(id));
    const revived: string[] = [];
    for (const id of outside) {
      const proposal = await this.store.readProposal(this.identity.threadId, id).catch(() => null);
      if (proposal && (proposal.metadata.status === "superseded" || proposal.metadata.status === "rescinded")) revived.push(id);
    }
    return revived;
  }

  /** Validates `plan` against the range, listing every problem at once, and resolves it into entries. */
  private async adoptPlan(session: Session, plan: GitArcHistoryPlan) {
    const range = new Set(session.rangeIds);
    session.revivedIds = await this.revivable(plan, range);
    const revived = new Set(session.revivedIds);
    const proposals = await this.proposals(session);
    const problems: string[] = [];
    const pinned = new Set(plan.pinned);
    for (const id of plan.pinned) if (!range.has(id) && !revived.has(id)) problems.push(`${id} is not a sealed proposal in the range`);
    for (const id of plan.drop) if (!range.has(id)) problems.push(`${id} is not a sealed proposal in the range`);
    const placedWhole = new Map<string, number>();
    const placedPaths = new Map<string, Array<{ entry: number; paths: string[] }>>();
    const entries: Entry[] = [];
    let restAt: number | null = null;
    plan.layers.forEach((layer, layerIndex) => layer.proposals.forEach(proposal => {
      const index = entries.length;
      if (proposal.from === "rest") {
        if (restAt !== null) problems.push("only one proposal may take \"rest\"");
        restAt = index;
        entries.push({ layer: layerIndex, layerTitle: layer.title, title: proposal.title, description: proposal.description ?? "", sources: [], paths: null, pinned: false });
        return;
      }
      if (proposal.from === "*") {
        entries.push({ layer: layerIndex, layerTitle: layer.title, title: proposal.title, description: proposal.description ?? "", sources: null, paths: proposal.paths!, pinned: false });
        return;
      }
      const isPinned = proposal.from.some(id => pinned.has(id));
      if (isPinned && (proposal.from.length > 1 || proposal.paths)) problems.push(`pinned ${proposal.from.find(id => pinned.has(id))} must be a proposal of its own, whole`);
      for (const id of proposal.from) {
        if (revived.has(id)) {
          if (proposal.from.length > 1 || proposal.paths) problems.push(`revived ${id} must be a proposal of its own, whole`);
          if (placedWhole.has(id)) problems.push(`${id} is placed twice`);
          placedWhole.set(id, index);
          continue;
        }
        if (!range.has(id)) { problems.push(`${id} is neither a sealed proposal in the range nor an own superseded or rescinded one`); continue; }
        if (plan.drop.includes(id)) problems.push(`${id} is both placed and dropped`);
        if (proposal.paths) placedPaths.set(id, [...placedPaths.get(id) ?? [], { entry: index, paths: proposal.paths }]);
        else if (placedWhole.has(id)) problems.push(`${id} is placed twice`);
        else placedWhole.set(id, index);
      }
      const inherited = proposal.from.length === 1 && !proposal.paths ? proposals.get(proposal.from[0]!)?.metadata.description : undefined;
      entries.push({
        layer: layerIndex, layerTitle: layer.title, title: proposal.title, description: proposal.description ?? inherited ?? "",
        sources: proposal.from, paths: proposal.paths ?? null, pinned: isPinned,
      });
    }));
    const partition = new GitArcPathSet(entries.flatMap(({ sources, paths }) => sources === null ? paths! : []));
    for (const [id, parts] of placedPaths) {
      if (placedWhole.has(id)) { problems.push(`${id} is placed whole and in parts`); continue; }
      const own = proposals.get(id)!.metadata.paths.filter(file => !partition.covers(file));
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
    else if (unplaced.length) problems.push(`unplaced (add them, drop them, or add a "rest" proposal): ${unplaced.join(", ")}`);
    if (problems.length) rejection(`The plan does not fit the stack:\n${problems.map(problem => `  - ${problem}`).join("\n")}`);
    session.plan = plan;
    session.entries = entries.filter(({ sources }) => sources === null || sources.length);
    session.unplaced = restAt !== null ? unplaced : [];
  }

  // ---- replay ----

  /** Files each entry may touch, in entry order. */
  private async touchers(session: Session) {
    const proposals = await this.proposals(session);
    const partitionPaths = session.entries.flatMap(({ sources, paths }) => sources === null ? paths! : []);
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
        for (const file of proposals.get(id)!.metadata.paths) {
          if (!partition.covers(file) && (!selected || selected.covers(file))) add(file, index);
        }
      }
    });
    return touched;
  }

  /** Where a file's carried change lands, or why it cannot. */
  private carryTarget(session: Session, touchers: ReadonlyMap<string, number[]>, file: string, from: number, strategy: GitArcHistoryStrategy) {
    const list = touchers.get(file) ?? [from];
    const pinned = (index: number) => session.entries[index]!.pinned;
    if (isHoist(strategy)) {
      const target = list.find(index => !pinned(index));
      if (target === undefined) return { reason: `every proposal changing ${file} is pinned` };
      const later = list.find(index => index > target && pinned(index));
      if (later !== undefined) return { reason: `pinned "${session.entries[later]!.title}" changes ${file} after where hoisting would put it` };
      return { target };
    }
    const target = list.findLast(index => !pinned(index));
    if (target === undefined || target < from) return { reason: `no unpinned proposal from here on changes ${file}` };
    const later = list.find(index => index > target && pinned(index));
    if (later !== undefined) return { reason: `pinned "${session.entries[later]!.title}" changes ${file} after where deferring would put it` };
    return { target };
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
   * Everything a step's result depends on: its entry, the tree it starts on, what is being carried, the strategies, and
   * where every file it touches is touched elsewhere (which decides carry targets), so equal inputs build equal trees.
   */
  private stepInput(session: Session, index: number, startTree: string, carried: ReadonlyMap<string, string>, touchers: ReadonlyMap<string, number[]>) {
    const placements = [...touchers].filter(([, list]) => list.includes(index))
      .map(([file, list]) => [file, list.map(entry => [entry, session.entries[entry]!.pinned])] as const);
    return digest({
      carried: [...carried].sort(), entry: session.entries[index], onConflict: session.plan.onConflict, placements,
      startTree, strategies: Object.entries(session.strategies).sort(), top: session.oldTopTree,
    });
  }

  private startTree(session: Session, index: number) {
    return index ? session.steps[index - 1]!.tree : session.baseTree;
  }

  /** Builds entries until one pauses or all are done, reusing recorded steps whose inputs match, saving either way. */
  private async advance(session: Session, recorded: readonly Step[] = []) {
    const touchers = await this.touchers(session);
    const resolutions = await this.resolutions();
    const merges = new GitArcPathMerges(this.repository);
    const hoists = new Map<string, Promise<HoistedFile>>();
    const replay: Replay = { hoists, merges, resolutions, touchers };
    try {
      while (!session.pending && session.steps.length < session.entries.length) {
        const index = session.steps.length;
        const startTree = this.startTree(session, index);
        const carried = this.carried(session, index);
        const input = this.stepInput(session, index, startTree, carried, touchers);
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
   * Where each hoisted file's change starts: its first unpinned toucher. A hoist a replan's pins now refuse is left out,
   * so the file replays normally and its conflict pauses with the reason.
   */
  private hoistTargets(session: Session, touchers: ReadonlyMap<string, number[]>) {
    return new Map(Object.entries(session.strategies).filter(([, strategy]) => isHoist(strategy)).flatMap(([file, strategy]) => {
      const { target } = this.carryTarget(session, touchers, file, 0, strategy);
      return target === undefined ? [] : [[file, { target, whole: strategy === "hoist-whole" }] as const];
    }));
  }

  private async proposalBase(proposal: StoredProposal) {
    const commit = proposal.metadata.baseCommit;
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
    const { merges, touchers } = replay;
    const entry = session.entries[index]!;
    const progress: Omit<Step, "input" | "tree" | "absorbed"> = { carriedFrom: {}, hoisted: [], reused: [] };
    let state = new GitArcReplayTree(this.trees, startTree);
    const proposals = await this.proposals(session);
    const partition = new GitArcPathSet(session.entries.flatMap(({ sources, paths }) => sources === null ? paths! : []));
    const hoisted = this.hoistTargets(session, touchers);
    // A whole-file carry, or a hoist from its target on, owns its file; partitions own theirs everywhere.
    const skipped = (file: string) => partition.covers(file)
      || carried.get(file) === "defer-whole"
      || (hoisted.get(file)?.target ?? Infinity) <= index;
    if (entry.sources === null) {
      state = new GitArcReplayTree(this.trees, await this.repository.writeTreeWithPathsFromSource(startTree, session.oldTopTree, entry.paths!));
    } else {
      const selected = entry.paths ? new GitArcPathSet(entry.paths) : null;
      const sources = await Promise.all(entry.sources.map(async id => {
        const proposal = proposals.get(id)!;
        const own = proposal.metadata.paths.filter(file => (!selected || selected.covers(file)) && !skipped(file));
        return own.length ? await this.touchesOf(proposal, own, own.length === proposal.metadata.paths.length) : [];
      }));
      const files = [...new Set(sources.flat().map(({ file }) => file))];
      const outcome = await new GitArcFileReplay(state, merges, async conflict => await this.settleConflict(session, index, conflict, carried, replay))
        .run(sources, await state.mayCollide(files));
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
    // A file's last toucher writes its final content, absorbing carried hunks. Conflict-free plans absorb every file
    // there, also what a new order left out (a deletion moved before the creation it undoes merges as a no-op, not a
    // conflict); pausing plans leave other files alone, so a wrong hand resolution fails the top check. A pinned last
    // toucher keeps exactly its own change instead, so no earlier proposal may write an end state that already holds
    // it; carries never reach past it, and the top check catches whatever its own change does not explain.
    const absorbsAll = session.plan.onConflict !== "pause";
    const finalHere = entry.pinned ? [] : [...touchers].filter(([file, list]) => {
      const hoist = hoisted.get(file);
      if (hoist) return hoist.whole && hoist.target === index;
      return (absorbsAll || carried.has(file)) && list.at(-1) === index;
    }).map(([file]) => file);
    const absorbed: string[] = [];
    if (finalHere.length) {
      const [now, end] = await Promise.all([state.entries(finalHere), this.trees.entriesAt(session.oldTopTree, finalHere)]);
      const edits = new Map(finalHere.filter(file => !sameEntry(now.get(file)!, end.get(file) ?? null)).map(file => [file, end.get(file) ?? null] as const));
      absorbed.push(...edits.keys());
      state.set(edits);
    }
    return { step: { ...progress, absorbed, tree: await state.write() } };
  }

  /**
   * A source's own change to each file it changes within `own`. A restacked proposal's tree can differ from its recorded
   * base outside its paths too, so even the one-diff form keeps only what `own` covers: the plan placed exactly those.
   */
  private async touchesOf(proposal: StoredProposal, own: readonly string[], whole: boolean): Promise<GitArcFileTouch[]> {
    const base = await this.proposalBase(proposal);
    const scope = new GitArcPathSet(own);
    const changed = whole
      ? (await this.repository.listAllChangedPaths(base, proposal.tree)).filter(file => scope.covers(file))
      : await this.repository.listChangedPaths(base, proposal.tree, [...own]);
    const [before, after] = await Promise.all([this.trees.entriesAt(base, changed), this.trees.entriesAt(proposal.tree, changed)]);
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
    const target = this.carryTarget(session, replay.touchers, file, index, strategy);
    if (target.reason !== undefined) return { settle: "pause", reason: target.reason };
    if (strategy === "defer" || strategy === "defer-whole") return { settle: "carry", mode: strategy };
    return { settle: "rewind", to: target.target! };
  }

  /**
   * A hunk-level hoist, as defer run backwards from the old top: each later toucher's own change is undone from the end
   * state, keeping whatever overlaps, so the overlapping hunks land in the first toucher and every other one keeps the
   * rest of its change. `versions` holds the file after each toucher from `target` on.
   */
  private async hoistedFile(session: Session, replay: Replay, file: string, target: number) {
    let hoisted = replay.hoists.get(file);
    if (!hoisted) {
      hoisted = (async () => {
        const proposals = await this.proposals(session);
        const touching = (replay.touchers.get(file) ?? []).filter(index => index >= target);
        let current = (await this.trees.entriesAt(session.oldTopTree, [file])).get(file) ?? null;
        const versions = new Map<number, GitTreeEdit>();
        let received = false;
        for (const index of [...touching].reverse()) {
          versions.set(index, current);
          if (index === target) break;
          for (const id of [...session.entries[index]!.sources ?? []].reverse()) {
            const proposal = proposals.get(id)!;
            if (!proposal.metadata.paths.includes(file)) continue;
            const [before, after] = await Promise.all([
              this.trees.entriesAt(await this.proposalBase(proposal), [file]), this.trees.entriesAt(proposal.tree, [file]),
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

  private scratchPath(file: string) {
    return path.relative(this.repository.root, path.join(this.scratchRoot, ...file.split("/"))).replace(/\\/gu, "/");
  }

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

  private async resolve(strategies: ReadonlyArray<{ path: string; strategy: GitArcHistoryStrategy }>, forget: readonly string[]) {
    const session = await this.require();
    const pending = session.pending;
    if (!pending) throw new Error("Nothing is paused. Run `wb git arc history view`.");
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
    return await this.view();
  }

  private async rewind(step: number) {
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
    return await this.view();
  }

  private async replan(plan: GitArcHistoryPlan) {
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
    return await this.view();
  }

  private async end(): Promise<GitArcHistoryReport> {
    await this.removeFile(".json");
    await fs.rm(this.scratchRoot, { recursive: true, force: true });
    return { ...EMPTY_REPORT, phase: "ended" };
  }

  // ---- results ----

  private async build(session: Session): Promise<BuiltLayer[]> {
    const layers: BuiltLayer[] = [];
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

  private overlaps(layers: readonly BuiltLayer[], session: Session) {
    const problems: string[] = [];
    for (const layer of layers) {
      const owners = new Map<string, number>();
      for (const { entry, paths } of layer.proposals) {
        for (const file of paths) {
          const other = owners.get(file);
          if (other !== undefined) problems.push(`"${session.entries[other]!.title}" and "${session.entries[entry]!.title}" both change ${file} in layer "${layer.title}"`);
          else owners.set(file, entry);
        }
      }
    }
    return problems;
  }

  /**
   * Planned proposals whose step changed nothing: a strategy carried all their hunks onward, or the order left nothing
   * of them. Applying would leave their sources behind with no layer to live in, so these refuse until the plan says
   * what to do with them.
   */
  private emptyProposals(session: Session) {
    return session.entries.flatMap((entry, index) => session.steps[index]?.tree !== this.startTree(session, index) ? [] : [entry.pinned
      ? `pinned "${entry.title}" (planned proposal ${index + 1}) rebuilds empty: its own change is already in place before it; drop it or move it`
      : `"${entry.title}" (planned proposal ${index + 1}) rebuilds empty: its changes were carried into later proposals or are already in place; pin it to keep its own change, or drop it`]);
  }

  private async view(): Promise<GitArcHistoryReport> {
    const session = await this.require();
    const base = {
      ...EMPTY_REPORT,
      source: { proposals: session.rangeIds.length, layers: session.rangeTips.length },
      rebuilt: { proposals: session.entries.length, layers: new Set(session.entries.map(({ layer }) => layer)).size },
      steps: { done: session.steps.length, total: session.entries.length },
      unplaced: session.unplaced,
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
    const blocked = await this.foreignBlockers(session, layers).catch((error: unknown) => error instanceof Error ? error.message : String(error));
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
      refusals: [
        ...this.emptyProposals(session),
        ...this.overlaps(layers, session).map(problem => `${problem}; move them to separate layers or merge them`),
        ...blocked ? [blocked] : [],
      ],
    };
  }

  /** Every rebuilt proposal's per-file totals, counted all at once. */
  private async changeTotals(layers: readonly BuiltLayer[]) {
    const counted = await Promise.all(layers.flatMap(layer => layer.proposals.map(async proposal => (
      [proposal, await this.repository.buildChangeTotals(layer.baseTree, proposal.tree, proposal.paths)] as const
    ))));
    return new Map<BuiltProposal, GitArcStackedProposal["changes"]>(counted);
  }

  /** The rebuilt top against the old one: only files a dropped proposal changed may differ. */
  private async topCheck(session: Session, layers: readonly BuiltLayer[]) {
    const top = layers.at(-1)?.tree ?? session.baseTree;
    const differing = await this.repository.listAllChangedPaths(session.oldTopTree, top);
    const proposals = await this.proposals(session);
    const dropped = new GitArcPathSet(session.plan.drop.flatMap(id => proposals.get(id)!.metadata.paths));
    return { differing, unexpected: differing.filter(file => !dropped.covers(file)) };
  }

  private carrySummary(session: Session) {
    const notes = new Map<number, string[]>();
    const note = (entry: number, text: string) => notes.set(entry, [...notes.get(entry) ?? [], text]);
    session.steps.forEach((step, index) => {
      for (const [file, mode] of Object.entries(step.carriedFrom)) note(index, `${mode === "defer" ? "carries overlapping hunks of" : "carries the rest of"} ${file} onward`);
      for (const file of step.hoisted) note(index, `takes overlapping hunks of ${file} hoisted from later proposals`);
      for (const file of step.absorbed) note(index, `writes the final ${file}, absorbing carried changes`);
      for (const file of step.reused) note(index, `reused your resolution of ${file}`);
    });
    return notes;
  }

  private async diff(selector: string) {
    const session = await this.require();
    if (session.pending || session.steps.length < session.entries.length) throw new Error("Finish the session first; `wb git arc history view` shows where it stands.");
    const layers = await this.build(session);
    const all = layers.flatMap(layer => layer.proposals.map(proposal => ({ layer, proposal })));
    const found = all.find(({ proposal }) => String(proposal.entry + 1) === selector || session.entries[proposal.entry]!.title === selector);
    if (!found) throw new Error(`No rebuilt proposal is numbered or titled ${selector}.`);
    const changes = await this.repository.buildFileChanges(found.layer.baseTree, found.proposal.tree, found.proposal.paths);
    const notes = this.carrySummary(session).get(found.proposal.entry) ?? [];
    return `${[`${found.proposal.entry + 1}. ${session.entries[found.proposal.entry]!.title}`, ...notes.map(text => `   ${text}`), ""].join("\n")}${changes.map(({ diff }) => diff).join("")}`;
  }

  /** Other threads built on a layer inside the range, or holding files the rewrite changes. */
  private async foreignBlockers(session: Session, layers: readonly BuiltLayer[]) {
    const registry = new GitArcRegistry(this.repository, this.resolveThreadIdentity);
    const inner = new Set(session.rangeTips.slice(0, -1));
    const owner = normalizeThreadId(this.identity.threadId);
    const onInner = (await registry.list()).filter(row => normalizeThreadId(row.threadId) !== owner && row.stackTip && inner.has(row.stackTip));
    if (onInner.length) return `Threads build on a layer inside the range, so apply would strand them: ${onInner.map(({ threadId }) => threadId).join(", ")}.`;
    if (!layers.length) return null;
    // Threads on the old top move to the new one, so the files they hold must read the same in its tree.
    await new GitArcStackController(this.repository, this.resolveThreadIdentity)
      .requireForeignPathsUnchanged(this.identity, new Map([[session.oldTop, layers.at(-1)!.tree]]));
    return null;
  }

  private async apply(): Promise<GitArcHistoryReport> {
    const session = await this.require();
    if (session.pending || session.steps.length < session.entries.length) throw new Error("Finish the session first; `wb git arc history view` shows where it stands.");
    const registry = new GitArcRegistry(this.repository, this.resolveThreadIdentity);
    const entry = await registry.find(this.identity);
    if (!entry || entry.stackTip !== session.stackTip) {
      throw new GitArcRejectionError({ reason: "invalidRestackTarget" }, "The stack moved since this session started; `end` it and start again.");
    }
    const empty = this.emptyProposals(session);
    if (empty.length) rejection(`Apply refuses:\n${empty.map(problem => `  ${problem}`).join("\n")}`);
    const layers = await this.build(session);
    const overlaps = this.overlaps(layers, session);
    if (overlaps.length) rejection(`Apply refuses until these move to separate layers or merge:\n${overlaps.map(problem => `  ${problem}`).join("\n")}`);
    const { unexpected } = await this.topCheck(session, layers);
    if (unexpected.length) rejection(`Apply refuses: the rebuilt top changes ${unexpected.join(", ")}, which no dropped proposal explains.`);
    const blocked = await this.foreignBlockers(session, layers);
    if (blocked) throw new GitArcRejectionError({ reason: "stackLayerInUse" }, blocked);
    const proposals = await this.proposals(session);
    const owner = normalizeThreadId(this.identity.threadId);
    const moved = (await registry.list()).filter(row => normalizeThreadId(row.threadId) !== owner && row.stackTip === session.oldTop).map(({ threadId }) => threadId);
    const stateBefore = gitArcStateEnabled() ? await this.repository.readRef(GIT_ARC_STATE_REF) : null;

    // Layers in order, each on the one below; proposals carry their layer's parent as base.
    const layerUpdates = [];
    const tips = new Set<string>();
    const rebuilt: GitArcStackPublishedProposal[] = [];
    const idOfEntry = new Map<number, string>();
    const superseding = new Map<string, string>();
    const touched = new Set<string>();
    let parent = session.baseCommit;
    const sealedAt = new Date().toISOString();
    const allTotals = await this.changeTotals(layers);
    for (const layer of layers) {
      const stacked: GitArcStackedProposal[] = [];
      const planned: Array<{ id: string; keep: boolean; proposal: BuiltProposal; template: StoredProposal }> = [];
      for (const proposal of layer.proposals) {
        const planEntry = session.entries[proposal.entry]!;
        const sources = planEntry.sources ?? [];
        const template = proposals.get(sources[0] ?? session.rangeIds[0]!)!;
        const keep = sources.length === 1 && !planEntry.paths && !session.revivedIds.includes(sources[0]!) && template.metadata.title === planEntry.title
          && template.metadata.description === planEntry.description && !superseding.has(sources[0]!);
        const id = keep ? template.metadata.proposalId : randomUUID();
        idOfEntry.set(proposal.entry, id);
        for (const source of sources) if (!superseding.has(source)) superseding.set(source, id);
        planned.push({ id, keep, proposal, template });
        stacked.push({ changes: allTotals.get(proposal)!, description: planEntry.description, proposalId: id, title: planEntry.title });
      }
      const metadata: CheckpointMetadata = {
        amendedFrom: null,
        kind: "stack",
        scopePaths: [...new Set(layer.proposals.flatMap(({ paths }) => paths))].sort(),
        stackLayer: { layerId: randomUUID(), proposalIds: stacked.map(({ proposalId }) => proposalId), proposals: stacked, sealedAt, threadId: entry.threadId, title: layer.title },
        version: 3,
      };
      const prepared = await this.store.prepareCheckpoint(this.identity.threadId, layer.tree, parent, metadata);
      layerUpdates.push(prepared.update);
      tips.add(prepared.checkpointCommit);
      for (const { id, keep, proposal, template } of planned) {
        const planEntry = session.entries[proposal.entry]!;
        const first = superseding.get(planEntry.sources?.[0] ?? "") === id && (planEntry.sources?.length ?? 0) > 0;
        rebuilt.push({
          base: parent, livePaths: proposal.paths, newId: keep ? null : id, paths: proposal.paths, proposal: template, tree: proposal.tree,
          message: { description: planEntry.description, title: planEntry.title },
          supersedesOriginal: first,
        });
        touched.add(template.metadata.proposalId);
      }
      parent = prepared.checkpointCommit;
    }
    const newTop = parent;
    const rebuiltCount = rebuilt.length;
    // Unsealed pending proposals stay above the stack, rebased onto the new top: they change only their own paths.
    const chain = await new GitArcStackController(this.repository, this.resolveThreadIdentity).readChain(entry.stackTip);
    const topTree = layers.at(-1)?.tree ?? session.baseTree;
    const { differing } = await this.topCheck(session, layers);
    const changedBelow = new GitArcPathSet(differing);
    for (const id of await this.unsealedPending(entry, chain)) {
      const proposal = await this.store.readProposal(this.identity.threadId, id);
      if (proposal.metadata.messageOnly) continue;
      const touchedBelow = proposal.metadata.paths.filter(file => changedBelow.overlaps(file));
      if (touchedBelow.length) rejection(`Pending proposal ${id} changes ${touchedBelow.join(", ")}, which the dropped work changes beneath it; stack, drop or rescind it first.`);
      rebuilt.push({
        base: newTop, livePaths: proposal.metadata.livePaths, newId: null, paths: proposal.metadata.paths, proposal,
        tree: await this.repository.writeTreeWithPathsFromSource(topTree, proposal.tree, proposal.metadata.paths),
      });
      touched.add(id);
    }
    const keptIds = new Set(rebuilt.filter(({ newId }) => !newId).map(({ proposal }) => proposal.metadata.proposalId));
    const supersededByTemplate = new Set(rebuilt.filter(({ newId, supersedesOriginal }) => newId && supersedesOriginal !== false).map(({ proposal }) => proposal.metadata.proposalId));
    const retired: GitArcStackRetiredProposal[] = [
      ...session.plan.drop.map(id => ({ proposal: proposals.get(id)!, status: "rescinded" as const })),
      ...[...superseding].filter(([source]) => !keptIds.has(source) && !supersededByTemplate.has(source))
        .map(([source, by]) => ({ proposal: proposals.get(source)!, status: "superseded" as const, supersededByProposalId: by })),
    ];
    const tipRefs = await this.store.checkpointRefsFor(this.identity.threadId, session.rangeTips);
    const layerDeletes = session.rangeTips.map(tip => {
      const ref = tipRefs.get(tip);
      if (!ref) throw new Error(`The stack layer ${tip} is no longer in this thread's checkpoint timeline; \`end\` the session and start again.`);
      return { oldValue: tip, ref };
    });
    const mapIds = (ids: readonly string[]) => [...new Set(ids.flatMap(id => session.plan.drop.includes(id) ? [] : [superseding.get(id) ?? id]))];
    const proposalIds = mapIds(entry.proposalIds ?? []);
    for (const id of idOfEntry.values()) if (!proposalIds.includes(id)) proposalIds.push(id);
    const dropped = session.plan.drop.flatMap(id => proposals.get(id)!.metadata.paths);
    const guards = new GitArcPathSet(getGitArcLiveClaimPaths(entry));
    const releasedClaims = [...new Set(dropped)].filter(file => guards.covers(file)).sort();
    const { applied, commits } = await new GitArcStackPublication(this.repository, this.resolveThreadIdentity).publish({
      entry,
      identity: this.identity,
      layers: {
        commits: new Map([[session.oldTop, newTop!]]),
        deletes: layerDeletes,
        replacedRefs: [...layerDeletes.map(({ ref }) => ref), ...layerUpdates.map(({ ref }) => ref)],
        tips,
        updates: layerUpdates,
      },
      mapProposalIds: mapIds,
      proposalIds,
      rebuilt,
      releasedClaims,
      retired,
      stackTip: newTop,
      touched,
    });
    const stateAfter = applied.find(({ ref }) => ref === GIT_ARC_STATE_REF)?.newValue ?? null;
    if (stateBefore && stateAfter) {
      await this.writeJson(".undo.json", {
        version: 1, before: stateBefore, after: stateAfter, threads: [this.identity.threadId, ...moved], aliases: [...commits.keys()], appliedTip: newTop!,
      } satisfies Undo);
    } else await this.removeFile(".undo.json");
    await this.removeFile(".json");
    await fs.rm(this.scratchRoot, { recursive: true, force: true });
    return {
      ...EMPTY_REPORT,
      phase: "applied",
      source: { proposals: session.rangeIds.length, layers: session.rangeTips.length },
      rebuilt: { proposals: rebuiltCount, layers: layers.length },
      movedThreads: moved,
      releasedClaims,
      undoable: Boolean(stateBefore && stateAfter),
    };
  }

  private async undo(): Promise<GitArcHistoryReport> {
    const undo = await this.readJson(".undo.json", UndoSchema.nullable(), null, "undo point");
    if (!undo) throw new Error("This thread has no stack history apply to undo.");
    if (!gitArcStateEnabled()) throw new Error("Undo needs Git arc state storage.");
    const transaction = await GitArcStateTransaction.forOperation(this.repository);
    const current = transaction.view;
    const treeOf = async (commit: string) => {
      const [tree] = await GitObjectReadSession.read(this.repository.root, [`${commit}^{tree}`], "info");
      if (!tree) throw new Error("The undo point expired: its recorded state is gone.");
      return new GitArcStateTree(this.repository.root, commit, tree.objectId);
    };
    const [before, after] = await Promise.all([treeOf(undo.before), treeOf(undo.after)]);
    const changed: string[] = [];
    for (const threadId of undo.threads) {
      const [now, then] = await Promise.all([current.node(threadStatePath(threadId)), after.node(threadStatePath(threadId))]);
      if (now?.id !== then?.id) changed.push(threadId);
    }
    if (changed.length) {
      throw new GitArcRejectionError({ reason: "stackLayerInUse" }, `Undo refuses: these threads changed since the apply: ${changed.join(", ")}.`);
    }
    for (const threadId of undo.threads) {
      if (!await readGitArcStateRegistryRow(before, threadId) && !await readGitArcStateRegistryRow(after, threadId)) continue;
      await transaction.restoreThread(threadId, before);
    }
    if (undo.aliases.length) {
      await transaction.setAliases(new Map(await Promise.all(undo.aliases.map(async alias => [alias, await before.alias(alias)] as const))));
    }
    const update = await transaction.commit("arc history undo");
    if (update) await this.repository.updateRefs([update]);
    await this.removeFile(".undo.json");
    return { ...EMPTY_REPORT, phase: "undone", movedThreads: undo.threads.slice(1) };
  }
}
