/*
 * Exports:
 * - COMPACTION_EDGE_HEADROOM_TOKENS: room kept below the full window for the compaction itself.
 * - COMPACTION_NOTICE_DISTANCE/COMPACTION_WARNING_DISTANCE/COMPACTION_WARNING_STEP_TOKENS: where the notice and warnings start, and their pace.
 * - CompactionWindow/CompactionModel/CompactionSelection: a thread's full and selected window, and the catalogue and selection they come from.
 * - readCompactionWindow: a thread's window from its provider's models, its current selection and the window its provider reports.
 * - readCompactionEdge: where Workbench forces compaction within a window.
 * - CompactionPressure/readCompactionPressure: whether one model step's context needs nothing, a notice, a warning, or a forced compaction.
 */
import { matchesWorkbenchModelOption, type WorkbenchModelOption } from "../provider/provider-model.ts";

/** Room the compaction itself needs below the full window: one step's overshoot plus the compaction work, each about 12k at p99. */
export const COMPACTION_EDGE_HEADROOM_TOKENS = 30_000;
/** How far below the edge the notice and the warnings start: a share of the edge held inside a band. */
export const COMPACTION_NOTICE_DISTANCE = { share: 0.1, minTokens: 50_000, maxTokens: 100_000 } as const;
export const COMPACTION_WARNING_DISTANCE = { share: 0.05, minTokens: 30_000, maxTokens: 50_000 } as const;
export const COMPACTION_WARNING_STEP_TOKENS = 10_000;

export type CompactionWindow = { fullTokens: number; selectedTokens: number | null };
export type CompactionModel = Pick<WorkbenchModelOption, "id" | "aliases" | "maxContextWindowTokens" | "contextWindow">;
export type CompactionSelection = { model: string | null; contextWindowTokens?: number | null };
/** `mark` is 0 for the notice and counts warning steps after it, so each mark is told once. */
export type CompactionPressure =
  | { kind: "none" }
  | { kind: "force" }
  | { kind: "notice" | "warning"; mark: number; usedTokens: number; leftTokens: number; edgeTokens: number };

/**
 * The model's largest window, capped by the window its provider reports for the step, is the hard edge; the selection (else the
 * model's default) is where Workbench compacts. A selection counts only for a model in the catalogue. Null when no full window is known.
 */
export function readCompactionWindow(
  models: readonly CompactionModel[], selection: CompactionSelection | null, reportedTokens: number | null,
): CompactionWindow | null {
  const id = selection?.model;
  const model = id ? models.find(option => matchesWorkbenchModelOption(option, id)) ?? null : null;
  const reported = reportedTokens && reportedTokens > 0 ? reportedTokens : null;
  const catalogue = model?.maxContextWindowTokens || null;
  const fullTokens = catalogue && reported ? Math.min(catalogue, reported) : catalogue ?? reported;
  if (!fullTokens) return null;
  return { fullTokens, selectedTokens: model ? selection?.contextWindowTokens ?? model.contextWindow?.defaultTokens ?? null : null };
}

/** Workbench compacts by force at the selected window, kept clear of the full window's edge. */
export function readCompactionEdge(window: CompactionWindow) {
  return Math.min(window.selectedTokens ?? window.fullTokens, window.fullTokens - COMPACTION_EDGE_HEADROOM_TOKENS);
}

function distance(edge: number, band: typeof COMPACTION_NOTICE_DISTANCE | typeof COMPACTION_WARNING_DISTANCE) {
  return Math.min(band.maxTokens, Math.max(band.minTokens, Math.round(edge * band.share)));
}

/** A forced compaction at the edge; notice and warnings come before it. */
export function readCompactionPressure(contextTokens: number, window: CompactionWindow): CompactionPressure {
  if (!Number.isFinite(contextTokens) || window.fullTokens <= 0) return { kind: "none" };
  const edge = readCompactionEdge(window);
  if (contextTokens >= edge) return { kind: "force" };
  const warningAt = edge - distance(edge, COMPACTION_WARNING_DISTANCE);
  const noticeAt = edge - distance(edge, COMPACTION_NOTICE_DISTANCE);
  if (contextTokens < noticeAt) return { kind: "none" };
  const told = { usedTokens: contextTokens, leftTokens: edge - contextTokens, edgeTokens: edge };
  if (contextTokens < warningAt) return { kind: "notice", mark: 0, ...told };
  return { kind: "warning", mark: 1 + Math.floor((contextTokens - warningAt) / COMPACTION_WARNING_STEP_TOKENS), ...told };
}
