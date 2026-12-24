/*
 * Exports:
 * - default WorkbenchThreadStateRelationalRepository: own scoped relational reads, which leave out (never remove) a thread they
 *   cannot decode, and affected-fact writes.
 */
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import type Database from "better-sqlite3";
import type { DaemonId, DraftId, ProjectId, WorkbenchThreadId, WorkbenchTurnId } from "workbench-shared/workbench/identity";
import {
  hasWorkbenchThreadDraftContent,
  WorkbenchComposerProfileSelectionSchema,
  WorkbenchThreadDraftSchema,
  WorkbenchHarnessSchema,
  settleWorkbenchQuestionnaireWait,
  WorkbenchThreadLifecycleSchema,
  getWorkbenchLifecycleTurnId,
  createWorkbenchProjectThreadSummary,
  type WorkbenchComposerProfileSelectionState,
  type WorkbenchThreadLifecycle,
} from "workbench-shared/workbench/thread/thread-state";
import WorkbenchThreadIdentityRepository, { threadProviderSql } from "../thread-identity/WorkbenchThreadIdentityRepository.ts";
import WorkbenchProjectRepository from "../project/WorkbenchProjectRepository.ts";
import WorkbenchThreadStateGitRepository, { type WorkbenchThreadGitCommitTime } from "./WorkbenchThreadStateGitRepository.ts";
import WorkbenchThreadStateQuestionnaireRepository from "./WorkbenchThreadStateQuestionnaireRepository.ts";
import type {
  WorkbenchStoredThreadDraft, WorkbenchThreadRecordQuery, WorkbenchThreadStateCommit,
  WorkbenchThreadStateProjectDocument,
} from "./workbench-thread-state-persistence.ts";
import { projectWorkbenchThreadStateEntry, type WorkbenchThreadStateRecord } from "../../thread/workbench-thread-state-record.ts";
import type { WorkbenchHarness } from "workbench-shared/types";
import type { WorkbenchStoredThreadTitleHistory } from "../../thread/WorkbenchThreadStateStore.ts";
import WorkbenchThreadStateLayoutRepository, { type WorkbenchThreadLayoutOwner } from "./WorkbenchThreadStateLayoutRepository.ts";
import { decodeProfileRow, profileRow } from "./composer-profile-storage.ts";

type SqlValue = string | number | null;
type SqlRow = Record<string, SqlValue>;
type ProfileRow = ReturnType<typeof profileRow> & { thread_id: string };
type TitleRow = { thread_id: string; title: string; used_at: number };

interface ThreadStateRow {
  thread_id: WorkbenchThreadId;
  thread_kind: "topLevel" | "subagent";
  provider_id: string | null;
  title: string;
  activity_at: number;
  provider_observed: 0 | 1;
  project_id: ProjectId;
  archived: 0 | 1 | null;
  order_at: number | null;
  parent_thread_id: WorkbenchThreadId | null;
  parent_daemon_id: DaemonId | null;
  parent_hostname: string | null;
  cwd: string | null;
  name: string | null;
  profile_id: string | null;
  profile_name: string | null;
  direct_subagent_index: number | null;
  created_at: number | null;
  updated_at: number | null;
  child_pinned: 0 | 1 | null;
  lifecycle_kind: WorkbenchThreadLifecycle["kind"] | null;
  reason: WorkbenchThreadLifecycle["reason"] | null;
  settled: 0 | 1 | null;
  turn_id: WorkbenchTurnId | null;
  request_key: string | null;
  agent_status: "working" | "completed" | "blocked" | null;
  error_text: string | null;
  resume_at: number | null;
  resume_when_reachable: 0 | 1 | null;
  task_slice_id: string | null;
  settled_at: number | null;
  git_history_cleaned_at: number | null;
  mcp_generation: string | null;
  promoted_from: WorkbenchThreadId | null;
}

/** Where each project-level composer selection is stored. */
const PROJECT_PROFILE_TABLES = {
  "new-thread": "workbench_project_thread_profiles",
  "task-slice": "workbench_project_task_slice_profiles",
} as const;

// A subagent's state lives in exactly one of the local or remote-parent tables; `child` reads whichever holds it.
const SELECT_THREAD_STATES = `
  SELECT state.*, ${threadProviderSql("state.thread_id")} AS provider_id, thread.project_id, top.archived, top.order_at,
    child.parent_thread_id, child.parent_daemon_id, child.parent_hostname, child.cwd, agent.name, child.profile_id,
    child.profile_name, child.direct_subagent_index, child.created_at, child.updated_at, child.pinned AS child_pinned,
    lifecycle.lifecycle_kind, lifecycle.reason, lifecycle.settled, lifecycle.turn_id,
    lifecycle.request_key, lifecycle.agent_status, lifecycle.error_text, lifecycle.resume_at, lifecycle.resume_when_reachable,
    lifecycle.task_slice_id, retention.settled_at, retention.git_history_cleaned_at, retention.mcp_generation,
    promotion.parent_thread_id AS promoted_from
  FROM workbench_thread_states state
  JOIN workbench_threads thread ON thread.id = state.thread_id
  LEFT JOIN workbench_thread_lifecycle lifecycle ON lifecycle.thread_id = state.thread_id
  LEFT JOIN workbench_top_level_thread_states top ON top.thread_id = state.thread_id
  LEFT JOIN (
    SELECT thread_id, parent_thread_id, NULL AS parent_daemon_id, NULL AS parent_hostname, cwd, profile_id, profile_name,
      direct_subagent_index, created_at, updated_at, pinned
    FROM workbench_subagent_thread_states
    UNION ALL
    SELECT thread_id, parent_thread_id, parent_daemon_id, parent_hostname, cwd, profile_id, profile_name,
      direct_subagent_index, created_at, updated_at, pinned
    FROM workbench_remote_subagent_thread_states
  ) child ON child.thread_id = state.thread_id
  LEFT JOIN workbench_thread_agent_names agent ON agent.thread_id = state.thread_id
  LEFT JOIN workbench_thread_retention retention ON retention.thread_id = state.thread_id
  LEFT JOIN workbench_thread_promotions promotion ON promotion.thread_id = state.thread_id
`;

