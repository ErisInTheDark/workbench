/*
 * Exports:
 * - WorkbenchUntriagedFeedbackRequest/WorkbenchUntriagedFeedback: one project's open, unaddressed reports and their summed importance.
 * - WorkbenchFiledFeedbackRequest/WorkbenchFiledFeedbackReport/WorkbenchFiledFeedback: one project's open reports filed after an id.
 * - default WorkbenchFeedbackRepository: record agent feedback, set it open, resolved or archived, expire closed reports, and read
 *   importance-weighted stats summaries (open plus recently resolved and archived), paged open agent reports, one project's untriaged
 *   reports, one project's reports filed after an id, and one report by id as a stats section.
 */
import type Database from "better-sqlite3";
import type { WorkbenchHarness } from "workbench-shared/types";
import { statsRangeShape } from "workbench-shared/workbench/stats/workbench-stats-contract";
import {
  WORKBENCH_FEEDBACK_CATEGORIES,
  WORKBENCH_FEEDBACK_PAGE_SIZE,
  WORKBENCH_RESOLVED_FEEDBACK_RETENTION_MS,
  WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT,
  type WorkbenchFeedbackCategory,
  type WorkbenchFeedbackChannel,
  type WorkbenchFeedbackItem,
  type WorkbenchFeedbackReadRequest,
  type WorkbenchFeedbackReadResponse,
  type WorkbenchFeedbackRecord,
  type WorkbenchFeedbackSort,
  type WorkbenchFeedbackState,
  type WorkbenchStatsFeedback,
} from "workbench-shared/workbench/stats/workbench-stats-feedback-contract";
import { scoreFeedbackImportance } from "../../stats/feedback-importance.ts";
import WorkbenchProjectRepository from "../project/WorkbenchProjectRepository.ts";

interface FeedbackFilter {
  category?: WorkbenchFeedbackCategory | null;
  channel?: WorkbenchFeedbackChannel | null;
  endedAt: number | null;
  projectIds: readonly string[] | null;
  /** Open reports, or reports resolved or archived at or after `since`. */
  resolution: { kind: "open" } | { kind: "resolved" | "archived"; since: number };
  startedAt: number;
  /** When set, wb reports are scoped by this owner instead of their filing project. */
  workbenchProjectId?: string | null;
}

interface ScoredRow {
  archivedAt: number | null;
  category: WorkbenchFeedbackCategory;
  channel: WorkbenchFeedbackChannel;
  createdAt: number;
  id: number;
  importance: number;
  resolvedAt: number | null;
  scored: boolean;
}

interface StoredScoreRow {
  archived_at: number | null; category: WorkbenchFeedbackCategory; channel: WorkbenchFeedbackChannel; created_at: number;
  id: number; model: string | null; reasoning_effort: string | null; resolved_at: number | null;
}

export interface WorkbenchUntriagedFeedbackRequest {
  projectId: string;
  channel: WorkbenchFeedbackChannel | null;
  daemonId: string | null;
}

export interface WorkbenchUntriagedFeedback {
  total: number;
  count: number;
  reports: Array<{ id: number; title: string; category: WorkbenchFeedbackCategory; importance: number }>;
}

export interface WorkbenchFiledFeedbackRequest {
  projectId: string;
  channel: WorkbenchFeedbackChannel | null;
  /** Null reads only the baseline. */
  afterId: number | null;
}

export interface WorkbenchFiledFeedbackReport {
  id: number;
  title: string;
  category: WorkbenchFeedbackCategory;
  channel: WorkbenchFeedbackChannel;
  importance: number;
  threadId: string | null;
}

export interface WorkbenchFiledFeedback {
  /** The newest report id anywhere, or `afterId` when none is newer; null while no report exists. */
  latestId: number | null;
  /** Open reports filed after `afterId` in the project and channel, oldest first. */
  reports: WorkbenchFiledFeedbackReport[];
}

const OPEN = { kind: "open" } as const;
/** Reports an untriaged summary names; the rest only count. */
const UNTRIAGED_FEEDBACK_LISTED = 10;
const SCORE_COLUMNS = "id, channel, category, model, reasoning_effort, created_at, resolved_at, archived_at";

function scoreRow(row: StoredScoreRow): ScoredRow {
  return {
    archivedAt: row.archived_at,
    category: row.category,
    channel: row.channel,
    createdAt: row.created_at,
    id: row.id,
    resolvedAt: row.resolved_at,
    ...scoreFeedbackImportance({ category: row.category, model: row.model, reasoningEffort: row.reasoning_effort }),
  };
}

