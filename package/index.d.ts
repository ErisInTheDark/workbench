/*
 * Exports:
 * - WorkbenchConfigOptions: dotenv mapping, missing-value policies, store wait, cancellation and warning hooks.
 * - WorkbenchConfigOutput: mapped values after store replacement and policy checks, with the first file read error.
 * - WorkbenchConfigLookupFailure: one failed store reference behind a missing name.
 * - WorkbenchConfigError: rejection for missing required names; `retryable` marks temporarily unavailable stores.
 * - config: load and map dotenv values; resolve stores and check required names before environment writes.
 * - WorkbenchArcTree/WorkbenchArcTreeOptions/WorkbenchArcTreeRepository/WorkbenchArcTreeNodeEnvironmentOptions/WorkbenchArcTreeView/
 *   WorkbenchArcTreeViewsOptions/WorkbenchArcTreeViewEntry: arc tree types.
 * - arcTree: the worktree as the calling agent thread (or a chosen view) builds it, or the plain filesystem outside agent threads.
 * - arcTreeViews: claim holders and every unsettled thread, whose views `arcTree` can load by `view`, from any process.
 */
import type WorkbenchArcTree from "./WorkbenchArcTree.mjs";
import type { WorkbenchArcTreeOptions, WorkbenchArcTreeViewEntry, WorkbenchArcTreeViewsOptions } from "./WorkbenchArcTree.mjs";

export type { WorkbenchArcTree };
export type {
  WorkbenchArcTreeNodeEnvironmentOptions, WorkbenchArcTreeOptions, WorkbenchArcTreeRepository,
  WorkbenchArcTreeView, WorkbenchArcTreeViewEntry, WorkbenchArcTreeViewsOptions,
} from "./WorkbenchArcTree.mjs";
export type WorkbenchConfigOptions = {
  /** One file or several; earlier files win unless `override` is set. Defaults to `.env`. */
  path?: string | readonly string[];
  encoding?: BufferEncoding;
  /** Replace variables already present in `processEnv`, as dotenv does. */
  override?: boolean;
  processEnv?: Record<string, string | undefined>;
  /** Map merged parsed values before store resolution and policy checks. Rejection prevents environment writes. */
  map?: (env: Record<string, string>) => Record<string, string> | Promise<Record<string, string>>;
  /** Aborting kills running store commands and rejects. */
  signal?: AbortSignal;
  /** Opt into bounded lookup warnings, grouped by failure, carrying each command's stderr but never its stdout. Silent by default. */
  warn?: (message: string) => void;
  /**
   * Keep retrying store lookups that exit 75 (EX_TEMPFAIL: store temporarily unavailable, such as `wb store get` before
   * Workbench is running) about once a second for roughly this many milliseconds. Other failures never wait. Defaults to 0.
   */
  storeWaitMs?: number;
} & ({
  /** Only these names are required; all other dotenv variables are optional. Empty values count as supplied. */
  required?: readonly string[];
  optional?: never;
} | {
  required?: never;
  /** These names are optional; all other dotenv variables are required. Empty values count as supplied. */
  optional?: readonly string[];
});

export interface WorkbenchConfigOutput {
  parsed: Record<string, string>;
  error?: Error;
}

export type WorkbenchConfigLookupFailure = {
  /** Variable whose store reference failed. */
  name: string;
  store: string;
  reason: "exit" | "missing-command" | "spawn-failed" | "output-limit" | "unknown-store" | "invalid-definitions";
  /** Present when `reason` is `exit`; 75 means the store was temporarily unavailable. */
  exitCode?: number;
  /** With `exit`: the command's bounded, single-line stderr explanation when it wrote one. Never stdout. */
  detail?: string;
};

/** Missing required names, with the store lookup failures behind them. Messages carry lookup stderr, never values or stdout. */
export class WorkbenchConfigError extends Error {
  readonly missing: readonly string[];
  readonly lookupFailures: readonly WorkbenchConfigLookupFailure[];
  /** True when every missing name failed only because its store was temporarily unavailable, so a later retry can succeed. */
  get retryable(): boolean;
}

/**
 * Without a policy, unresolved references remain literal. With a policy, missing optional
 * variables become empty strings in their entirety. Missing required names reject together
 * with a WorkbenchConfigError before any environment writes. Existing environment values win unless override is set.
 */
export function config(options?: WorkbenchConfigOptions): Promise<WorkbenchConfigOutput>;

/**
 * Other threads' held paths read at the caller's arc baseline (or the chosen `view`'s); everything else reads from disk.
 * Outside agent threads without a `view`, or when the daemon view fails (reported through `warn`), the plain filesystem.
 * Only `signal` aborts, an unknown `include` and a non-live `include` with a ref view reject.
 */
export function arcTree(options?: WorkbenchArcTreeOptions): Promise<WorkbenchArcTree>;

/** Claim holders, then every unsettled thread, whose views `arcTree` loads by `view: { threadId }`; works outside agent threads. */
export function arcTreeViews(options?: WorkbenchArcTreeViewsOptions): Promise<WorkbenchArcTreeViewEntry[]>;