const UNFINISHED_CHILD = `EXISTS (
  SELECT 1 FROM workbench_subagent_thread_states child_state
  JOIN workbench_thread_lifecycle child_lifecycle ON child_lifecycle.thread_id = child_state.thread_id
  JOIN workbench_thread_states child_observation ON child_observation.thread_id = child_state.thread_id
  WHERE child_state.parent_thread_id = state.thread_id AND child_lifecycle.settled = 0 AND child_observation.provider_observed = 1
    AND child_lifecycle.lifecycle_kind IN ('working', 'needsAttention')
)`;

export default class WorkbenchThreadStateRelationalRepository {
  private readonly database: Database.Database;
  private readonly git: WorkbenchThreadStateGitRepository;
  private readonly questionnaires: WorkbenchThreadStateQuestionnaireRepository;
  private readonly layouts: WorkbenchThreadStateLayoutRepository;
  private readonly projects: WorkbenchProjectRepository;

  constructor(
    database: Database.Database,
    private readonly threadIdentity = new WorkbenchThreadIdentityRepository(database),
    /** Names stored facts reads leave out because they cannot be decoded. */
    private readonly warn: (detail: string) => void = console.warn,
  ) {
    this.database = database;
    this.projects = new WorkbenchProjectRepository(database);
    this.git = new WorkbenchThreadStateGitRepository(database, warn);
    this.questionnaires = new WorkbenchThreadStateQuestionnaireRepository(database);
    this.layouts = new WorkbenchThreadStateLayoutRepository(database, {
      resolveThread: (projectId, threadId, nativeHarness) => {
        const identity = this.threadIdentity.resolve({ projectId, threadId, ...(nativeHarness ? { harness: nativeHarness } : {}) });
        if (!identity) throw new Error("Layout references an unresolved canonical thread.");
        return identity.threadId;
      },
      readThread: (threadId) => {
        const identity = this.threadIdentity.resolve({ threadId });
        if (!identity) throw new Error("Layout references an unresolved canonical thread.");
        return { threadId: identity.threadId, projectId: identity.projectId };
      },
    });
  }

  readLayout(owner: WorkbenchThreadLayoutOwner) {
    if (owner.kind === "project") owner = { ...owner, projectId: this.projects.requireStoredReference(owner.projectId) };
    return this.layouts.read(owner);
  }

  readProject(projectId: ProjectId): WorkbenchThreadStateProjectDocument {
    projectId = this.projects.requireStoredReference(projectId);
    return this.database.transaction(() => {
      const committed = this.git.readCommittedThreadIds(projectId);
      return {
        version: 4 as const,
        records: this.readRecords({ selection: "project", projectId }).map(record => (
          record.entryKind === "thread" && committed.has(record.threadId) ? { ...record, hasAcceptedCommits: true as const } : record
        )),
        drafts: this.readDrafts(projectId).map(({ draft, pinned, snoozed }) => ({ ...draft, pinned, snoozed })),
        newThreadProfile: this.readProjectProfile(projectId),
        taskSliceProfile: this.readProjectProfile(projectId, "task-slice"),
        displayOrder: this.layouts.read({ kind: "project", projectId })?.displayOrder ?? {},
      };
    })();
  }

  /** Permanent accepted commits of the selected threads only; project reads never carry them. */
  readGitCommits(threadIds: readonly WorkbenchThreadId[]) {
    const history = this.git.readCommits(threadIds);
    return threadIds.flatMap(threadId => {
      const commits = history.get(threadId);
      return commits ? [{ commits, threadId }] : [];
    });
  }

  /** `readGitCommits` without commit messages, for counting and grouping. */
  readGitCommitRefs(threadIds: readonly WorkbenchThreadId[]) {
    const history = this.git.readCommitRefs(threadIds);
    return threadIds.flatMap(threadId => {
      const commits = history.get(threadId);
      return commits ? [{ commits, threadId }] : [];
    });
  }

  recordGitCommitTimes(threadId: WorkbenchThreadId, times: readonly WorkbenchThreadGitCommitTime[]) {
    this.git.recordCommitTimes(threadId, times);
  }

  findGitCommitOwners(projectId: ProjectId, commitShas: readonly string[]) {
    return this.git.findCommitOwners(this.projects.requireStoredReference(projectId), commitShas);
  }

  readTitleHistories(projectId: ProjectId): WorkbenchStoredThreadTitleHistory[] {
    projectId = this.projects.requireStoredReference(projectId);
    const rows = this.database.prepare(`
      SELECT title.thread_id, title.title, title.used_at
      FROM workbench_thread_title_history title
      JOIN workbench_threads thread ON thread.id = title.thread_id
      WHERE thread.project_id = ? ORDER BY title.used_at DESC, title.title
    `).all(projectId) as Array<{ thread_id: WorkbenchThreadId; title: string; used_at: number }>;
    const histories = new Map<string, WorkbenchStoredThreadTitleHistory>();
    for (const row of rows) {
      let history = histories.get(row.thread_id);
      if (!history) {
        history = { threadId: row.thread_id, titles: [] };
        histories.set(row.thread_id, history);
      }
      history.titles.push({ title: row.title, usedAt: row.used_at });
    }
    return [...histories.values()];
  }

