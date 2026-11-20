/*
 * Exports:
 * - default WorkbenchRunStatsRepository: read threads' recorded turn work, usage and edited files in scope, subagents
 *   included, price them on read at the requested pricing, and summarise their finished workflow loops per model and effort.
 */
import type Database from "better-sqlite3";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { StatsPricing } from "workbench-shared/workbench/stats/workbench-stats-contract";
import type { WorkbenchStatsRuns } from "workbench-shared/workbench/stats/workbench-stats-runs-contract";
import {
  WORKBENCH_STATS_USAGE_DATA_VERSION, cumulativeUsage, usageDelta,
  type WorkbenchCumulativeTokenUsage, type WorkbenchCumulativeUsageColumns,
} from "workbench-shared/workbench/stats/workbench-stats-usage";
import { summariseRuns, type RunPeriod, type RunThread, type RunTurn } from "../../stats/run-summary.ts";
import { estimateUsageCost } from "../../stats/token-cost.ts";
import { TURN_SEGMENTS_VERSION, TURN_WORK_VERSION } from "./WorkbenchTurnWorkRepository.ts";

type TurnRow = { [Key in keyof WorkbenchCumulativeUsageColumns]: number | null } & {
  attribution_model: string | null;
  ended_at: number;
  harness_id: WorkbenchHarness;
  model: string | null;
  profile_model: string | null;
  reasoning_effort: string | null;
  service_tier: string | null;
  thread_id: string;
  turn_id: string;
  turn_index: number;
  /** Null when the turn's work was never recorded. */
  user_inputs: number | null;
  /** 1 when the turn's work was recorded under a rule that keeps edited files. */
  edits_recorded: number | null;
};

export default class WorkbenchRunStatsRepository {
  constructor(private readonly database: Database.Database) {}

