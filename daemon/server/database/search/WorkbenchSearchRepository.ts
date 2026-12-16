/*
 * Exports:
 * - default WorkbenchSearchRepository: ranked workspace search over document names and the history index's thread narrative; thread hits
 *   follow the request's thread filter (unarchived by default) and page in score order when asked.
 */
import type Database from "better-sqlite3";
import WorkbenchProjectRepository from "../project/WorkbenchProjectRepository.ts";
import type WorkbenchHistoryIndex from "../history/WorkbenchHistoryIndex.ts";
import {
  historyAnyOf,
  historyClauseExpression,
  type NarrativeThreadMatch,
} from "../history/WorkbenchHistoryIndex.ts";
import {
  createSearchName,
  matchSearchName,
  parseSearchQuery,
  rankSearchCandidate,
  searchBodyQuality,
  searchCorrections,
  searchExcerpt,
  type SearchClause,
  type SearchName,
} from "./workbench-search-ranking.ts";

import {
  WORKBENCH_SEARCH_RESULT_LIMIT,
  arrangeWorkbenchSearchResults,
  type WorkbenchSearchCorrection,
  type WorkbenchSearchKind,
  type WorkbenchSearchRequest,
  type WorkbenchSearchResponse,
  type WorkbenchSearchResult,
  type WorkbenchSearchActionId,
  type WorkbenchSearchPlacementScope,
  type WorkbenchSearchThreadFilter,
} from "workbench-shared/workbench/search/workbench-search";

interface SearchDocumentRow {
  detail: string;
  kind: "action" | "file" | "project" | "projectSetting";
  project_id: string | null;
  target: string;
  title: string;
}

interface ThreadTitleRow {
  activity_at: number;
  harness_id: string;
  id: string;
  project_id: string;
  title: string;
}

interface Candidate {
  /** Documents sit mid-range; threads range from 1 to the max with freshness and current-project affinity. */
  lift: number;
  names: readonly SearchName[];
  result: WorkbenchSearchResult;
}

const THREAD_FRESHNESS_HALF_LIFE_MS = 14 * 86_400_000;
const THREAD_FRESHNESS_LIFT = 0.3;
const CURRENT_PROJECT_LIFT = 0.1;
const DOCUMENT_LIFT = 1.15;
const DIRECTORY_WEIGHT = 0.7;
const DESCRIPTION_WEIGHT = 0.5;

function documentNames(row: SearchDocumentRow): SearchName[] {
  switch (row.kind) {
    case "file": {
      const slash = Math.max(row.title.lastIndexOf("/"), row.title.lastIndexOf("\\"));
      return [
        createSearchName(row.title.slice(slash + 1), { initials: true }),
        createSearchName(row.title.slice(0, Math.max(0, slash)), { weight: DIRECTORY_WEIGHT }),
      ];
    }
    case "project":
      return [createSearchName(row.title), createSearchName(row.detail, { weight: DIRECTORY_WEIGHT })];
    case "projectSetting":
    case "action":
      return [createSearchName(row.title), createSearchName(row.detail, { weight: DESCRIPTION_WEIGHT })];
  }
}

export default class WorkbenchSearchRepository {
  /** Reads documents written by WorkbenchSearchDocumentRepository and narrative from the history index on this connection. */
  constructor(
    private readonly database: Database.Database,
    private readonly narrative: WorkbenchHistoryIndex,
    private readonly options: { now?(): number } = {},
  ) {}