  writeProject(projectId: ProjectId, document: WorkbenchThreadStateProjectDocument, titleHistories?: readonly WorkbenchStoredThreadTitleHistory[]) {
    this.database.transaction(() => {
      projectId = this.projects.requireStoredReference(projectId);
      for (const record of document.records) {
        const identity = this.threadIdentity.resolve({ projectId, threadId: record.threadId });
        if (!identity || identity.threadId !== record.threadId) throw new Error("Project state requires a canonical thread in its project.");
      }
      if (document.drafts.some(draft => this.projects.resolveStoredReference(draft.projectId) !== projectId)) throw new Error("Draft belongs to another project.");
      const retainedThreads = new Set(document.records.map(record => record.threadId));
      const absentThreads = (this.database.prepare(`
        SELECT state.thread_id FROM workbench_thread_states state
        JOIN workbench_threads thread ON thread.id = state.thread_id WHERE thread.project_id = ?
      `).all(projectId) as Array<{ thread_id: WorkbenchThreadId }>)
        .filter(row => !retainedThreads.has(row.thread_id)).map(row => row.thread_id);
      // Reads leave out threads they cannot decode, so a document lacking one never removes it.
      const removedThreads = this.readRecords({ selection: "threads", threadIds: absentThreads }).map(record => record.threadId);
      const retainedDrafts = new Set(document.drafts.map(draft => draft.draftId));
      const removedDrafts = (this.database.prepare("SELECT draft_id FROM workbench_thread_drafts WHERE project_id = ?")
        .all(projectId) as Array<{ draft_id: DraftId }>)
        .filter(row => !retainedDrafts.has(row.draft_id));
      this.commit({
        records: document.records,
        drafts: document.drafts.map(({ pinned, snoozed, ...draft }) => ({ draft, pinned, snoozed })),
        projectProfiles: [
          { projectId, slot: "new-thread", profile: document.newThreadProfile },
          ...(document.taskSliceProfile !== undefined ? [{ projectId, slot: "task-slice" as const, profile: document.taskSliceProfile }] : []),
        ],
        layouts: [{ owner: { kind: "project", projectId }, revision: 0, displayOrder: document.displayOrder }],
        deletedThreadIds: removedThreads,
      });
      for (const { draft_id: draftId } of removedDrafts) {
        this.layouts.removeDraft(projectId, draftId);
        this.database.prepare("DELETE FROM workbench_thread_drafts WHERE project_id = ? AND draft_id = ?").run(projectId, draftId);
      }
      if (titleHistories !== undefined) {
        const desired = new Map<string, Map<string, number>>();
        for (const history of titleHistories) {
          const identity = this.threadIdentity.resolve({ projectId, threadId: history.threadId });
          if (!identity || identity.threadId !== history.threadId) throw new Error("Title history requires a canonical thread in its project.");
          const titles = new Map(history.titles.map(entry => [entry.title, entry.usedAt]));
          if (desired.has(identity.threadId) || titles.size !== history.titles.length
            || history.titles.some(entry => !Number.isSafeInteger(entry.usedAt) || entry.usedAt < 0)) throw new Error("Title history contains invalid or duplicate facts.");
          desired.set(identity.threadId, titles);
        }
        const existing = this.database.prepare(`
          SELECT title.thread_id, title.title FROM workbench_thread_title_history title
          JOIN workbench_threads thread ON thread.id = title.thread_id WHERE thread.project_id = ?
        `).all(projectId) as Array<{ thread_id: string; title: string }>;
        for (const row of existing) {
          if (!desired.get(row.thread_id)?.has(row.title)) this.database.prepare("DELETE FROM workbench_thread_title_history WHERE thread_id = ? AND title = ?")
            .run(row.thread_id, row.title);
        }
        for (const [threadId, titles] of desired) for (const [title, usedAt] of titles) {
          this.writeDomainFact("workbench_thread_title_history", ["thread_id", "title"], { thread_id: threadId, title, used_at: usedAt });
        }
      }
    })();
  }

