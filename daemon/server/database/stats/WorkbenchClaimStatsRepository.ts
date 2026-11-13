/*
 * Exports:
 * - WorkbenchClaimedRoot: one root with claims in a window and its earliest claimed day.
 * - default WorkbenchClaimStatsRepository: read claimed roots, shared UI hotspots, and cwd-scoped CLI claim analysis.
 */
import type Database from "better-sqlite3";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { statsRangeShape } from "workbench-shared/workbench/stats/workbench-stats-contract";
import {
  WORKBENCH_CLAIM_STATS_PAGE_SIZE,
  type WorkbenchClaimStatsRequest,
  type WorkbenchClaimStatsResponse,
} from "workbench-shared/workbench/stats/workbench-stats-claims-contract";
import WorkbenchThreadIdentityRepository from "../thread-identity/WorkbenchThreadIdentityRepository.ts";
import type { WorkbenchGitClaimRename } from "../../stats/git-claim-observation.ts";

const CLAIM_IDENTITIES = `
  WITH renames AS MATERIALIZED (
    SELECT json_extract(value, '$.projectId') project_id,
      json_extract(value, '$.rootId') root_id,
      json_extract(value, '$.from') source_path,
      json_extract(value, '$.to') target_path
    FROM json_each(@renames)
  ), resolved AS (
    SELECT c.project_id, c.root_id, c.thread_id, c.claimed_day,
      COALESCE(r.target_path, c.claimed_path) claimed_path, w.id managed_id
    FROM git_claim_thread_file_days c
    LEFT JOIN renames r ON r.project_id = c.project_id AND r.root_id = c.root_id AND r.source_path = c.claimed_path
    LEFT JOIN workbench_threads w ON w.id = c.thread_id AND w.project_id = c.project_id
    WHERE c.claimed_day BETWEEN @startedAt AND @endedAt
      AND (@projects IS NULL OR c.project_id IN (SELECT value FROM json_each(@projects)))
  ), claims AS (
    SELECT *, thread_id identity_id, thread_id claimant_key FROM resolved
  )
`;

/** A managed claimant's provider is the one its latest turn ran on; claims of unadmitted provider threads have none. */
const RUNNING_PROVIDER = (thread: string) => `(SELECT tt.harness_id FROM thread_turns tt WHERE tt.thread_id = ${thread} ORDER BY tt.turn_index DESC LIMIT 1)`;

export interface WorkbenchClaimedRoot {
  projectId: string;
  rootId: string;
  earliestClaimedDay: number;
}

const projectsParam = (projectIds: readonly string[] | null) => projectIds === null ? null : JSON.stringify(projectIds);
const claimDay = (now: number) => Math.floor(now / 86_400_000) * 86_400_000;

export default class WorkbenchClaimStatsRepository {
  private readonly identities: WorkbenchThreadIdentityRepository;

  constructor(private readonly database: Database.Database) {
    this.identities = new WorkbenchThreadIdentityRepository(database);
  }

  /** Renames only matter after a claim, so callers walk history only for these roots and days. */
  claimedRoots(projectIds: readonly string[] | null, startedAt: number, now: number): WorkbenchClaimedRoot[] {
    const rows = this.database.prepare(`
      SELECT project_id, root_id, MIN(claimed_day) earliest
      FROM git_claim_thread_file_days
      WHERE claimed_day BETWEEN @startedAt AND @endedAt
        AND (@projects IS NULL OR project_id IN (SELECT value FROM json_each(@projects)))
      GROUP BY project_id, root_id
      ORDER BY project_id, root_id
    `).all({ startedAt, endedAt: claimDay(now), projects: projectsParam(projectIds) }) as Array<{
      project_id: string; root_id: string; earliest: number;
    }>;
    return rows.map((row) => ({ projectId: row.project_id, rootId: row.root_id, earliestClaimedDay: row.earliest }));
  }