  search(request: WorkbenchSearchRequest): WorkbenchSearchResponse {
    const projects = new WorkbenchProjectRepository(this.database);
    const projectId = request.projectId === null ? null : projects.resolveStoredReference(request.projectId);
    const clauses = parseSearchQuery(request.query);
    const positives = clauses.filter(clause => !clause.excluded);
    const negatives = clauses.filter(clause => clause.excluded);
    const paged = request.offset !== undefined || request.limit !== undefined;
    const wanted = (kind: WorkbenchSearchKind) => paged ? kind === "thread" : !request.kinds || request.kinds.includes(kind);
    const candidates = [
      ...this.readDocuments(projectId).flatMap(row => {
        const result = this.toDocumentResult(row, projectId);
        if (!result || !wanted(result.kind)
          || (!positives.length && (result.kind === "file" || result.kind === "projectSetting"))) return [];
        return [{ lift: DOCUMENT_LIFT, names: documentNames(row), result }];
      }),
      ...!wanted("thread") ? [] : this.readThreadTitles(request.threads ?? {}, projects)
        .filter(row => !request.projectOnly || !projectId || row.project_id === projectId)
        .map(row => this.toThreadCandidate(row, projectId)),
    ];
    const offset = request.offset ?? 0;
    const limit = request.limit ?? WORKBENCH_SEARCH_RESULT_LIMIT;
    let more = false;
    const arrange = <Result extends WorkbenchSearchResult>(results: readonly Result[]) => {
      if (!paged) return arrangeWorkbenchSearchResults(results, result => result, request.kinds).slice(0, WORKBENCH_SEARCH_RESULT_LIMIT);
      const ordered = results.map((result, index) => ({ index, result }))
        .sort((left, right) => (right.result.score ?? 0) - (left.result.score ?? 0) || left.index - right.index)
        .map(({ result }) => result);
      more = ordered.length > offset + limit;
      return ordered.slice(offset, offset + limit);
    };
    const page = (response: WorkbenchSearchResponse): WorkbenchSearchResponse => paged ? { ...response, more } : response;

    const excludedThreads = new Set(negatives.flatMap(clause => {
      const expression = historyClauseExpression(clause);
      return expression ? [...this.narrative.matchThreads(expression).keys()] : [];
    }));
    const included = candidates.filter(candidate => !negatives.some(clause => matchSearchName(clause, candidate.names) > 0)
      && !(candidate.result.kind === "thread" && excludedThreads.has(candidate.result.threadId)));

    if (!positives.length) {
      return page({ results: arrange(included.map(candidate => ({
        ...candidate.result,
        score: candidate.result.kind === "thread" ? 0.99 * candidate.lift / (1 + THREAD_FRESHNESS_LIFT + CURRENT_PROJECT_LIFT) : 0,
      }))) });
    }

    const nameEvidence = included.map(candidate => positives.map(clause => matchSearchName(clause, candidate.names)));
    const narrative = this.matchNarrative(positives, included, nameEvidence);

    const ranked: Array<WorkbenchSearchResult & { messageKey: number | null }> = [];
    for (const [candidateIndex, candidate] of included.entries()) {
      const threadId = candidate.result.kind === "thread" ? candidate.result.threadId : null;
      const together = threadId ? narrative.together.get(threadId) : undefined;
      // Without one message holding every clause, the excerpt shows the message best for the most clauses.
      const votes = new Map<number, number>();
      const evidence = positives.map((_, index) => {
        const match = threadId ? narrative.clauses[index]!.get(threadId) : undefined;
        const body = match ? searchBodyQuality(match.rank) : 0;
        if (match) votes.set(match.messageKey, (votes.get(match.messageKey) ?? 0) + 1 + body);
        return { body, name: nameEvidence[candidateIndex]![index]! };
      });
      const messageKey = together?.messageKey
        ?? [...votes].reduce<[number, number] | null>((best, vote) => !best || vote[1] > best[1] ? vote : best, null)?.[0]
        ?? null;
      const score = rankSearchCandidate(positives, evidence, {
        lift: candidate.lift, together: together ? searchBodyQuality(together.rank) : 0,
      });
      if (score === null) continue;
      // Shorter paths win otherwise-equal file matches.
      const tieBreak = candidate.result.kind === "file" ? candidate.result.path.length * 1e-7 : 0;
      ranked.push({ ...candidate.result, messageKey, score: score - tieBreak });
    }

    const results = arrange(ranked).map(({ messageKey, ...result }) => {
      if (result.kind !== "thread" || messageKey === null) return result;
      const message = this.narrative.readMessage(messageKey);
      return message?.text ? {
        ...result,
        excerpt: { role: message.role === "user" ? "user" as const : "agent" as const, text: searchExcerpt(message.text, narrative.needles) },
      } : result;
    });
    return page(narrative.corrections.length ? { corrections: narrative.corrections, results } : { results });
  }

  /**
   * Per-clause best message per thread, plus the best message holding every clause at once.
   * A clause the index cannot find directly retries as a fragment of squashed identifiers, then, when nothing
   * anywhere matched it, as nearby spellings; corrected spellings also rescore names.
   */
  private matchNarrative(positives: readonly SearchClause[], included: readonly Candidate[], nameEvidence: number[][]) {
    const needles = positives.flatMap(clause => [clause.value, ...clause.tokens]);
    const corrections: WorkbenchSearchCorrection[] = [];
    const expressions = positives.map(historyClauseExpression);
    const clauses = positives.map((clause, index) => {
      let matches = expressions[index] ? this.narrative.matchThreads(expressions[index]) : new Map<string, NarrativeThreadMatch>();
      if (matches.size || clause.kind !== "word") return matches;
      const fragment = clause.tokens.join("");
      const containing = fragment.length >= 4 ? this.narrative.vocabularyContaining(fragment, { narrative: true }) : [];
      if (containing.length) {
        expressions[index] = historyAnyOf(containing);
        needles.push(fragment);
        return this.narrative.matchThreads(expressions[index]);
      }
      if (nameEvidence.some(evidence => evidence[index]! > 0) || clause.tokens.length !== 1) return matches;
      const nearby = searchCorrections(clause.value, [
        ...this.narrative.vocabularyNear(clause.value, { narrative: true }),
        ...included.flatMap(candidate => candidate.names.flatMap(name => name.tokens.map(term => ({ frequency: 1, term })))),
      ]);
      if (!nearby.length) return matches;
      const corrected = new Set(nearby);
      included.forEach((candidate, candidateIndex) => {
        nameEvidence[candidateIndex]![index] = matchSearchName(clause, candidate.names, corrected);
      });
      needles.push(...nearby);
      expressions[index] = historyAnyOf(nearby);
      corrections.push({ from: clause.value, to: nearby[0]! });
      matches = this.narrative.matchThreads(expressions[index]);
      return matches;
    });
    const present = expressions.filter((expression): expression is string => expression !== null);
    const together = present.length > 1 && present.length === positives.length
      ? this.narrative.matchThreads(present.map(expression => `(${expression})`).join(" AND "))
      : new Map<string, NarrativeThreadMatch>();
    return { clauses, corrections, needles, together };
  }