  commit(changes: WorkbenchThreadStateCommit) {
    this.database.transaction(() => {
      changes = {
        ...changes,
        ...(changes.projectId === undefined ? {} : { projectId: this.projects.requireStoredReference(changes.projectId) }),
        ...(changes.drafts ? { drafts: changes.drafts.map(stored => ({
          ...stored, draft: { ...stored.draft, projectId: this.projects.requireStoredReference(stored.draft.projectId) },
        })) } : {}),
        ...(changes.projectProfiles ? { projectProfiles: changes.projectProfiles.map(profile => ({
          ...profile, projectId: this.projects.requireStoredReference(profile.projectId),
        })) } : {}),
        ...(changes.layouts ? { layouts: changes.layouts.map(layout => ({
          ...layout, owner: layout.owner.kind === "project"
            ? { ...layout.owner, projectId: this.projects.requireStoredReference(layout.owner.projectId) } : layout.owner,
        })) } : {}),
      };
      if (changes.projectId !== undefined) {
        const projectId = changes.projectId;
        for (const threadId of [
          ...(changes.records ?? []).map(record => record.threadId),
          ...(changes.deletedThreadIds ?? []),
        ]) {
          const identity = this.threadIdentity.resolve({ projectId, threadId });
          if (!identity || identity.threadId !== threadId) throw new Error("Project state requires a canonical thread in its project.");
        }
        if (changes.drafts?.some(({ draft }) => draft.projectId !== projectId)
          || changes.projectProfiles?.some(profile => profile.projectId !== projectId)
          || changes.layouts?.some(({ owner }) => owner.kind !== "project" || owner.projectId !== projectId)) {
          throw new Error("Changed facts belong to another project.");
        }
      }
      this.writeDrafts(changes.drafts ?? []);
      this.writeRecords(changes.records ?? [], new Set(changes.promotedThreadIds ?? []));
      for (const { projectId, slot, profile } of changes.projectProfiles ?? []) {
        const table = PROJECT_PROFILE_TABLES[slot];
        if (profile) {
          this.database.prepare("INSERT OR IGNORE INTO workbench_harnesses(id) VALUES (?)").run(profile.settings.harness);
          this.writeDomainFact(table, ["project_id"], {
            project_id: projectId, ...profileRow(WorkbenchComposerProfileSelectionSchema.parse(profile)),
          });
        } else {
          this.database.prepare(`DELETE FROM ${table} WHERE project_id = ?`).run(projectId);
        }
      }
      for (const layout of changes.layouts ?? []) {
        this.layouts.replace(layout.owner, layout.revision, layout.displayOrder);
      }
      for (const draftId of changes.deletedDraftIds ?? []) {
        const draft = this.database.prepare("SELECT project_id FROM workbench_thread_drafts WHERE draft_id = ?")
          .get(draftId) as { project_id: ProjectId } | undefined;
        if (changes.projectId !== undefined && draft?.project_id !== changes.projectId) continue;
        if (draft) this.layouts.removeDraft(draft.project_id, draftId);
        this.database.prepare("DELETE FROM workbench_thread_drafts WHERE draft_id = ?").run(draftId);
      }
      for (const threadId of changes.deletedThreadIds ?? []) {
        this.database.prepare("DELETE FROM workbench_thread_states WHERE thread_id = ?").run(threadId);
      }
    })();
  }

  readProjectProfile(projectId: ProjectId, slot: keyof typeof PROJECT_PROFILE_TABLES = "new-thread"): WorkbenchComposerProfileSelectionState | null {
    projectId = this.projects.requireStoredReference(projectId);
    const profile = this.database.prepare(`SELECT * FROM ${PROJECT_PROFILE_TABLES[slot]} WHERE project_id = ?`)
      .get(projectId) as Record<string, SqlValue> | undefined;
    return profile ? decodeProfileRow(profile) : null;
  }

  readDrafts(projectId: ProjectId): WorkbenchStoredThreadDraft[] {
    projectId = this.projects.requireStoredReference(projectId);
    const rows = this.database.prepare(`
      SELECT * FROM workbench_thread_drafts WHERE project_id = ? ORDER BY updated_at DESC, draft_id
    `).all(projectId) as Array<Record<string, SqlValue>>;
    const attachmentRows = this.database.prepare(`
      SELECT draft_id, attachment_index, attachment_id, url FROM workbench_thread_draft_attachments
      WHERE draft_id IN (SELECT id FROM workbench_thread_drafts WHERE project_id = ?) ORDER BY attachment_index
    `).all(projectId) as Array<{ draft_id: string; attachment_index: number; attachment_id: string; url: string }>;
    const byDraft = Map.groupBy(attachmentRows, row => row.draft_id);
    return rows.map((row) => {
      const attachments = byDraft.get(String(row.id)) ?? [];
      return {
        pinned: Boolean(row.pinned), snoozed: Boolean(row.snoozed),
        draft: WorkbenchThreadDraftSchema.parse({
          draftId: row.draft_id, projectId: row.project_id,
          prompt: row.prompt, profileId: row.profile_id,
          composerSettings: {
            harness: row.harness_id, agentPath: row.agent_path,
            model: row.model, reasoningEffort: row.reasoning_effort, serviceTier: row.service_tier,
            ...(row.context_window_tokens !== null ? { contextWindowTokens: row.context_window_tokens as number } : {}),
          },
          clientUpdatedAt: row.client_updated_at, createdAt: row.created_at, updatedAt: row.updated_at,
          attachments: attachments.map((attachment, index) => {
            if (attachment.attachment_index !== index) throw new Error("Draft has incomplete attachment ordering.");
            return { id: attachment.attachment_id, url: attachment.url };
          }),
        }),
      };
    });
  }

