/*
 * Exports:
 * - WorkbenchTaskSliceRuns: the subagent, Git arc and lifecycle ports a slice runs through.
 * - WorkbenchTaskSliceWaitResult: how a waited-on slice ended.
 * - default WorkbenchTaskSliceController: own each task an agent sliced up to the user: record it with the provider's stop and
 *   fence the claims it holds, run it as one forwarded subagent at a time, sealed from every agent while its slice is pending
 *   (claims move to the run and stay there), and only when the user marks it done or drops it settle the run with everything it
 *   holds back to the agent, resolve it, and wake the agent waiting on it, which needs attention meanwhile.
 */
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { ProjectId, WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import {
  isWorkbenchTaskSlicePending, type WorkbenchTaskSlice, type WorkbenchTaskSliceState, type WorkbenchTaskSliceStop,
} from "workbench-shared/workbench/thread/thread-task-slice";
import type { TaskSliceCommand } from "../database/task-slice/WorkbenchTaskSliceStore";

const RUN_NAMES = ["Wren", "Moss", "Juniper", "Pip", "Fern", "Sorrel", "Briar", "Hazel", "Linden", "Rowan"];

function letterSequence(index: number) {
  let suffix = "";
  for (let value = index; ; value = Math.floor(value / 26) - 1) {
    suffix = String.fromCharCode(65 + value % 26) + suffix;
    if (value < 26) return suffix;
  }
}

function runName(taken: ReadonlySet<string>) {
  const preferred = RUN_NAMES.find(candidate => !taken.has(candidate.toLocaleLowerCase()));
  if (preferred) return preferred;
  for (let index = 0; ; index++) {
    const candidate = `Run${letterSequence(index)}`;
    if (!taken.has(candidate.toLocaleLowerCase())) return candidate;
  }
}

export interface WorkbenchTaskSliceRuns {
  /** Creates a child of `parentThreadId` running `message`; returns its thread id. */
  create(input: { parentThreadId: WorkbenchThreadId; cwd: string; profileId: string; name: string; title: string; message: string }): Promise<WorkbenchThreadId>;
  /** Names the parent's unsettled children hold. */
  unsettledNames(parentThreadId: WorkbenchThreadId, projectId: ProjectId): Promise<ReadonlySet<string>>;
  name(parentThreadId: WorkbenchThreadId, projectId: ProjectId, threadId: WorkbenchThreadId): Promise<string | null>;
  transferClaims(input: { parentThreadId: WorkbenchThreadId; cwd: string; childName: string; paths: readonly string[] }): Promise<void>;
  /** Forwards the run to the user; it stays forwarded until it settles. */
  forward(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<void>;
  /** Whether the run finished its turn (completed or stopped), and whether it completed. */
  outcome(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<"working" | "completed" | "stopped">;
  /** Settles the run with handover: its claims, stash and todos return to the parent. */
  settle(input: { parentThreadId: WorkbenchThreadId; projectId: ProjectId; cwd: string; threadId: WorkbenchThreadId }): Promise<void>;
  stop(threadId: WorkbenchThreadId): Promise<void>;
}

export interface WorkbenchTaskSliceWaitResult {
  slice: WorkbenchTaskSlice;
  /** The completing run's name, when a run completed it. */
  runName: string | null;
}

interface SliceOwner {
  threadId: WorkbenchThreadId;
  projectId: ProjectId;
  cwd: string;
}

export default class WorkbenchTaskSliceController {
  readonly #waiters = new Map<string, Set<(result: WorkbenchTaskSliceWaitResult) => void>>();

  constructor(private readonly ports: {
    store(command: TaskSliceCommand): Promise<WorkbenchTaskSlice[]>;
    /** A known top-level thread's canonical id, project and working directory; null for subagents and unknown threads. */
    owner(threadId: string): Promise<SliceOwner | null>;
    changed(threadId: WorkbenchThreadId, slices: WorkbenchTaskSlice[]): void;
    latestStop(threadId: WorkbenchThreadId): Promise<WorkbenchTaskSliceStop | null>;
    /** Which absolute paths no live claim of the thread covers. */
    uncoveredClaims(owner: SliceOwner, absolutePaths: readonly string[]): Promise<readonly string[]>;
    runs: WorkbenchTaskSliceRuns;
    /** The thread's live turn, if one is running. */
    activeTurn(threadId: WorkbenchThreadId): Promise<WorkbenchTurnId | null>;
    reportWait(projectId: ProjectId, threadId: WorkbenchThreadId, sliceId: string, turnId: WorkbenchTurnId | null): Promise<unknown>;
    now(): number;
  }) {}

  async read(threadId: WorkbenchThreadId) {
    return await this.ports.store({ kind: "read", threadId });
  }

  /** Paths each pending slice of the thread holds away from it. */
  async fencedPaths(threadId: WorkbenchThreadId): Promise<Array<{ sliceId: string; paths: string[] }>> {
    return (await this.read(threadId)).filter(isWorkbenchTaskSlicePending)
      .map(slice => ({ sliceId: slice.id, paths: slice.runThreadId ? [] : slice.claims }));
  }

  /** Which of the thread's absolute `candidates` its pending slices hold, per slice; a held folder holds what it contains. */
  async heldPaths(threadId: WorkbenchThreadId, candidates: readonly string[]): Promise<Array<{ sliceId: string; paths: string[] }>> {
    const fences = (await this.fencedPaths(threadId)).filter(({ paths }) => paths.length);
    if (!fences.length) return [];
    const owner = await this.ports.owner(threadId);
    if (!owner) return [];
    return fences.flatMap(({ sliceId, paths }) => {
      const roots = paths.map(held => comparablePath(path.resolve(owner.cwd, held)));
      const held = candidates.filter(candidate => {
        const target = comparablePath(path.resolve(candidate));
        return roots.some(root => target === root || target.startsWith(`${root}${path.sep}`));
      });
      return held.length ? [{ sliceId, paths: held }] : [];
    });
  }

  async holdsSettlement(threadId: WorkbenchThreadId) {
    return (await this.read(threadId)).some(isWorkbenchTaskSlicePending);
  }

  async create(threadId: string, input: { title: string; brief: string; claims: readonly string[] }) {
    const owner = await this.#owner(threadId);
    const claims = [...new Set(input.claims)];
    const absolute = claims.map(claim => path.resolve(owner.cwd, claim));
    const uncovered = new Set(claims.length ? await this.ports.uncoveredClaims(owner, absolute) : []);
    const unclaimed = claims.filter((_claim, index) => uncovered.has(absolute[index]!));
    if (unclaimed.length) throw new Error(`Claim every path before slicing it: ${unclaimed.join(", ")}.`);
    const doubled = (await this.heldPaths(owner.threadId, absolute)).flatMap(({ paths }) => paths);
    if (doubled.length) throw new Error(`Another pending task slice already holds ${doubled.join(", ")}.`);
    const slice = {
      id: randomUUID(), threadId: owner.threadId, title: input.title.trim(), brief: input.brief.trim(), claims,
      stop: await this.ports.latestStop(owner.threadId), createdAt: this.ports.now(),
    };
    await this.#write(owner.threadId, { kind: "create", slice });
    return slice.id;
  }

  /** Whether `threadId` runs one of the parent's pending slices: sealed from every agent until the user resolves it. */
  async sealedRun(parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId) {
    return (await this.read(parentThreadId)).some(slice => isWorkbenchTaskSlicePending(slice) && slice.runThreadId === threadId);
  }

  async start(threadId: string, sliceId: string, input: { profileId: string; brief: string }) {
    const owner = await this.#owner(threadId);
    const slice = await this.#pending(owner.threadId, sliceId);
    if (slice.runThreadId) {
      if (await this.ports.runs.outcome(owner.projectId, slice.runThreadId) === "working") {
        throw new Error("Stop the subagent running this slice before starting another.");
      }
      // A finished run hands everything back first, so the slice's claims can move to the next run.
      await this.ports.runs.settle({ parentThreadId: owner.threadId, projectId: owner.projectId, cwd: owner.cwd, threadId: slice.runThreadId });
      await this.#write(owner.threadId, { kind: "setRun", threadId: owner.threadId, sliceId, runThreadId: null });
    }
    const taken = await this.ports.runs.unsettledNames(owner.threadId, owner.projectId);
    const name = runName(taken);
    const runThreadId = await this.ports.runs.create({
      parentThreadId: owner.threadId, cwd: owner.cwd, profileId: input.profileId, name, title: slice.title,
      message: renderRunBrief(input.brief, slice.claims),
    });
    // Sealed runs refuse claim moves, and a run is sealed once recorded, so claims move first.
    if (slice.claims.length) await this.ports.runs.transferClaims({ parentThreadId: owner.threadId, cwd: owner.cwd, childName: name, paths: slice.claims });
    await this.ports.runs.forward(owner.projectId, runThreadId);
    await this.#write(owner.threadId, { kind: "setRun", threadId: owner.threadId, sliceId, runThreadId });
  }

  /** The user stops the run; it keeps its claims, still sealed, until the user resolves the slice or starts another run. */
  async stopRun(threadId: string, sliceId: string) {
    const owner = await this.#owner(threadId);
    const slice = await this.#pending(owner.threadId, sliceId);
    if (slice.runThreadId) await this.ports.runs.stop(slice.runThreadId);
  }

  /**
   * The user's last step: a run, stopped first if still working, settles with handover so everything it holds returns to
   * the parent, and the slice resolves (completed when its run completed it), waking the parent's wait.
   */
  async resolve(threadId: string, sliceId: string, outcome: "doneByUser" | "dropped") {
    const owner = await this.#owner(threadId);
    const slice = await this.#pending(owner.threadId, sliceId);
    const runThreadId = slice.runThreadId;
    if (!runThreadId) return await this.#finish(owner, sliceId, outcome, null);
    const ran = await this.ports.runs.outcome(owner.projectId, runThreadId);
    if (ran === "working") await this.ports.runs.stop(runThreadId);
    const runName = await this.ports.runs.name(owner.threadId, owner.projectId, runThreadId);
    await this.ports.runs.settle({ parentThreadId: owner.threadId, projectId: owner.projectId, cwd: owner.cwd, threadId: runThreadId });
    const completed = outcome === "doneByUser" && ran === "completed";
    await this.#finish(owner, sliceId, completed ? "completed" : outcome, completed ? runThreadId : null, completed ? runName : null);
  }

  /**
   * Until one of `sliceIds` resolves; the caller's live turn needs attention while it waits on pending slices only.
   * Slices already resolved answer at once.
   */
  async wait(threadId: string, sliceIds: readonly string[], signal: AbortSignal, waitsOnOthers: boolean): Promise<WorkbenchTaskSliceWaitResult> {
    const owner = await this.#owner(threadId);
    const slices = await this.read(owner.threadId);
    const targets = sliceIds.map(id => {
      const slice = slices.find(candidate => candidate.id === id);
      if (!slice) throw new Error(`Task slice ${id} does not belong to this thread.`);
      return slice;
    });
    const resolved = targets.find(slice => !isWorkbenchTaskSlicePending(slice));
    if (resolved) return { slice: resolved, runName: await this.#runName(owner, resolved) };
    signal.throwIfAborted();
    const settled = Promise.withResolvers<WorkbenchTaskSliceWaitResult>();
    const listeners = targets.map(slice => {
      const listener = (result: WorkbenchTaskSliceWaitResult) => settled.resolve(result);
      const set = this.#waiters.get(slice.id) ?? new Set();
      set.add(listener);
      this.#waiters.set(slice.id, set);
      return { sliceId: slice.id, listener };
    });
    const onAbort = () => settled.reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    const attention = waitsOnOthers ? null : targets[0]!.id;
    const turnId = attention ? await this.ports.activeTurn(owner.threadId) : null;
    if (attention && turnId) await this.ports.reportWait(owner.projectId, owner.threadId, attention, turnId);
    try {
      return await settled.promise;
    } finally {
      signal.removeEventListener("abort", onAbort);
      for (const { sliceId, listener } of listeners) {
        const set = this.#waiters.get(sliceId);
        set?.delete(listener);
        if (!set?.size) this.#waiters.delete(sliceId);
      }
      if (attention && turnId) await this.ports.reportWait(owner.projectId, owner.threadId, attention, null);
    }
  }

  async #finish(owner: SliceOwner, sliceId: string, state: Exclude<WorkbenchTaskSliceState, "pending">, completedByThreadId: WorkbenchThreadId | null, runName: string | null = null) {
    const slices = await this.#write(owner.threadId, { kind: "resolve", threadId: owner.threadId, sliceId, state, completedByThreadId });
    const slice = slices.find(candidate => candidate.id === sliceId);
    if (!slice) return;
    for (const listener of this.#waiters.get(sliceId) ?? []) listener({ slice, runName });
  }

  async #runName(owner: SliceOwner, slice: WorkbenchTaskSlice) {
    return slice.completedByThreadId ? await this.ports.runs.name(owner.threadId, owner.projectId, slice.completedByThreadId) : null;
  }

  async #write(threadId: WorkbenchThreadId, command: TaskSliceCommand) {
    const slices = await this.ports.store(command);
    this.ports.changed(threadId, slices);
    return slices;
  }

  async #owner(threadId: string) {
    const owner = await this.ports.owner(threadId);
    if (!owner) throw new Error("Only top-level Workbench threads can slice tasks.");
    return owner;
  }

  async #pending(threadId: WorkbenchThreadId, sliceId: string) {
    const slice = (await this.read(threadId)).find(candidate => candidate.id === sliceId);
    if (!slice) throw new Error("That task slice does not belong to this thread.");
    if (!isWorkbenchTaskSlicePending(slice)) throw new Error("That task slice is already resolved.");
    return slice;
  }
}

/** Windows paths compare case-insensitively. */
function comparablePath(value: string) {
  const normalized = path.normalize(value).replace(/[\\/]+$/u, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

function renderRunBrief(brief: string, claims: readonly string[]) {
  return [
    "The user handed you this task. It was split out of another agent's work; you own it now and report to the user.",
    claims.length ? `Your claims: ${claims.join(", ")}.` : "",
    "",
    brief,
  ].filter((line, index) => line || index === 2).join("\n");
}
