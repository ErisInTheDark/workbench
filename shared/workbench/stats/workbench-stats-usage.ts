/*
 * Exports:
 * - WORKBENCH_STATS_USAGE_DATA_VERSION: current durable usage-accounting meaning.
 * - WORKBENCH_STATS_USAGE_IMPORT_VERSION: retained usage evidence understood by the importer, independent of token accounting.
 * - WorkbenchCumulativeTokenUsage: harness-neutral cumulative provider token snapshot.
 * - WorkbenchCumulativeUsageColumns: the stored cumulative counters one usage row carries.
 * - cumulativeUsage: one stored usage row as a cumulative snapshot.
 * - usageDelta: the tokens one turn added to a thread's cumulative snapshot.
 */
export const WORKBENCH_STATS_USAGE_DATA_VERSION = 2;
export const WORKBENCH_STATS_USAGE_IMPORT_VERSION = 3;

export interface WorkbenchCumulativeTokenUsage {
  cacheWriteInputTokens: number;
  cachedInputTokens: number;
  inputTokens: number;
  /** Includes reasoning; `reasoningOutputTokens` is a subset, never an addend. */
  outputTokens: number;
  reasoningOutputTokens: number;
  totalTokens: number;
}

export interface WorkbenchCumulativeUsageColumns {
  cumulative_cache_write_input_tokens: number;
  cumulative_cached_input_tokens: number;
  cumulative_input_tokens: number;
  cumulative_output_tokens: number;
  cumulative_reasoning_output_tokens: number;
  cumulative_total_tokens: number;
}

export function cumulativeUsage(row: WorkbenchCumulativeUsageColumns): WorkbenchCumulativeTokenUsage {
  return {
    cacheWriteInputTokens: row.cumulative_cache_write_input_tokens,
    cachedInputTokens: row.cumulative_cached_input_tokens,
    inputTokens: row.cumulative_input_tokens,
    outputTokens: row.cumulative_output_tokens,
    reasoningOutputTokens: row.cumulative_reasoning_output_tokens,
    totalTokens: row.cumulative_total_tokens,
  };
}

export function usageDelta(current: WorkbenchCumulativeTokenUsage, previous: WorkbenchCumulativeTokenUsage | undefined): WorkbenchCumulativeTokenUsage {
  if (!previous || current.totalTokens < previous.totalTokens) return current;
  const delta = (key: keyof WorkbenchCumulativeTokenUsage) => current.totalTokens === previous.totalTokens
    ? 0 : Math.max(0, current[key] - previous[key]);
  return {
    cacheWriteInputTokens: delta("cacheWriteInputTokens"), cachedInputTokens: delta("cachedInputTokens"),
    inputTokens: delta("inputTokens"), outputTokens: delta("outputTokens"),
    reasoningOutputTokens: delta("reasoningOutputTokens"), totalTokens: delta("totalTokens"),
  };
}