  writeDrafts(drafts: readonly WorkbenchStoredThreadDraft[]) {
    this.database.transaction(() => {
      for (const stored of drafts) {
        const draft = WorkbenchThreadDraftSchema.parse(stored.draft);
        if (!hasWorkbenchThreadDraftContent(draft)) throw new Error("Draft requires prompt or attachment content.");
        draft.projectId = this.projects.requireStoredReference(draft.projectId);
        this.database.prepare("INSERT OR IGNORE INTO workbench_harnesses(id) VALUES (?)").run(draft.composerSettings.harness);
        const previous = this.database.prepare("SELECT id FROM workbench_thread_drafts WHERE draft_id = ?")
          .get(draft.draftId) as { id: string } | undefined;
        const id = previous?.id ?? randomUUID();
        this.writeDomainFact("workbench_thread_drafts", ["id"], {
          id, draft_id: draft.draftId, project_id: draft.projectId, harness_id: draft.composerSettings.harness,
          prompt: draft.prompt, profile_id: draft.profileId, agent_path: draft.composerSettings.agentPath,
          model: draft.composerSettings.model,
          reasoning_effort: draft.composerSettings.reasoningEffort, service_tier: draft.composerSettings.serviceTier,
          context_window_tokens: draft.composerSettings.contextWindowTokens ?? null,
          pinned: Number(stored.pinned), snoozed: Number(stored.snoozed), client_updated_at: draft.clientUpdatedAt,
          created_at: draft.createdAt, updated_at: draft.updatedAt,
        });
        const previousAttachments = this.database.prepare(`
          SELECT attachment_id, url FROM workbench_thread_draft_attachments WHERE draft_id = ? ORDER BY attachment_index
        `).all(id) as Array<{ attachment_id: string; url: string }>;
        if (isDeepStrictEqual(previousAttachments.map((attachment) => ({
          id: attachment.attachment_id, url: attachment.url,
        })), draft.attachments)) continue;
        this.database.prepare("DELETE FROM workbench_thread_draft_attachments WHERE draft_id = ?").run(id);
        const insert = this.database.prepare(`
          INSERT INTO workbench_thread_draft_attachments(draft_id, attachment_index, attachment_id, url) VALUES (?, ?, ?, ?)
        `);
        draft.attachments.forEach((attachment, index) => insert.run(id, index, attachment.id, attachment.url));
      }
    })();
  }

  readRecords(query: WorkbenchThreadRecordQuery): WorkbenchThreadStateRecord[] {
    if ("projectId" in query && query.projectId !== undefined) query = { ...query, projectId: this.projects.requireStoredReference(query.projectId) };
    const parameters: Array<string | number> = [];
    let where: string;
    switch (query.selection) {
      case "working":
        where = "lifecycle.lifecycle_kind = 'working' AND lifecycle.settled = 0";
        if (query.provider !== undefined) {
          where += ` AND ${threadProviderSql("state.thread_id")} = ?`;
          parameters.push(query.provider);
        }
        break;
      case "threads":
        if (!query.threadIds.length) return [];
        where = `state.thread_id IN (${query.threadIds.map(() => "?").join(",")})`;
        parameters.push(...query.threadIds);
        if (query.projectId !== undefined) {
          where += " AND thread.project_id = ?";
          parameters.push(query.projectId);
        }
        break;
      case "children":
        where = "child.parent_thread_id = ?";
        parameters.push(query.parentThreadId);
        break;
      case "parentStatus":
        if (!query.parentThreadIds.length) return [];
        where = `child.parent_thread_id IN (${query.parentThreadIds.map(() => "?").join(",")})
          AND state.provider_observed = 1 AND lifecycle.settled = 0 AND lifecycle.lifecycle_kind IN ('working', 'needsAttention')`;
        parameters.push(...query.parentThreadIds);
        break;
      case "live":
        where = `thread.project_id = ? AND (
          (top.archived = 0 AND (state.provider_observed = 1 OR lifecycle.settled = 1) AND (
            lifecycle.settled = 0
            OR (lifecycle.lifecycle_kind = 'completed' AND ${UNFINISHED_CHILD})
          ))
          OR (state.thread_kind = 'subagent' AND state.provider_observed = 1 AND lifecycle.settled = 0
            AND lifecycle.lifecycle_kind IN ('working', 'needsAttention') AND EXISTS (
            SELECT 1 FROM workbench_top_level_thread_states parent
            JOIN workbench_thread_lifecycle parent_lifecycle ON parent_lifecycle.thread_id = parent.thread_id
            JOIN workbench_thread_states parent_observation ON parent_observation.thread_id = parent.thread_id
            WHERE parent.thread_id = child.parent_thread_id AND parent.archived = 0
              AND (parent_observation.provider_observed = 1 OR parent_lifecycle.settled = 1)
              AND (parent_lifecycle.settled = 0 OR parent_lifecycle.lifecycle_kind = 'completed')
          ))
        )`;
        parameters.push(query.projectId);
        break;
      case "project":
        where = "thread.project_id = ?";
        parameters.push(query.projectId);
        break;
      case "gitRetention":
        where = `thread.project_id = ? AND lifecycle.settled = 1 AND retention.settled_at <= ?
          AND (retention.git_history_cleaned_at IS NULL OR retention.git_history_cleaned_at < retention.settled_at)`;
        parameters.push(query.projectId, query.settledBefore);
        break;
    }
    const rows = this.database.prepare(`${SELECT_THREAD_STATES} WHERE ${where}
      ORDER BY COALESCE(top.order_at, state.activity_at) DESC, state.thread_id
    `).all(...parameters) as ThreadStateRow[];
    return this.hydrate(rows);
  }

  readProjectActivity(projectId: ProjectId): number | null {
    projectId = this.projects.requireStoredReference(projectId);
    return (this.database.prepare(`
      SELECT MAX(state.activity_at) AS activity_at FROM workbench_thread_states state
      JOIN workbench_threads thread ON thread.id = state.thread_id WHERE thread.project_id = ?
    `).get(projectId) as { activity_at: number | null }).activity_at;
  }