function ordered(rows: readonly ScoredRow[], sort: WorkbenchFeedbackSort) {
  return [...rows].sort((left, right) => (sort === "importance" ? right.importance - left.importance : 0)
    || right.createdAt - left.createdAt || right.id - left.id);
}

export default class WorkbenchFeedbackRepository {
  constructor(private readonly database: Database.Database) {}

  record(entry: WorkbenchFeedbackRecord, now: number) {
    return this.database.transaction(() => {
      const projectId = new WorkbenchProjectRepository(this.database).admitStoredReference(entry.projectId);
      this.database.prepare("INSERT INTO workbench_harnesses(id) VALUES (?) ON CONFLICT(id) DO NOTHING").run(entry.harness);
      const result = this.database.prepare(`
        INSERT INTO workbench_agent_feedback (
          project_id, thread_id, harness_id, model, reasoning_effort, channel, category, report, created_at, title
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(projectId, entry.threadId, entry.harness, entry.model, entry.reasoningEffort, entry.channel, entry.category, entry.report, now, entry.title);
      return { id: Number(result.lastInsertRowid) };
    })();
  }

  /**
   * One state per report: resolving or archiving stamps that closure and clears the other; reopening clears both. Reports already in
   * the state keep their stamp. Counts only reports whose state changed.
   */
  setState(ids: readonly number[], state: WorkbenchFeedbackState, now: number) {
    if (!ids.length) return 0;
    return this.database.prepare(`
      UPDATE workbench_agent_feedback
      SET resolved_at = CASE WHEN @state = 'resolved' THEN @now END,
        archived_at = CASE WHEN @state = 'archived' THEN @now END
      WHERE id IN (SELECT value FROM json_each(@ids))
        AND (CASE WHEN resolved_at IS NOT NULL THEN 'resolved' WHEN archived_at IS NOT NULL THEN 'archived' ELSE 'open' END) <> @state
    `).run({ ids: JSON.stringify(ids), now, state }).changes;
  }

  /** Retention: resolved or archived reports older than the closed views' window are gone for good. */
  expireClosed(now: number) {
    return this.database.prepare("DELETE FROM workbench_agent_feedback WHERE resolved_at < @cutoff OR archived_at < @cutoff")
      .run({ cutoff: now - WORKBENCH_RESOLVED_FEEDBACK_RETENTION_MS }).changes;
  }

  /**
   * The stats view's section. Project reports stay with the project they are about; wb reports are about
   * Workbench itself, so they belong to the Workbench project whichever project filed them. Open reports follow the
   * period; resolved and archived ones follow their retention window instead, so a closure never hides behind an old filing date.
   */
  summary(projectIds: readonly string[] | null, startedAt: number, endedAt: number, workbenchProjectId: string | null = null, now = Date.now()): WorkbenchStatsFeedback {
    const rows = this.#scored({ projectIds, resolution: OPEN, startedAt, endedAt, workbenchProjectId });
    const counts = WORKBENCH_FEEDBACK_CATEGORIES
      .map((category) => ({ category, count: rows.filter((row) => row.category === category).length }))
      .filter(({ count }) => count > 0);
    const items = ordered(rows, "importance").slice(0, WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT);
    const closed = (kind: "resolved" | "archived") => {
      const at = (row: ScoredRow) => (kind === "resolved" ? row.resolvedAt : row.archivedAt)!;
      return this.#scored({
        projectIds, resolution: { kind, since: now - WORKBENCH_RESOLVED_FEEDBACK_RETENTION_MS }, startedAt: 0, endedAt: null, workbenchProjectId,
      }).sort((left, right) => at(right) - at(left) || right.id - left.id).slice(0, WORKBENCH_STATS_FEEDBACK_ITEM_LIMIT);
    };
    const resolved = closed("resolved");
    const archived = closed("archived");
    const details = this.#details([...items, ...resolved, ...archived]);
    return {
      archived: archived.map((row) => details.get(row.id)!),
      counts,
      items: items.map((row) => details.get(row.id)!),
      ownership: this.#ownership({ projectIds, startedAt, endedAt }),
      resolved: resolved.map((row) => details.get(row.id)!),
      total: rows.length,
      workbenchProjectId: this.#workbenchOwner(workbenchProjectId),
    };
  }

  /** Agents read only open reports; resolved and archived ones are already handled. */
  read(request: WorkbenchFeedbackReadRequest, now = Date.now()): WorkbenchFeedbackReadResponse {
    const rows = ordered(this.#scored({
      category: request.category,
      channel: request.channel,
      endedAt: null,
      projectIds: request.projectIds,
      resolution: OPEN,
      startedAt: request.range === "all" ? 0 : statsRangeShape(request.range, now).startedAt,
    }), request.sort);
    const pages = Math.max(1, Math.ceil(rows.length / WORKBENCH_FEEDBACK_PAGE_SIZE));
    const page = rows.slice((request.page - 1) * WORKBENCH_FEEDBACK_PAGE_SIZE, request.page * WORKBENCH_FEEDBACK_PAGE_SIZE);
    const details = this.#details(page);
    return { page: request.page, pages, rows: page.map((row) => details.get(row.id)!) };
  }

  /**
   * Open reports filed in one project that no thread here was launched to address, heaviest first: their summed importance, count and
   * the heaviest few. `daemonId` names this daemon's addressed reports; null when it has no network identity, so every attachment is local.
   */
  untriaged(request: WorkbenchUntriagedFeedbackRequest): WorkbenchUntriagedFeedback {
    const addressed = new Set((this.database.prepare(`
      SELECT feedback_id FROM workbench_thread_addressed_feedback WHERE @daemonId IS NULL OR source_daemon_id = @daemonId
    `).all({ daemonId: request.daemonId }) as Array<{ feedback_id: number }>).map(row => row.feedback_id));
    const open = ordered(this.#scored({
      channel: request.channel, endedAt: null, projectIds: [request.projectId], resolution: OPEN, startedAt: 0,
    }).filter(row => !addressed.has(row.id)), "importance");
    const heaviest = open.slice(0, UNTRIAGED_FEEDBACK_LISTED);
    const details = this.#details(heaviest);
    return {
      total: open.reduce((sum, row) => sum + row.importance, 0),
      count: open.length,
      reports: heaviest.map(row => ({ id: row.id, title: details.get(row.id)!.title, category: row.category, importance: row.importance })),
    };
  }

  /** Ids are AUTOINCREMENT, so a report filed later always has a larger id and an id cursor never skips one. */
  filedAfter(request: WorkbenchFiledFeedbackRequest): WorkbenchFiledFeedback {
    const newest = (this.database.prepare("SELECT MAX(id) AS id FROM workbench_agent_feedback").get() as { id: number | null }).id;
    if (request.afterId === null) return { latestId: newest, reports: [] };
    const rows = (this.database.prepare(`
      SELECT ${SCORE_COLUMNS} FROM workbench_agent_feedback
      WHERE id > @afterId AND project_id = @projectId AND resolved_at IS NULL AND archived_at IS NULL
        AND (@channel IS NULL OR channel = @channel)
      ORDER BY id
    `).all({
      afterId: request.afterId,
      channel: request.channel,
      projectId: new WorkbenchProjectRepository(this.database).resolveStoredReference(request.projectId),
    }) as StoredScoreRow[]).map(scoreRow);
    const details = this.#details(rows);
    return {
      latestId: Math.max(newest ?? request.afterId, request.afterId),
      reports: rows.map(row => ({
        id: row.id, title: details.get(row.id)!.title, category: row.category, channel: row.channel, importance: row.importance,
        threadId: details.get(row.id)!.threadId,
      })),
    };
  }

  /** The stats section narrowed to one report by id, whatever its scope, age or state; empty once retention removes it. */
  report(id: number, workbenchProjectId: string | null = null): WorkbenchStatsFeedback {
    const row = this.database.prepare(`SELECT ${SCORE_COLUMNS} FROM workbench_agent_feedback WHERE id = ?`).get(id) as StoredScoreRow | undefined;
    const item = row ? this.#details([scoreRow(row)]).get(id) : undefined;
    const workbench = this.#workbenchOwner(workbenchProjectId);
    const empty = { archived: [], ownership: [], resolved: [], workbenchProjectId: workbench };
    return item
      ? { ...empty, counts: [{ category: item.category, count: 1 }], items: [item], total: 1 }
      : { ...empty, counts: [], items: [], total: 0 };
  }

  #workbenchOwner(workbenchProjectId: string | null) {
    return workbenchProjectId ? new WorkbenchProjectRepository(this.database).resolveStoredReference(workbenchProjectId) : null;
  }

  /** Importance depends on the maintained trust registry, so it is computed on read rather than stored. */
  #scored(filter: FeedbackFilter): ScoredRow[] {
    const projects = new WorkbenchProjectRepository(this.database);
    const scope = filter.projectIds === null ? null : [...new Set(filter.projectIds.map((id) => projects.resolveStoredReference(id)))];
    const ownedByWorkbench = filter.workbenchProjectId !== undefined;
    const workbench = filter.workbenchProjectId ? projects.resolveStoredReference(filter.workbenchProjectId) : null;
    const rows = this.database.prepare(`
      SELECT ${SCORE_COLUMNS}
      FROM workbench_agent_feedback
      WHERE created_at >= @startedAt AND (@endedAt IS NULL OR created_at < @endedAt)
        AND (CASE @state
          WHEN 'resolved' THEN resolved_at >= @since
          WHEN 'archived' THEN archived_at >= @since
          ELSE resolved_at IS NULL AND archived_at IS NULL
        END)
        AND (
          CASE WHEN @ownedByWorkbench AND channel = 'wb'
            THEN @workbenchInScope
            ELSE @projects IS NULL OR project_id IN (SELECT value FROM json_each(@projects))
          END
        )
        AND (@channel IS NULL OR channel = @channel)
        AND (@category IS NULL OR category = @category)
    `).all({
      category: filter.category ?? null,
      channel: filter.channel ?? null,
      endedAt: filter.endedAt,
      ownedByWorkbench: ownedByWorkbench ? 1 : 0,
      projects: scope === null ? null : JSON.stringify(scope),
      since: filter.resolution.kind === "open" ? null : filter.resolution.since,
      startedAt: filter.startedAt,
      state: filter.resolution.kind,
      workbenchInScope: workbench !== null && (scope === null || scope.includes(workbench)) ? 1 : 0,
    }) as StoredScoreRow[];
    return rows.map(scoreRow);
  }

  #details(rows: readonly ScoredRow[]) {
    const scored = new Map(rows.map((row) => [row.id, row]));
    const found = this.database.prepare(`
      SELECT f.id, f.project_id, f.thread_id, thread.project_id AS thread_project_id, f.harness_id, f.model, f.reasoning_effort, f.report, f.title
      FROM workbench_agent_feedback f
      LEFT JOIN workbench_threads thread ON thread.id = f.thread_id
      WHERE f.id IN (SELECT value FROM json_each(?))
    `).all(JSON.stringify([...scored.keys()])) as Array<{
      harness_id: WorkbenchHarness; id: number; model: string | null; project_id: string; reasoning_effort: string | null;
      report: string; thread_id: string | null; thread_project_id: string | null; title: string;
    }>;
    return new Map(found.map((row): [number, WorkbenchFeedbackItem] => {
      const score = scored.get(row.id)!;
      return [row.id, {
        category: score.category,
        channel: score.channel,
        createdAt: score.createdAt,
        harness: row.harness_id,
        id: row.id,
        importance: score.importance,
        model: row.model,
        owned: false,
        projectId: row.project_id,
        reasoningEffort: row.reasoning_effort,
        report: row.report,
        resolvedAt: score.resolvedAt,
        archivedAt: score.archivedAt,
        scored: score.scored,
        threadId: row.thread_id,
        threadProjectId: row.thread_project_id,
        title: row.title,
      }];
    }));
  }

  /** Attachments live with their owning threads and identify remote reports by source daemon plus id. */
  #ownership(filter: Pick<FeedbackFilter, "endedAt" | "projectIds" | "startedAt">): WorkbenchStatsFeedback["ownership"] {
    const projects = new WorkbenchProjectRepository(this.database);
    const scope = filter.projectIds === null ? null : [...new Set(filter.projectIds.map((id) => projects.resolveStoredReference(id)))];
    return this.database.prepare(`
      SELECT DISTINCT addressed.source_daemon_id AS daemonId, addressed.feedback_id AS id
      FROM workbench_thread_addressed_feedback addressed
      JOIN workbench_threads thread ON thread.id = addressed.thread_id
      WHERE addressed.created_at >= @startedAt
        AND (@endedAt IS NULL OR addressed.created_at < @endedAt)
        AND (@projects IS NULL OR thread.project_id IN (SELECT value FROM json_each(@projects)))
      ORDER BY addressed.source_daemon_id, addressed.feedback_id
    `).all({
      endedAt: filter.endedAt,
      projects: scope === null ? null : JSON.stringify(scope),
      startedAt: filter.startedAt,
    }) as WorkbenchStatsFeedback["ownership"];
  }
}
