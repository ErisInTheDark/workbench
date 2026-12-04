/*
 * Exports:
 * - WorkbenchRateLimitObservation: typed durable rate-limit input.
 * - WorkbenchStoredStatsSection: stats sections SQLite answers (every section but daemon-owned status).
 * - default WorkbenchStatsRepository: own live claim/rate writes, claimed-root discovery, and one bounded SQLite section read at a time (usage, limits, claims, feedback, tools, runs).
 */
import type Database from "better-sqlite3";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { WorkbenchAccountIdentity, WorkbenchRateLimitWindow } from "workbench-shared/workbench/provider/provider-account";
import {
  WORKBENCH_STATS_MAX_LIMIT_SAMPLES as MAX_RATE_LIMIT_SAMPLES,
  statsPeriodShape,
  statsRangeShape,
  WorkbenchStatsReadRequestSchema,
  type WorkbenchStatsReadRequest,
  type WorkbenchStatsResponse,
  type WorkbenchStatsSection,
  type WorkbenchStatsSectionData,
} from "workbench-shared/workbench/stats/workbench-stats-contract";
import { API_PRICING_CATALOG_DATE } from "../../stats/api-pricing.ts";
import type { WorkbenchGitClaimRename, WorkbenchGitClaimSnapshot } from "../../stats/git-claim-observation.ts";
import WorkbenchUsageStatsRepository from "./WorkbenchUsageStatsRepository.ts";
import WorkbenchClaimStatsRepository, { type WorkbenchClaimedRoot } from "./WorkbenchClaimStatsRepository.ts";
import WorkbenchFeedbackRepository from "./WorkbenchFeedbackRepository.ts";
import WorkbenchRunStatsRepository from "./WorkbenchRunStatsRepository.ts";
import WorkbenchToolStatsRepository from "./WorkbenchToolStatsRepository.ts";
import WorkbenchProjectRepository from "../project/WorkbenchProjectRepository.ts";

export type WorkbenchStoredStatsSection = Exclude<WorkbenchStatsSection, "status">;

export interface WorkbenchRateLimitObservation {
  /** Absent or null when the provider cannot say which account the limits belong to. */
  account?: WorkbenchAccountIdentity | null;
  harness: string;
  observedAt: number;
  snapshots: Array<{ limitId: string; limitName: string | null; windows: readonly WorkbenchRateLimitWindow[] }>;
}

type StoredWindow = WorkbenchStatsSectionData<"limits">["rateLimits"][number]["samples"][number]["windows"][number];

interface WindowRow {
  window_key: string; label: string; used_basis_points: number; duration_minutes: number | null; resets_at: number | null;
  refill_basis_points: number | null; refill_every_seconds: number | null;
  models: string | null; within_key: string | null; within_basis_points: number | null;
}

/** In `WindowRow` order, which an unchanged reading is recognised by. */
const WINDOW_COLUMNS = `window_key, label, used_basis_points, duration_minutes, resets_at, refill_basis_points, refill_every_seconds,
  models, within_key, within_basis_points`;

const basisPoints = (percent: number) => Math.round(Math.min(100, Math.max(0, Number.isFinite(percent) ? percent : 0)) * 100);

function storedWindow(row: WindowRow): StoredWindow {
  return {
    key: row.window_key, label: row.label, usedPercent: row.used_basis_points / 100, durationMinutes: row.duration_minutes,
    resetsAt: row.resets_at,
    refill: row.refill_basis_points === null || row.refill_every_seconds === null
      ? null : { percent: row.refill_basis_points / 100, everyMins: row.refill_every_seconds / 60 },
    ...(row.models === null ? {} : { models: row.models }),
    ...(row.within_key === null || row.within_basis_points === null
      ? {} : { within: { key: row.within_key, percent: row.within_basis_points / 100 } }),
  };
}

/** Compares windows as stored, so an unchanged reading is recognised whatever precision it arrived with. */
function windowRow(window: WorkbenchRateLimitWindow): WindowRow {
  return {
    window_key: window.key, label: window.label, used_basis_points: basisPoints(window.usedPercent),
    duration_minutes: window.durationMins === null ? null : Math.round(window.durationMins), resets_at: window.resetsAt,
    refill_basis_points: window.refill ? basisPoints(window.refill.percent) : null,
    refill_every_seconds: window.refill ? Math.round(window.refill.everyMins * 60) : null,
    models: window.models ?? null,
    within_key: window.within?.key ?? null, within_basis_points: window.within ? basisPoints(window.within.percent) : null,
  };
}