  readNavigationSummary(projectId: ProjectId) {
    projectId = this.projects.requireStoredReference(projectId);
    const rows = this.database.prepare(`${SELECT_THREAD_STATES} WHERE thread.project_id = ?
      ORDER BY COALESCE(top.order_at, state.activity_at) DESC, state.thread_id`).all(projectId) as ThreadStateRow[];
    const proposed = this.database.prepare(`
      SELECT DISTINCT observation.thread_id
      FROM workbench_thread_git_observations observation
      JOIN workbench_thread_git_entries entry ON entry.observation_id = observation.id
      JOIN workbench_thread_git_proposals proposal ON proposal.entry_id = entry.id
      JOIN workbench_threads thread ON thread.id = observation.thread_id
      WHERE thread.project_id = ? AND observation.observation_kind = 'arc'
        AND entry.entry_kind = 'summary' AND proposal.status = 'proposed'
    `).all(projectId) as Array<{ thread_id: string }>;
    const entries = this.hydrate(rows, true).flatMap(record => {
      const entry = projectWorkbenchThreadStateEntry(record);
      return entry ? [entry] : [];
    });
    return createWorkbenchProjectThreadSummary(projectId, entries, 0, new Set(proposed.map(row => row.thread_id)));
  }

  readNextArchiveEligibility(): number | null {
    const row = this.database.prepare(`
      SELECT MIN(MAX(state.activity_at, COALESCE(retention.settled_at, 0))) AS activity_at FROM workbench_thread_states state
      JOIN workbench_top_level_thread_states top ON top.thread_id = state.thread_id
      JOIN workbench_thread_lifecycle lifecycle ON lifecycle.thread_id = state.thread_id
      LEFT JOIN workbench_thread_retention retention ON retention.thread_id = state.thread_id
      WHERE top.archived = 0 AND lifecycle.settled = 1
    `).get() as { activity_at: number | null };
    return row.activity_at;
  }

  readArchiveEligible(activeBefore: number): Array<{ projectId: ProjectId; record: WorkbenchThreadStateRecord }> {
    if (!Number.isSafeInteger(activeBefore)) throw new Error("Archive eligibility boundary must be an integer timestamp.");
    const rows = this.database.prepare(`${SELECT_THREAD_STATES}
      WHERE top.archived = 0 AND lifecycle.settled = 1
        AND MAX(state.activity_at, COALESCE(retention.settled_at, 0)) <= ?
      ORDER BY MAX(state.activity_at, COALESCE(retention.settled_at, 0)), state.thread_id
    `).all(activeBefore) as ThreadStateRow[];
    const projects = new Map(rows.map(row => [row.thread_id, row.project_id]));
    return this.hydrate(rows).map(record => ({ projectId: projects.get(record.threadId)!, record }));
  }

  writeRecords(records: readonly WorkbenchThreadStateRecord[], promoted: ReadonlySet<string> = new Set()) {
    this.database.transaction(() => {
      for (const record of records) this.writeThreadIdentityState(record, promoted.has(record.threadId));
      for (const record of records) this.writeThreadState(record);
    })();
  }

  private writeThreadIdentityState(record: WorkbenchThreadStateRecord, promoted: boolean) {
    const threadId = record.threadId;
    const existing = this.database.prepare("SELECT thread_kind FROM workbench_thread_states WHERE thread_id = ?")
      .get(threadId) as { thread_kind: "topLevel" | "subagent" } | undefined;
    const threadKind = record.entryKind === "thread" ? "topLevel" : "subagent";
    if (existing?.thread_kind === "subagent" && threadKind !== "subagent") {
      if (!promoted) throw new Error("A subagent cannot be replaced by a provider discovery row.");
      // Promotion is the one way out of subagent state; its sibling roster cascades with the remote-parent row.
      if (record.entryKind === "thread" && record.promotedFrom) {
        this.database.prepare("INSERT OR IGNORE INTO workbench_thread_promotions(thread_id, parent_thread_id) VALUES (?, ?)")
          .run(threadId, record.promotedFrom);
      }
      this.database.prepare("DELETE FROM workbench_subagent_thread_states WHERE thread_id = ?").run(threadId);
      this.database.prepare("DELETE FROM workbench_remote_subagent_thread_states WHERE thread_id = ?").run(threadId);
    }
    if (existing?.thread_kind === "topLevel" && threadKind === "subagent") {
      this.database.prepare("DELETE FROM workbench_top_level_thread_states WHERE thread_id = ?").run(threadId);
    }
    this.writeDomainFact("workbench_thread_states", ["thread_id"], {
      thread_id: threadId, thread_kind: threadKind,
      title: record.title, activity_at: record.activityAt, provider_observed: Number(record.providerObserved !== false),
    });
    if (record.entryKind === "thread") {
      this.writeDomainFact("workbench_top_level_thread_states", ["thread_id"], {
        thread_id: threadId, thread_kind: threadKind, archived: Number(record.metadata.archived),
        order_at: record.orderAt ?? null,
      });
    } else {
      const owner = this.database.prepare("SELECT project_id FROM workbench_threads WHERE id = ?")
        .get(threadId) as { project_id: string };
      if (owner.project_id !== this.projects.resolveStoredReference(record.projectId)) throw new Error("Subagent state belongs to another project.");
      const facts = {
        thread_id: threadId, thread_kind: threadKind, parent_thread_id: record.parentThreadId,
        cwd: record.cwd, profile_id: record.profileId, profile_name: record.profileName,
        direct_subagent_index: record.directSubagentIndex ?? 0, created_at: record.createdAt,
        // The column predates forwarding, when the same fact was a subagent's lock.
        updated_at: record.updatedAt, pinned: Number(record.forwarded),
      };
      // A parent on another daemon has no local thread row to reference. An adopted child may switch between the two.
      if (record.parentDaemonId) {
        this.database.prepare("DELETE FROM workbench_subagent_thread_states WHERE thread_id = ?").run(threadId);
        this.writeDomainFact("workbench_remote_subagent_thread_states", ["thread_id"], {
          ...facts, parent_daemon_id: record.parentDaemonId, parent_hostname: record.parentHostname ?? "",
        });
      } else {
        this.database.prepare("DELETE FROM workbench_remote_subagent_thread_states WHERE thread_id = ?").run(threadId);
        this.writeDomainFact("workbench_subagent_thread_states", ["thread_id"], facts);
      }
    }
    // An agent name is permanent: the first stored one wins over any later record.
    if (record.name !== undefined) {
      this.database.prepare("INSERT OR IGNORE INTO workbench_thread_agent_names(thread_id, name, named_at) VALUES (?, ?, ?)")
        .run(threadId, record.name, record.activityAt);
    }
  }

