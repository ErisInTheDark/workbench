/*
 * Exports:
 * - WorkbenchArcTreeView: a chosen view, a thread's, a commit's or the base view.
 * - WorkbenchArcTreeOptions: cwd, chosen view, how much own work to include, environment, fetch, cancellation and warning boundaries for loading.
 * - WorkbenchArcTreeViewsOptions/WorkbenchArcTreeViewEntry: listing selectable thread views: claim holders and every unsettled thread.
 * - WorkbenchArcTreeRepository: one repository's daemon view: HEAD, other threads' held paths and the baseline holding their bytes.
 * - WorkbenchArcTreeNodeEnvironmentOptions: base environment and manifest parent directory for Node children.
 * - default WorkbenchArcTree: the worktree as the calling agent thread (or a chosen view) builds it, readable in process
 *   and by Node children, naming the paths other threads hold, taking in paths other threads claim after it loads; the plain filesystem outside agent threads
 *   without a chosen view, or when the daemon view fails.
 */
/**
 * A thread's view by id (as `views()` lists them); a commit's by any commit-ish `ref`, holding every path where the
 * worktree differs from it (ignored files stay on disk, nested worktrees read from disk); or `"base"`: every thread's
 * live claims held back at plain HEAD, or with a non-live `include` at what it shows in each thread's own view.
 */
export type WorkbenchArcTreeView = { threadId: string } | { ref: string } | "base";

export interface WorkbenchArcTreeOptions {
  /** Directory whose repositories to view; relative reads resolve from it. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Load this view instead of the calling agent thread's own; works outside agent threads. */
  view?: WorkbenchArcTreeView;
  /**
   * How much of the viewing thread's own work to include. `"live"` (default) reads it from disk; `"proposed"` holds its
   * claims at its sealed layers plus its unsealed pending proposals as they left them, the work it has up for review;
   * `"sealed"` at its top sealed layer apart from unclaimed dirt, for gates and matched "before" builds. The base view
   * applies it to every thread; anything but `"live"` rejects with a ref view.
   */
  include?: "live" | "proposed" | "sealed";
  /** Agent identity and data root come from here. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  /** Aborting stops the daemon request and Git reads, and rejects instead of falling back. */
  signal?: AbortSignal;
  /** Fallback and dropped-entry notices. Silent by default. */
  warn?: (message: string) => void;
}

export interface WorkbenchArcTreeViewsOptions {
  /** Directory whose repositories to list views for. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Data root comes from here; agent identity is ignored. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
}

/** A thread holding live claims, or any unsettled thread of the folder, arc or not; its id selects its own view. */
export interface WorkbenchArcTreeViewEntry {
  threadId: string;
  title: string | null;
  /** Its arc's intent name; null without an arc. */
  intent: string | null;
  /** Files its claims hold back from every other view; 0 between arcs. */
  heldPaths: number;
  /** A subagent's parent thread, which may itself be unlisted; null for top-level threads. */
  parentThreadId: string | null;
}

export interface WorkbenchArcTreeRepository {
  /** Absolute repository root. */
  root: string;
  head: string | null;
  /** Git tree holding each held path as the caller builds it; other paths may differ from that build. */
  baseline: string;
  /** Repository-relative paths each other thread holds; a ref view's single entry has a null thread. */
  held: ReadonlyArray<{ threadId: string | null; paths: readonly string[] }>;
}

export interface WorkbenchArcTreeNodeEnvironmentOptions {
  /** `NODE_OPTIONS` is appended to, not replaced. Defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Directory holding manifests, relative to `cwd`. Defaults to `node_modules/.cache/wb-arc-tree`. Only the first call's value applies. */
  directory?: string;
}

export default class WorkbenchArcTree implements AsyncDisposable {
  private constructor();
  /**
   * Outside agent threads without a `view`, the plain filesystem without asking the daemon. A daemon or Git failure warns and also
   * yields the plain filesystem, so callers still run, visibly against the live worktree. Never rejects for
   * unavailability; only `signal` aborts, an unknown `include` and a non-live `include` with a ref view reject.
   */
  static load(options?: WorkbenchArcTreeOptions): Promise<WorkbenchArcTree>;
  /** Claim holders, then every unsettled thread, for picking a `view`; works outside agent threads. Rejects when the daemon cannot answer. */
  static views(options?: WorkbenchArcTreeViewsOptions): Promise<WorkbenchArcTreeViewEntry[]>;
  /** A tree holding `files` (paths relative to `cwd`; null where the tree lacks them) without asking the daemon. */
  static fromFiles(cwd: string, files: ReadonlyMap<string, Buffer | null>, repositories?: readonly WorkbenchArcTreeRepository[]): WorkbenchArcTree;

  readonly source: "arc" | "filesystem";
  readonly cwd: string;
  /**
   * Absolute held paths mapped to arc tree bytes, or null where the arc tree lacks them. Unlisted paths read from disk.
   * Grows as reads or `syncClaims` take in paths other threads claimed after the load.
   */
  readonly files: ReadonlyMap<string, Buffer | null>;
  readonly repositories: readonly WorkbenchArcTreeRepository[];
  readonly isEmpty: boolean;

  /**
   * Held bytes, ENOENT where the arc tree lacks the path, otherwise disk; a path another thread claimed since the load
   * reads as held. Throws EIO when the daemon cannot say which paths were claimed or what they held.
   */
  readFile(path: string): Promise<Buffer>;
  readFile(path: string, encoding: BufferEncoding): Promise<string>;
  exists(path: string): boolean;
  /** Whether another thread holds the path in this view, counting claims since the load; builds leave such paths unwatched. */
  holds(path: string): boolean;
  /** Takes in paths other threads claimed since the last check, at the loaded baseline; true when `files` grew. */
  syncClaims(): boolean;
  /**
   * Variables to merge into a Node child's environment so it and its Node descendants read this tree, including held
   * files another thread deleted on disk, which still read, resolve and load as modules, and paths other threads claim
   * later. Empty when nothing is held and no later claim could be noticed. Names a content-addressed manifest holding only bytes that differed from disk, written once per
   * view and reused by later runs; children use a held path's disk bytes only while they still hash to the baseline.
   */
  nodeEnvironment(options?: WorkbenchArcTreeNodeEnvironmentOptions): Promise<Record<string, string>>;
  /** Manifests are shared across runs holding the same view and pruned once unused, so disposal leaves them. */
  dispose(): Promise<void>;
  [Symbol.asyncDispose](): Promise<void>;
}