  private toThreadCandidate(row: ThreadTitleRow, projectId: string | null): Candidate {
    const age = Math.max(0, (this.options.now?.() ?? Date.now()) - row.activity_at);
    return {
      lift: 1 + THREAD_FRESHNESS_LIFT * 2 ** (-age / THREAD_FRESHNESS_HALF_LIFE_MS)
        + (row.project_id === projectId ? CURRENT_PROJECT_LIFT : 0),
      names: [createSearchName(row.title)],
      result: {
        detail: "", harnessId: row.harness_id, id: `thread:${row.id}`, kind: "thread",
        projectId: row.project_id, threadId: row.id, title: row.title,
      },
    };
  }

  private readDocuments(projectId: string | null) {
    return this.database.prepare(`
      SELECT detail, kind, project_id, target, title
      FROM workbench_search_documents
      WHERE kind IN ('action', 'project')
         OR (? IS NOT NULL AND kind = 'projectSetting')
         OR (? IS NOT NULL AND kind = 'file' AND project_id = ?)
    `).all(projectId, projectId, projectId) as SearchDocumentRow[];
  }

  /** Archive placement lives on top-level state, threads without one fall back to their own flag; unplaced threads count as top-level. */
  private readThreadTitles(filter: WorkbenchSearchThreadFilter, projects: WorkbenchProjectRepository) {
    const where: string[] = [];
    const parameters: unknown[] = [];
    const placement = (column: string, scope: WorkbenchSearchPlacementScope) => {
      if (scope !== "include") where.push(`${column} = ${scope === "only" ? 1 : 0}`);
    };
    placement("COALESCE(top_state.archived, threads.archived)", filter.archived ?? "exclude");
    placement("COALESCE(lifecycle.settled, 0)", filter.settled ?? "include");
    if (filter.subagents === false) where.push("COALESCE(state.thread_kind, 'topLevel') = 'topLevel'");
    if (filter.lifecycle) {
      where.push(`lifecycle.lifecycle_kind IN (${filter.lifecycle.map(() => "?").join(", ")})`);
      parameters.push(...filter.lifecycle);
    }
    if (filter.projectIds) {
      const ids = filter.projectIds.map(id => projects.resolveStoredReference(id));
      where.push(`threads.project_id IN (${ids.map(() => "?").join(", ")})`);
      parameters.push(...ids);
    }
    if (filter.activeSince !== undefined) { where.push("threads.activity_at >= ?"); parameters.push(filter.activeSince); }
    if (filter.activeUntil !== undefined) { where.push("threads.activity_at <= ?"); parameters.push(filter.activeUntil); }
    return this.database.prepare(`
      SELECT
        threads.id,
        threads.project_id,
        threads.title,
        threads.activity_at,
        COALESCE((
          SELECT turns.harness_id
          FROM thread_turns AS turns
          WHERE turns.thread_id = threads.id
          ORDER BY turns.turn_index
          LIMIT 1
        ), 'codex') AS harness_id
      FROM workbench_threads AS threads
      LEFT JOIN workbench_top_level_thread_states AS top_state ON top_state.thread_id = threads.id
      LEFT JOIN workbench_thread_states AS state ON state.thread_id = threads.id
      LEFT JOIN workbench_thread_lifecycle AS lifecycle ON lifecycle.thread_id = threads.id
      ${where.length ? `WHERE ${where.join(" AND ")}` : ""}
      ORDER BY threads.activity_at DESC
    `).all(...parameters) as ThreadTitleRow[];
  }

  private toDocumentResult(row: SearchDocumentRow, projectId: string | null): WorkbenchSearchResult | null {
    switch (row.kind) {
      case "action":
        return { actionId: row.target as WorkbenchSearchActionId, detail: row.detail, id: `action:${row.target}`, kind: "action", title: row.title };
      case "project":
        return { detail: row.detail, id: `project:${row.target}`, kind: "project", projectId: row.target, title: row.title };
      case "projectSetting":
        return projectId ? { detail: row.detail, id: `setting:${row.target}`, kind: "projectSetting", projectId, settingKey: row.target, title: row.title } : null;
      case "file": {
        if (!row.project_id) return null;
        const slash = row.target.lastIndexOf("/");
        return {
          detail: row.target.slice(0, Math.max(0, slash)), id: `file:${row.project_id}:${row.target}`, kind: "file",
          path: row.target, projectId: row.project_id, title: row.target.slice(slash + 1),
        };
      }
    }
  }
}