  private writeThreadState(record: WorkbenchThreadStateRecord) {
    const threadId = record.threadId;
    const lifecycle = WorkbenchThreadLifecycleSchema.parse(record.lifecycle);
    const agent = "agent" in lifecycle ? lifecycle.agent : undefined;
    const lifecycleFacts = {
      thread_id: threadId, lifecycle_kind: lifecycle.kind, reason: lifecycle.reason, settled: Number(lifecycle.settled),
      turn_id: getWorkbenchLifecycleTurnId(lifecycle),
      request_key: "requestKey" in lifecycle ? lifecycle.requestKey : null,
      agent_status: agent?.agentStatus ?? null,
      error_text: "error" in lifecycle ? lifecycle.error : null,
      resume_at: "resumeAt" in lifecycle ? lifecycle.resumeAt ?? null : null,
      resume_when_reachable: "resumeWhenReachable" in lifecycle && lifecycle.resumeWhenReachable ? 1 : 0,
      task_slice_id: "sliceId" in lifecycle ? lifecycle.sliceId : null,
    };
    const previousLifecycle = this.database.prepare(`
      SELECT thread_id, lifecycle_kind, reason, settled, turn_id, request_key, agent_status, error_text, resume_at, resume_when_reachable, task_slice_id
      FROM workbench_thread_lifecycle WHERE thread_id = ?
    `).get(threadId);
    if (!isDeepStrictEqual(previousLifecycle, lifecycleFacts)) {
      this.writeDomainFact("workbench_thread_lifecycle", ["thread_id"], { ...lifecycleFacts, updated_at: record.activityAt });
    }
    this.writeDomainFact("workbench_thread_retention", ["thread_id"], {
      thread_id: threadId, settled_at: record.settledAt ?? null, git_history_cleaned_at: record.gitHistoryCleanedAt ?? null,
      mcp_generation: record.mcpGeneration ?? null,
    });
    if (record.profile) {
      this.writeDomainFact("workbench_thread_profiles", ["thread_id"], {
        thread_id: threadId, ...profileRow(WorkbenchComposerProfileSelectionSchema.parse(record.profile)),
      });
    } else {
      this.database.prepare("DELETE FROM workbench_thread_profiles WHERE thread_id = ?").run(threadId);
    }
    const observations = {
      ...(record.gitArc === undefined ? {} : { gitArc: record.gitArc }),
      ...(record.gitArcPlan === undefined ? {} : { gitArcPlan: record.gitArcPlan }),
    };
    // Live observations carry Git-derived facts the startup cache never stores; compare only the persisted subset.
    if (!isDeepStrictEqual(this.git.read(threadId), this.git.project(observations))) this.git.replace(threadId, observations);
    const pendingQuestionnaire = record.pendingQuestionnaire ?? null;
    if (!isDeepStrictEqual(this.questionnaires.read(threadId), pendingQuestionnaire)) {
      this.questionnaires.replace(threadId, pendingQuestionnaire);
    }
    if (record.titleHistory !== undefined) {
      const titles = new Map(record.titleHistory.map((entry) => [entry.title, entry.usedAt]));
      if (titles.size !== record.titleHistory.length) throw new Error("Thread title history contains duplicate titles.");
      const previous = this.database.prepare("SELECT title FROM workbench_thread_title_history WHERE thread_id = ?")
        .all(threadId) as Array<{ title: string }>;
      for (const entry of previous) {
        if (!titles.has(entry.title)) this.database.prepare("DELETE FROM workbench_thread_title_history WHERE thread_id = ? AND title = ?")
          .run(threadId, entry.title);
      }
      for (const [title, usedAt] of titles) {
        this.writeDomainFact("workbench_thread_title_history", ["thread_id", "title"], {
          thread_id: threadId, title, used_at: usedAt,
        });
      }
    }
  }

  private writeDomainFact(table: string, keys: readonly string[], row: SqlRow) {
    const previous = this.database.prepare(`SELECT * FROM ${table} WHERE ${keys.map((key) => `${key} = ?`).join(" AND ")}`)
      .get(...keys.map((key) => row[key]));
    if (isDeepStrictEqual(previous, row)) return;
    const columns = Object.keys(row);
    const updated = columns.filter((column) => !keys.includes(column));
    this.database.prepare(`
      INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})
      ON CONFLICT(${keys.join(",")}) DO UPDATE SET ${updated.map((column) => `${column} = excluded.${column}`).join(",")}
    `).run(...columns.map((column) => row[column]));
  }