  read(projectIds: readonly string[] | null, period: RunPeriod, pricing: StatsPricing): WorkbenchStatsRuns {
    const rows = this.database.prepare(`
      SELECT turn.thread_id, turn.id turn_id, turn.turn_index, turn.harness_id,
        COALESCE(turn.ended_at, turn.started_at, turn.created_at) ended_at,
        usage.model, usage.service_tier, usage.cumulative_input_tokens, usage.cumulative_cached_input_tokens,
        usage.cumulative_cache_write_input_tokens, usage.cumulative_output_tokens,
        usage.cumulative_reasoning_output_tokens, usage.cumulative_total_tokens,
        attribution.model attribution_model, profile.model profile_model, profile.reasoning_effort, work.user_inputs,
        work.work_version >= ${TURN_WORK_VERSION} edits_recorded
      FROM workbench_threads thread
      JOIN thread_turns turn ON turn.thread_id = thread.id
      LEFT JOIN thread_turn_usage usage ON usage.turn_id = turn.id AND usage.usage_data_version = @version
      LEFT JOIN thread_usage_model_attributions attribution ON attribution.turn_id = turn.id
      LEFT JOIN workbench_turn_profiles profile ON profile.turn_id = turn.id
      LEFT JOIN thread_turn_work work ON work.turn_id = turn.id AND work.work_version >= ${TURN_SEGMENTS_VERSION}
      WHERE (@projects IS NULL OR thread.project_id IN (SELECT value FROM json_each(@projects)))
        AND EXISTS (
          SELECT 1 FROM thread_turns recent
          WHERE recent.thread_id = thread.id AND COALESCE(recent.ended_at, recent.started_at, recent.created_at) >= @startedAt
        )
      ORDER BY thread.id, turn.turn_index
    `).all({
      version: WORKBENCH_STATS_USAGE_DATA_VERSION,
      projects: projectIds === null ? null : JSON.stringify(projectIds),
      startedAt: period.startedAt,
    }) as TurnRow[];
    const byThread = new Map<string, TurnRow[]>();
    for (const row of rows) {
      const turns = byThread.get(row.thread_id);
      if (turns) turns.push(row);
      else byThread.set(row.thread_id, [row]);
    }
    // Trailing unrecorded turns are still running, so only the loop they belong to is unfinished. An earlier one expired
    // unrecorded, which leaves the modes every later turn carries unknown, so its thread has no runs.
    const recorded = [...byThread.values()].flatMap((turns) => {
      const kept = turns.slice(0, turns.findLastIndex((turn) => turn.user_inputs !== null) + 1);
      return kept.length && kept.every((turn) => turn.user_inputs !== null) ? [kept] : [];
    });
    const segments = this.#segments(recorded.flat().map((turn) => turn.turn_id));
    return summariseRuns(recorded.map((turns): RunThread => {
      let previous: WorkbenchCumulativeTokenUsage | undefined;
      return {
        turns: turns.map((turn): RunTurn => {
          const model = turn.model || turn.attribution_model || turn.profile_model;
          const identity = { provider: turn.harness_id, model, effort: turn.reasoning_effort };
          const work = {
            userInputs: turn.user_inputs ?? 0, endedAt: turn.ended_at,
            segments: (segments.get(turn.turn_id) ?? []).map(({ editedPaths, mode, workMs }) => ({
              mode, workMs, editedPaths: turn.edits_recorded ? editedPaths : null,
            })),
          };
          if (turn.cumulative_total_tokens === null) return { ...identity, ...work, costUsd: 0 };
          const cumulative = cumulativeUsage({
            cumulative_cache_write_input_tokens: turn.cumulative_cache_write_input_tokens ?? 0,
            cumulative_cached_input_tokens: turn.cumulative_cached_input_tokens ?? 0,
            cumulative_input_tokens: turn.cumulative_input_tokens ?? 0,
            cumulative_output_tokens: turn.cumulative_output_tokens ?? 0,
            cumulative_reasoning_output_tokens: turn.cumulative_reasoning_output_tokens ?? 0,
            cumulative_total_tokens: turn.cumulative_total_tokens,
          });
          const prior = previous;
          previous = cumulative;
          // As in usage: a thread's first recorded fact after turn zero is only a baseline for later deltas.
          if (!prior && turn.turn_index > 0) return { ...identity, ...work, costUsd: 0 };
          const delta = usageDelta(cumulative, prior);
          if (!delta.totalTokens) return { ...identity, ...work, costUsd: 0 };
          const { estimate } = estimateUsageCost(delta, {
            model, occurredAt: turn.ended_at, provider: turn.harness_id, serviceTier: turn.service_tier,
          }, pricing);
          return { ...identity, ...work, costUsd: estimate?.totalUsd ?? null };
        }),
      };
    }), period);
  }

  #segments(turnIds: readonly string[]) {
    const segments = new Map<string, Array<{ mode: string | null; workMs: number; editedPaths: string[] }>>();
    if (!turnIds.length) return segments;
    const ids = JSON.stringify(turnIds);
    const rows = this.database.prepare(`
      SELECT turn_id, mode, work_ms FROM thread_turn_mode_work
      WHERE turn_id IN (SELECT value FROM json_each(?)) ORDER BY turn_id, position
    `).all(ids) as Array<{ mode: string | null; turn_id: string; work_ms: number }>;
    for (const row of rows) {
      const entry = segments.get(row.turn_id) ?? [];
      entry.push({ mode: row.mode, workMs: row.work_ms, editedPaths: [] });
      segments.set(row.turn_id, entry);
    }
    const edits = this.database.prepare(`
      SELECT turn_id, position, path FROM thread_turn_mode_edits WHERE turn_id IN (SELECT value FROM json_each(?))
    `).all(ids) as Array<{ path: string; position: number; turn_id: string }>;
    for (const edit of edits) segments.get(edit.turn_id)?.[edit.position]?.editedPaths.push(edit.path);
    return segments;
  }
}