function utcDayStart(value: number) {
  const date = new Date(value);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

export default class WorkbenchStatsRepository {
  constructor(private readonly database: Database.Database) {}

  recordClaimSnapshot(snapshot: WorkbenchGitClaimSnapshot) {
    const claimedDay = utcDayStart(snapshot.observedAt);
    const insert = this.database.prepare(`
      INSERT OR IGNORE INTO git_claim_thread_file_days (
        project_id, root_id, thread_id, claimed_path, claimed_day
      ) VALUES (?, ?, ?, ?, ?)
    `);
    this.database.transaction(() => {
      snapshot = { ...snapshot, projectId: new WorkbenchProjectRepository(this.database).admitStoredReference(snapshot.projectId) };
      for (const root of snapshot.roots) {
        for (const path of root.paths) {
          insert.run(snapshot.projectId, root.rootId, snapshot.threadId, path, claimedDay);
        }
      }
    })();
  }

  /**
   * Samples belong to the account that read them, so each account keeps its own history. A reading identical to the
   * latest only confirms it, so history stays sparse while "updated" still means last read.
   */
  recordRateLimits(observation: WorkbenchRateLimitObservation) {
    this.database.transaction(() => {
      const accountId = observation.account ? this.admitRateLimitAccount(observation.harness, observation.account) : null;
      for (const snapshot of observation.snapshots) {
        const latest = this.database.prepare(`
          SELECT id FROM account_rate_limit_samples
          WHERE harness_id = ? AND account_id IS ? AND limit_id = ?
          ORDER BY observed_at DESC, id DESC LIMIT 1
        `).get(observation.harness, accountId, snapshot.limitId) as { id: number } | undefined;
        const rows = snapshot.windows.map(windowRow);
        if (latest) {
          const previous = this.database.prepare(`
            SELECT ${WINDOW_COLUMNS} FROM account_rate_limit_windows WHERE sample_id = ? ORDER BY rowid
          `).all(latest.id) as WindowRow[];
          if (JSON.stringify(previous) === JSON.stringify(rows)) {
            this.database.prepare(`UPDATE account_rate_limit_samples SET confirmed_at = MAX(COALESCE(confirmed_at, observed_at), ?) WHERE id = ?`)
              .run(observation.observedAt, latest.id);
            continue;
          }
        }
        const result = this.database.prepare(`
          INSERT INTO account_rate_limit_samples (harness_id, account_id, limit_id, limit_name, observed_at)
          VALUES (?, ?, ?, ?, ?)
        `).run(observation.harness, accountId, snapshot.limitId, snapshot.limitName, observation.observedAt);
        const insertWindow = this.database.prepare(`
          INSERT INTO account_rate_limit_windows (sample_id, ${WINDOW_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const row of rows) {
          insertWindow.run(Number(result.lastInsertRowid), row.window_key, row.label, row.used_basis_points, row.duration_minutes,
            row.resets_at, row.refill_basis_points, row.refill_every_seconds, row.models, row.within_key, row.within_basis_points);
        }
      }
    })();
  }

  /**
   * The account's row, with its latest label. Unattributed samples since the provider's last attributed one join it: they
   * were reported by whoever was signed in, before this machine could ask who that was.
   */
  private admitRateLimitAccount(harness: string, account: WorkbenchAccountIdentity) {
    const { id } = this.database.prepare(`
      INSERT INTO account_rate_limit_accounts (harness_id, fingerprint, label) VALUES (?, ?, ?)
      ON CONFLICT(harness_id, fingerprint) DO UPDATE SET label = excluded.label
      RETURNING id
    `).get(harness, account.fingerprint, account.label) as { id: number };
    this.database.prepare(`
      UPDATE OR IGNORE account_rate_limit_samples SET account_id = ?
      WHERE harness_id = ? AND account_id IS NULL AND observed_at >= COALESCE((
        SELECT MAX(observed_at) FROM account_rate_limit_samples WHERE harness_id = ? AND account_id IS NOT NULL
      ), 0)
    `).run(id, harness, harness);
    return id;
  }

  claimedRoots(projectIds: readonly string[] | null, range: WorkbenchStatsReadRequest["range"] | "all", now = Date.now()): WorkbenchClaimedRoot[] {
    const startedAt = range === "all" ? 0 : statsRangeShape(range, now).startedAt;
    return new WorkbenchClaimStatsRepository(this.database).claimedRoots(this.resolveProjects(projectIds), startedAt, now);
  }

  /** Status is daemon-owned (import progress and capture failures), so SQLite never reads it. */
  read<Section extends WorkbenchStoredStatsSection>(
    input: WorkbenchStatsReadRequest & { section: Section },
    now = Date.now(),
    renames: readonly WorkbenchGitClaimRename[] = [],
    workbenchProjectId: string | null = null,
  ): WorkbenchStatsSectionData<Section> {
    const parsed = WorkbenchStatsReadRequestSchema.parse(input);
    const request = { ...parsed, projectIds: this.resolveProjects(parsed.projectIds) };
    const period = statsPeriodShape(request.range, request.period, now);
    const read = (): WorkbenchStatsResponse => {
      switch (request.section) {
        case "usage": return {
          ...new WorkbenchUsageStatsRepository(this.database).read(request, now),
          generatedAt: now, pricingCatalogDate: API_PRICING_CATALOG_DATE, section: "usage",
        };
        case "limits": return { generatedAt: now, rateLimits: this.rateLimits(request.range, now), section: "limits" };
        case "claims": return {
          claimHotspots: new WorkbenchClaimStatsRepository(this.database)
            .hotspots(request.projectIds, period.startedAt, Math.min(now, period.endedAt - 1), renames),
          generatedAt: now, historyFailures: [], section: "claims",
        };
        // Provider and model filters describe usage, not feedback authors, so feedback follows only scope and period,
        // unless the read names one report.
        case "feedback": {
          const feedback = new WorkbenchFeedbackRepository(this.database);
          return {
            feedback: request.feedbackId
              ? feedback.report(request.feedbackId, workbenchProjectId)
              : feedback.summary(request.projectIds, period.startedAt, period.endedAt, workbenchProjectId, now),
            generatedAt: now, section: "feedback",
          };
        }
        case "tools": return {
          generatedAt: now, section: "tools",
          tools: new WorkbenchToolStatsRepository(this.database).read(request.projectIds, period, now),
        };
        case "runs": return {
          generatedAt: now, section: "runs",
          runs: new WorkbenchRunStatsRepository(this.database).read(request.projectIds, period, request.pricing),
        };
      }
      throw new Error(`Stats section ${String(request.section)} is not stored in SQLite.`);
    };
    return read() as WorkbenchStatsSectionData<Section>;
  }

  /** Plan limits are account-wide and current, so they ignore scope and period and always span the whole range. */
  private rateLimits(range: WorkbenchStatsReadRequest["range"], now: number) {
    const limitsStartedAt = statsRangeShape(range, now).startedAt;
    const rateBucketMs = Math.max(1, Math.ceil((now - limitsStartedAt + 1) / (MAX_RATE_LIMIT_SAMPLES - 1)));

    const rateRows = this.database.prepare(`
      WITH candidates AS (
        SELECT * FROM account_rate_limit_samples WHERE observed_at BETWEEN ? AND ?
        UNION
        SELECT prior.* FROM account_rate_limit_samples prior
        WHERE prior.observed_at < ? AND prior.observed_at = (
          SELECT MAX(candidate.observed_at) FROM account_rate_limit_samples candidate
          WHERE candidate.harness_id = prior.harness_id AND candidate.account_id IS prior.account_id
            AND candidate.limit_id = prior.limit_id AND candidate.observed_at < ?
        )
      ), ranked AS (
        SELECT id,
          COUNT(*) OVER (PARTITION BY harness_id, account_id, limit_id) sample_count,
          ROW_NUMBER() OVER (
            PARTITION BY harness_id, account_id, limit_id,
              CASE WHEN observed_at < ? THEN -1 ELSE CAST((observed_at - ?) / ? AS INTEGER) END
            ORDER BY observed_at DESC, id DESC
          ) sample_rank
        FROM candidates
      )
      SELECT s.*, a.fingerprint account_fingerprint, a.label account_label,
        w.window_key, w.label, w.used_basis_points, w.duration_minutes, w.resets_at, w.refill_basis_points, w.refill_every_seconds,
        w.models, w.within_key, w.within_basis_points
      FROM account_rate_limit_samples s
      JOIN ranked r ON r.id = s.id AND (r.sample_count <= ? OR r.sample_rank = 1)
      LEFT JOIN account_rate_limit_accounts a ON a.id = s.account_id
      LEFT JOIN account_rate_limit_windows w ON w.sample_id = s.id
      ORDER BY s.observed_at, s.id, w.rowid
    `).all(
      limitsStartedAt, now, limitsStartedAt, limitsStartedAt,
      limitsStartedAt, limitsStartedAt, rateBucketMs, MAX_RATE_LIMIT_SAMPLES,
    ) as Array<{
      account_fingerprint: string | null; account_id: number | null; account_label: string | null;
      confirmed_at: number | null; harness_id: WorkbenchHarness; id: number; limit_id: string;
      limit_name: string | null; observed_at: number;
    } & ({ window_key: null } | WindowRow)>;
    const rateSeries = new Map<string, WorkbenchStatsSectionData<"limits">["rateLimits"][number]>();
    for (const row of rateRows) {
      const key = `${row.harness_id}\0${row.account_id ?? ""}\0${row.limit_id}`;
      const series = rateSeries.get(key) ?? {
        account: row.account_fingerprint ? { key: row.account_fingerprint, label: row.account_label } : null,
        harness: row.harness_id, limitId: row.limit_id, limitName: row.limit_name,
        confirmedAt: row.observed_at, current: false, samples: [],
      };
      if (!series.limitName && row.limit_name) series.limitName = row.limit_name;
      series.confirmedAt = Math.max(series.confirmedAt, row.confirmed_at ?? row.observed_at);
      let sample = series.samples.find(({ observedAt }) => observedAt === row.observed_at);
      if (!sample) {
        sample = { observedAt: row.observed_at, windows: [] };
        series.samples.push(sample);
      }
      if (row.window_key !== null) sample.windows.push(storedWindow(row));
      rateSeries.set(key, series);
    }
    return [...rateSeries.values()];
  }

  private resolveProjects(projectIds: readonly string[] | null) {
    if (projectIds === null) return null;
    const projects = new WorkbenchProjectRepository(this.database);
    return [...new Set(projectIds.map((projectId) => projects.resolveStoredReference(projectId)))];
  }
}