  private hydrate(rows: readonly ThreadStateRow[], navigationOnly = false): WorkbenchThreadStateRecord[] {
    const result: WorkbenchThreadStateRecord[] = [];
    for (let offset = 0; offset < rows.length; offset += 400) {
      const batch = rows.slice(offset, offset + 400);
      const ids = batch.map(row => row.thread_id);
      const placeholders = ids.map(() => "?").join(",");
      const profiles = navigationOnly ? [] : this.database.prepare(`SELECT * FROM workbench_thread_profiles WHERE thread_id IN (${placeholders})`)
        .all(...ids) as ProfileRow[];
      const titles = this.database.prepare(`SELECT history.thread_id, history.title, history.used_at FROM workbench_thread_title_history history
        WHERE history.thread_id IN (${placeholders}) ${navigationOnly ? `AND history.title = (
          SELECT latest.title FROM workbench_thread_title_history latest
          WHERE latest.thread_id = history.thread_id ORDER BY latest.used_at DESC, latest.title LIMIT 1
        )` : ""} ORDER BY history.used_at DESC, history.title`).all(...ids) as TitleRow[];
      const profilesByThread = new Map(profiles.map(profile => [profile.thread_id, profile]));
      const titlesByThread = Map.groupBy(titles, title => title.thread_id);
      const detailedIds = navigationOnly ? [] : ids;
      const questionnaires = this.questionnaires.readMany(detailedIds);
      const git = this.git.readMany(detailedIds);
      for (const row of batch) {
        // One thread's undecodable state leaves out only that thread; writes keep its rows until it is replaced.
        try {
          result.push(this.decodeThreadState(row, {
            profile: profilesByThread.get(row.thread_id),
            titles: titlesByThread.get(row.thread_id) ?? [],
            pendingQuestionnaire: questionnaires.get(row.thread_id) ?? null,
            git: git.get(row.thread_id) ?? {},
          }));
        } catch (error) {
          this.warn(`Thread state ${row.thread_id} is unreadable and was left out: ${
            error instanceof Error ? error.message.slice(0, 200) : "invalid"}`);
        }
      }
    }
    return result;
  }

  private decodeThreadState(row: ThreadStateRow, related: {
    profile: ProfileRow | undefined;
    titles: readonly TitleRow[];
    pendingQuestionnaire: ReturnType<WorkbenchThreadStateQuestionnaireRepository["read"]>;
    git: ReturnType<WorkbenchThreadStateGitRepository["read"]>;
  }): WorkbenchThreadStateRecord {
    const lifecycle = WorkbenchThreadLifecycleSchema.parse({
      kind: row.lifecycle_kind, reason: row.reason, settled: Boolean(row.settled),
      ...(row.agent_status === null ? {} : {
        agent: { agentStatus: row.agent_status, ...(row.turn_id === null || row.reason === "pendingInput" ? {} : { turnId: row.turn_id }) },
      }),
      ...(row.turn_id !== null && (row.agent_status === null || row.reason === "pendingInput") ? { turnId: row.turn_id } : {}),
      ...(row.request_key === null ? {} : { requestKey: row.request_key }),
      ...(row.error_text === null ? {} : { error: row.error_text }),
      ...(row.resume_at === null ? {} : { resumeAt: row.resume_at }),
      ...(row.resume_when_reachable ? { resumeWhenReachable: true } : {}),
      ...(row.task_slice_id === null ? {} : { sliceId: row.task_slice_id }),
    });
    const { profile, pendingQuestionnaire, titles } = related;
    if (row.provider_id === null) throw new Error("Thread state has no provider binding.");
    const common = {
      threadId: row.thread_id, provider: WorkbenchHarnessSchema.parse(row.provider_id), title: row.title,
      activityAt: row.activity_at, lifecycle, providerObserved: Boolean(row.provider_observed),
      settledAt: row.settled_at, gitHistoryCleanedAt: row.git_history_cleaned_at, mcpGeneration: row.mcp_generation,
      titleHistory: titles.map((title) => ({ title: title.title, usedAt: title.used_at })),
      profile: profile ? decodeProfileRow(profile) : null,
      pendingQuestionnaire,
      ...related.git,
    };
    if (row.thread_kind === "topLevel") {
      if (row.archived === null) throw new Error("Top-level thread metadata is incomplete.");
      return settleWorkbenchQuestionnaireWait({
        ...common, entryKind: "thread" as const, ...(row.order_at === null ? {} : { orderAt: row.order_at }),
        ...(row.name === null ? {} : { name: row.name }),
        ...(row.promoted_from === null ? {} : { promotedFrom: row.promoted_from }),
        metadata: row.archived
          ? { archived: true as const, pinned: false as const, snoozed: false as const }
          : { archived: false as const, pinned: false, snoozed: false },
      });
    }
    if (row.parent_thread_id === null || row.cwd === null || row.name === null || row.profile_id === null
      || row.profile_name === null || row.direct_subagent_index === null || row.created_at === null
      || row.updated_at === null || row.child_pinned === null) throw new Error("Subagent thread metadata is incomplete.");
    return settleWorkbenchQuestionnaireWait({
      ...common, entryKind: "subagent" as const, parentThreadId: row.parent_thread_id, projectId: row.project_id,
      ...(row.parent_daemon_id ? { parentDaemonId: row.parent_daemon_id, parentHostname: row.parent_hostname ?? "" } : {}),
      cwd: row.cwd, name: row.name, profileId: row.profile_id, profileName: row.profile_name,
      directSubagentIndex: row.direct_subagent_index, createdAt: row.created_at,
      updatedAt: row.updated_at, forwarded: Boolean(row.child_pinned),
    });
  }

  private insert(table: string, row: SqlRow) {
    const columns = Object.keys(row);
    this.database.prepare(
      `INSERT INTO ${table}(${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
    ).run(...columns.map((column) => row[column]));
  }

}