  /** The most contended files, each with its claiming threads ranked by lifetime token use. */
  hotspots(projectIds: readonly string[] | null, startedAt: number, now: number, renames: readonly WorkbenchGitClaimRename[] = []) {
    const params = { projects: projectsParam(projectIds), startedAt, endedAt: claimDay(now), renames: JSON.stringify(renames) };
    const files = `${CLAIM_IDENTITIES}, top AS MATERIALIZED (
      SELECT project_id, root_id, claimed_path, COUNT(DISTINCT claimant_key) thread_count
      FROM claims GROUP BY project_id, root_id, claimed_path
      ORDER BY thread_count DESC, claimed_path, project_id, root_id LIMIT 20
    )`;
    const rows = this.database.prepare(`${files} SELECT * FROM top`).all(params) as Array<{
      project_id: string; root_id: string; claimed_path: string; thread_count: number;
    }>;
    const claimants = this.database.prepare(`${files}, claimants AS (
        SELECT c.project_id, c.root_id, c.claimed_path, MAX(c.managed_id) managed_id
        FROM claims c JOIN top t ON t.project_id = c.project_id AND t.root_id = c.root_id AND t.claimed_path = c.claimed_path
        GROUP BY c.project_id, c.root_id, c.claimed_path, c.claimant_key
      )
      SELECT c.project_id, c.root_id, c.claimed_path, ${RUNNING_PROVIDER("c.managed_id")} harness, w.id thread_id,
        COALESCE(NULLIF(s.title, ''), NULLIF(w.title, '')) title,
        COALESCE((
          SELECT MAX(u.cumulative_total_tokens) FROM thread_turns tt JOIN thread_turn_usage u ON u.turn_id = tt.id
          WHERE tt.thread_id = c.managed_id
        ), 0) tokens
      FROM claimants c
      LEFT JOIN workbench_threads w ON w.id = c.managed_id
      LEFT JOIN workbench_thread_states s ON s.thread_id = w.id
    `).all(params) as Array<{
      project_id: string; root_id: string; claimed_path: string; harness: WorkbenchHarness | null;
      thread_id: string | null; title: string | null; tokens: number;
    }>;
    const fileKey = (projectId: string, rootId: string, path: string) => `${projectId}\0${rootId}\0${path}`;
    const threads = new Map<string, Array<{ harness: WorkbenchHarness | null; threadId: string | null; title: string | null; tokens: number }>>();
    for (const row of claimants) {
      const key = fileKey(row.project_id, row.root_id, row.claimed_path);
      threads.set(key, [...threads.get(key) ?? [], { harness: row.harness, threadId: row.thread_id, title: row.title, tokens: row.tokens }]);
    }
    return rows.map((row) => ({
      projectId: row.project_id, rootId: row.root_id, path: row.claimed_path, threadCount: row.thread_count,
      threads: (threads.get(fileKey(row.project_id, row.root_id, row.claimed_path)) ?? [])
        .sort((left, right) => right.tokens - left.tokens || (left.title ?? "").localeCompare(right.title ?? ""))
        .slice(0, 12),
    }));
  }

  read(request: WorkbenchClaimStatsRequest, now = Date.now(), renames: readonly WorkbenchGitClaimRename[] = []): WorkbenchClaimStatsResponse {
    const params = {
      projects: projectsParam([request.projectId]),
      startedAt: request.range === "all" ? 0 : statsRangeShape(request.range, now).startedAt,
      endedAt: claimDay(now),
      renames: JSON.stringify(renames),
    };
    const pageSize = WORKBENCH_CLAIM_STATS_PAGE_SIZE;
    const page = request.page;
    const file = request.file;
    if (file) {
      const target = renames.find((rename) => rename.projectId === request.projectId && rename.rootId === file.rootId && rename.from === file.path)?.to;
      const scoped = { ...params, rootId: file.rootId, path: target ?? file.path };
      const query = `${CLAIM_IDENTITIES}, selected AS (
        SELECT project_id, identity_id, MAX(managed_id) managed_id, MAX(claimed_day) last_day
        FROM claims WHERE root_id = @rootId AND claimed_path = @path
        GROUP BY project_id, claimant_key
      )`;
      const count = this.database.prepare(`${query} SELECT COUNT(*) count FROM selected`).get(scoped) as { count: number };
      const rows = this.database.prepare(`${query}
        SELECT c.identity_id, ${RUNNING_PROVIDER("c.managed_id")} harness_id, c.managed_id,
          COALESCE(NULLIF(s.title, ''), NULLIF(w.title, '')) title
        FROM selected c
        LEFT JOIN workbench_threads w ON w.id = c.managed_id AND w.project_id = c.project_id
        LEFT JOIN workbench_thread_states s ON s.thread_id = w.id
        ORDER BY c.last_day DESC, c.identity_id
        LIMIT @limit OFFSET @offset
      `).all({ ...scoped, limit: pageSize, offset: (page - 1) * pageSize }) as Array<{
        identity_id: string; harness_id: WorkbenchHarness | null; managed_id: WorkbenchThreadId | null; title: string | null;
      }>;
      return {
        kind: "threads", page, pages: Math.max(1, Math.ceil(count.count / pageSize)),
        rows: rows.map((row) => {
          const identity = row.managed_id
            ? this.identities.resolve({ threadId: row.managed_id, projectId: request.projectId })
            : null;
          return {
            threadId: identity?.threadId ?? row.identity_id, title: row.title, harness: row.harness_id,
            identity: identity ? "managed" as const : "provider" as const,
          };
        }),
      };
    }
    const count = this.database.prepare(`${CLAIM_IDENTITIES}
      SELECT COUNT(*) count FROM (SELECT root_id, claimed_path FROM claims GROUP BY root_id, claimed_path)
    `).get(params) as { count: number };
    const rows = this.database.prepare(`${CLAIM_IDENTITIES}
      SELECT root_id, claimed_path, COUNT(DISTINCT claimant_key) thread_count
      FROM claims GROUP BY root_id, claimed_path
      ORDER BY thread_count DESC, root_id, claimed_path
      LIMIT @limit OFFSET @offset
    `).all({ ...params, limit: pageSize, offset: (page - 1) * pageSize }) as Array<{
      root_id: string; claimed_path: string; thread_count: number;
    }>;
    return {
      kind: "files", page, pages: Math.max(1, Math.ceil(count.count / pageSize)),
      rows: rows.map((row) => ({ rootId: row.root_id, path: row.claimed_path, threadCount: row.thread_count })),
    };
  }
}
