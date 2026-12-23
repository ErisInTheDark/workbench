/*
 * Exports:
 * - default WorkbenchThreadStateGitRepository: own permanent accepted commits (promoted from live arcs, replaced by their
 *   accepted amends, read per thread on demand in full or as refs, timed, looked up by sha, existence read per project) and the
 *   replaceable Git observation cache, where arcs keep member refs and an unreadable observation reads as absent.
 * - WorkbenchThreadGitObservations: independently absent, null or populated arc and plan cache.
 * - WorkbenchThreadGitCommitTime: one Git-learned time for a permanent commit stored without one.
 */
import { randomUUID } from "node:crypto";
import type Database from "better-sqlite3";
import {
  WorkbenchGitArcLifecycleStateSchema, WorkbenchGitArcPlanStateSchema,
  WorkbenchThreadGitCommitSchema,
  type WorkbenchGitArcLifecycleState, type WorkbenchGitArcMemberRef, type WorkbenchGitArcPlanState, type WorkbenchGitArcProposalSummary,
  type WorkbenchThreadGitCommit, type WorkbenchThreadGitCommitRef,
} from "workbench-shared/workbench/thread/thread-state";

/** A commit time learned from Git for a permanent commit stored without one. */
export interface WorkbenchThreadGitCommitTime {
  commitSha: string;
  committedAt: string;
  rootId: string;
}

export interface WorkbenchThreadGitObservations {
  gitArc?: WorkbenchGitArcLifecycleState | null;
  gitArcPlan?: WorkbenchGitArcPlanState | null;
}

type ObservationKind = "arc" | "plan";
type GitEntry = {
  id: string;
  entry_kind: "summary" | "member";
  entry_index: number;
  checkpoint_commit: string;
  intent_name: string;
  intent_description: string;
  updated_at: string;
  phase: "active" | "stashed" | "resolved" | null;
  thread_id: string | null;
  repo_root: string | null;
  root_id: string | null;
};
type ArcMember = WorkbenchGitArcMemberRef;
type PlanMember = NonNullable<WorkbenchGitArcPlanState["members"]>[number];
type GitEntryBase = Pick<WorkbenchGitArcPlanState, "checkpointCommit" | "intentDescription" | "intentName" | "updatedAt">;
type StackLayers = NonNullable<WorkbenchGitArcLifecycleState["stackLayers"]>;
type GitEntryFacts = {
  phase: WorkbenchGitArcLifecycleState["phase"] | null;
  paths: readonly string[];
  proposals: WorkbenchGitArcLifecycleState["proposals"];
  stackLayers?: StackLayers;
  member?: ArcMember | PlanMember;
};
type GitStackLayerRow = { entry_id: string; layer_index: number; layer_id: string; title: string; sealed_at: string };
type GitStackLayerProposalRow = { entry_id: string; layer_index: number; member_index: number; proposal_id: string };
type GitObservationRow = { id: string; thread_id: string; observation_kind: ObservationKind; has_value: 0 | 1 };
type GitPathRow = { entry_id: string; path_index: number; path: string };
type GitRootRow = { entry_id: string; root_index: number; root_id: string };
type GitProposalRow = {
  entry_id: string;
  proposal_index: number;
  proposal_id: string;
  root_id: string | null;
  status: "committed" | "proposed";
  summary_title: string | null;
  summary_description: string | null;
  summary_mode: "amend" | "commit" | null;
  summary_committed_sha: string | null;
  /** All five are null together when the totals are unknown. */
  summary_files: number | null;
  summary_premise_additions: number | null;
  summary_premise_deletions: number | null;
  summary_test_additions: number | null;
  summary_test_deletions: number | null;
};
type GitCommitRow = {
  thread_id: string;
  root_id: string;
  source_proposal_id: string;
  history_index: number;
  commit_sha: string;
  title: string;
  description: string;
  committed_at: string | null;
};
/** A live committed proposal on its way into permanent history, with the amend target it replaces. */
type PromotedCommit = WorkbenchThreadGitCommit & Pick<WorkbenchGitArcProposalSummary, "replacedSha">;
interface GitReadBatch {
  entries: Map<string, GitEntry[]>;
  paths: Map<string, GitPathRow[]>;
  roots: Map<string, GitRootRow[]>;
  proposals: Map<string, GitProposalRow[]>;
  stackLayers: Map<string, GitStackLayerRow[]>;
  stackLayerProposals: Map<string, GitStackLayerProposalRow[]>;
}

export default class WorkbenchThreadStateGitRepository {
  constructor(private readonly database: Database.Database, private readonly warn: (detail: string) => void = console.warn) {}

  read(threadId: string): WorkbenchThreadGitObservations {
    return this.readMany([threadId]).get(threadId)!;
  }

  readMany(threadIds: readonly string[]): Map<string, WorkbenchThreadGitObservations> {
    const result = new Map<string, WorkbenchThreadGitObservations>();
    for (let offset = 0; offset < threadIds.length; offset += 400) {
      const ids = threadIds.slice(offset, offset + 400);
      const placeholders = ids.map(() => "?").join(",");
      const observationSelection = `SELECT id FROM workbench_thread_git_observations WHERE thread_id IN (${placeholders})`;
      const entrySelection = `SELECT id FROM workbench_thread_git_entries WHERE observation_id IN (${observationSelection})`;
      const observations = this.database.prepare(`SELECT * FROM workbench_thread_git_observations WHERE thread_id IN (${placeholders})`)
        .all(...ids) as GitObservationRow[];
      const entries = this.database.prepare(`SELECT * FROM workbench_thread_git_entries WHERE observation_id IN (${observationSelection}) ORDER BY entry_kind, entry_index`)
        .all(...ids) as Array<GitEntry & { observation_id: string }>;
      const paths = this.database.prepare(`SELECT * FROM workbench_thread_git_paths WHERE entry_id IN (${entrySelection}) ORDER BY path_index`)
        .all(...ids) as GitPathRow[];
      const roots = this.database.prepare(`SELECT * FROM workbench_thread_git_member_roots WHERE entry_id IN (${entrySelection}) ORDER BY root_index`)
        .all(...ids) as GitRootRow[];
      const proposals = this.database.prepare(`SELECT * FROM workbench_thread_git_proposals WHERE entry_id IN (${entrySelection}) ORDER BY proposal_index`)
        .all(...ids) as GitProposalRow[];
      const stackLayers = this.database.prepare(`SELECT * FROM workbench_thread_git_stack_layers WHERE entry_id IN (${entrySelection}) ORDER BY layer_index`)
        .all(...ids) as GitStackLayerRow[];
      const stackLayerProposals = this.database.prepare(`SELECT * FROM workbench_thread_git_stack_layer_proposals WHERE entry_id IN (${entrySelection}) ORDER BY layer_index, member_index`)
        .all(...ids) as GitStackLayerProposalRow[];
      const batch: GitReadBatch = {
        entries: Map.groupBy(entries, entry => entry.observation_id),
        paths: Map.groupBy(paths, entry => entry.entry_id),
        roots: Map.groupBy(roots, entry => entry.entry_id),
        proposals: Map.groupBy(proposals, entry => entry.entry_id),
        stackLayers: Map.groupBy(stackLayers, entry => entry.entry_id),
        stackLayerProposals: Map.groupBy(stackLayerProposals, entry => `${entry.entry_id}\0${entry.layer_index}`),
      };
      const byThread = Map.groupBy(observations, observation => observation.thread_id);
      for (const id of ids) result.set(id, this.decode(byThread.get(id) ?? [], batch));
    }
    return result;
  }

  /** Permanent accepted commits per thread, in acceptance order; threads without any are absent. */
  readCommits(threadIds: readonly string[]): Map<string, WorkbenchThreadGitCommit[]> {
    const result = new Map<string, WorkbenchThreadGitCommit[]>();
    for (let offset = 0; offset < threadIds.length; offset += 400) {
      const ids = threadIds.slice(offset, offset + 400);
      const rows = this.database.prepare(`
        SELECT * FROM workbench_thread_git_commits
        WHERE thread_id IN (${ids.map(() => "?").join(",")})
        ORDER BY history_index, root_id, source_proposal_id
      `).all(...ids) as GitCommitRow[];
      for (const [threadId, commits] of Map.groupBy(rows, row => row.thread_id)) {
        result.set(threadId, commits.map(commit => WorkbenchThreadGitCommitSchema.parse({
          ...(commit.committed_at === null ? {} : { committedAt: commit.committed_at }),
          commitSha: commit.commit_sha,
          description: commit.description,
          historyIndex: commit.history_index,
          rootId: commit.root_id,
          sourceProposalId: commit.source_proposal_id,
          title: commit.title,
        })));
      }
    }
    return result;
  }

  /** What counts and groups each thread's permanent commits, without their messages; threads without any are absent. */
  readCommitRefs(threadIds: readonly string[]): Map<string, WorkbenchThreadGitCommitRef[]> {
    const result = new Map<string, WorkbenchThreadGitCommitRef[]>();
    for (let offset = 0; offset < threadIds.length; offset += 400) {
      const ids = threadIds.slice(offset, offset + 400);
      const rows = this.database.prepare(`
        SELECT thread_id, root_id, history_index, commit_sha, committed_at FROM workbench_thread_git_commits
        WHERE thread_id IN (${ids.map(() => "?").join(",")})
        ORDER BY history_index, root_id, source_proposal_id
      `).all(...ids) as Array<Pick<GitCommitRow, "thread_id" | "root_id" | "history_index" | "commit_sha" | "committed_at">>;
      for (const [threadId, commits] of Map.groupBy(rows, row => row.thread_id)) {
        result.set(threadId, commits.map(commit => ({
          ...(commit.committed_at === null ? {} : { committedAt: commit.committed_at }),
          commitSha: commit.commit_sha,
          historyIndex: commit.history_index,
          rootId: commit.root_id,
        })));
      }
    }
    return result;
  }

  /** Threads of one stored project with any permanent accepted commit, answered by index without reading commits. */
  readCommittedThreadIds(storedProjectId: string): ReadonlySet<string> {
    return new Set((this.database.prepare(`
      SELECT thread.id FROM workbench_threads thread
      WHERE thread.project_id = ? AND EXISTS (SELECT 1 FROM workbench_thread_git_commits commits WHERE commits.thread_id = thread.id)
    `).all(storedProjectId) as Array<{ id: string }>).map(({ id }) => id));
  }

  /** Fills only commits still stored without a time, under whichever root id their row was written. */
  recordCommitTimes(threadId: string, times: readonly WorkbenchThreadGitCommitTime[]) {
    const update = this.database.prepare(`
      UPDATE workbench_thread_git_commits SET committed_at = ?
      WHERE thread_id = ? AND commit_sha = ? AND committed_at IS NULL
    `);
    this.database.transaction(() => {
      for (const { commitSha, committedAt } of times) update.run(committedAt, threadId, commitSha);
    })();
  }

  /** Threads of one stored project whose permanent history holds any of the commits. */
  findCommitOwners(storedProjectId: string, commitShas: readonly string[]) {
    const owners = new Set<string>();
    for (let offset = 0; offset < commitShas.length; offset += 400) {
      const shas = commitShas.slice(offset, offset + 400);
      for (const { thread_id } of this.database.prepare(`
        SELECT DISTINCT commits.thread_id FROM workbench_thread_git_commits commits
        JOIN workbench_threads thread ON thread.id = commits.thread_id
        WHERE thread.project_id = ? AND commits.commit_sha IN (${shas.map(() => "?").join(",")})
      `).all(storedProjectId, ...shas) as Array<{ thread_id: string }>) owners.add(thread_id);
    }
    return [...owners].sort();
  }

  /** An unreadable cached observation reads as absent, which the next live observation replaces; its siblings still load. */
  private decode(observations: readonly GitObservationRow[], batch: GitReadBatch): WorkbenchThreadGitObservations {
    const result: WorkbenchThreadGitObservations = {};
    for (const observation of observations) {
      try {
        if (observation.observation_kind === "arc") result.gitArc = observation.has_value ? this.decodeArc(observation, batch) : null;
        else result.gitArcPlan = observation.has_value ? this.decodePlan(observation, batch) : null;
      } catch (error) {
        this.warn(`Git ${observation.observation_kind} cache of thread ${observation.thread_id} is unreadable: ${
          error instanceof Error ? error.message.slice(0, 200) : "invalid"}`);
      }
    }
    return result;
  }

  private decodeEntries(observation: GitObservationRow, batch: GitReadBatch) {
    const entries = batch.entries.get(observation.id) ?? [];
    const summaries = entries.filter((entry) => entry.entry_kind === "summary");
    if (summaries.length !== 1) throw new Error("Git observation has no unique summary.");
    const members = entries.filter((entry) => entry.entry_kind === "member");
    this.requireOrdered(members.map((entry) => entry.entry_index));
    return { summary: summaries[0]!, members };
  }

  // Caches written before arcs carried member refs also hold member paths and proposals; refs ignore them.
  private decodeArc(observation: GitObservationRow, batch: GitReadBatch) {
    const { summary, members } = this.decodeEntries(observation, batch);
    const stackLayers = this.readStackLayers(summary.id, batch);
    return WorkbenchGitArcLifecycleStateSchema.parse({
      ...this.readBase(summary),
      ...this.readArcPaths(summary, batch),
      proposals: this.readProposals(summary.id, batch),
      ...(stackLayers.length ? { stackLayers } : {}),
      ...(members.length ? {
        memberRefs: members.map((entry) => ({ ...this.readBase(entry), ...this.readMember(entry, batch), phase: entry.phase })),
      } : {}),
    });
  }

  private decodePlan(observation: GitObservationRow, batch: GitReadBatch) {
    const { summary, members } = this.decodeEntries(observation, batch);
    return WorkbenchGitArcPlanStateSchema.parse({
      ...this.readBase(summary),
      scopePaths: this.readPaths(summary.id, batch),
      ...(members.length ? {
        members: members.map((entry) => ({
          ...this.readBase(entry), ...this.readMember(entry, batch), scopePaths: this.readPaths(entry.id, batch),
        })),
      } : {}),
    });
  }

  /**
   * The persisted startup-cache subset of live observations: exactly what `read` returns after `replace(value)`.
   * Git-derived facts outside it (acceptance, saved stash beside live claims) are never cached, so they cannot drift.
   * Stack layers are, so a reload groups cached proposals before Git loads. Compare against this, not the live value,
   * to skip unchanged writes.
   */
  project(value: WorkbenchThreadGitObservations): WorkbenchThreadGitObservations {
    const arcPaths = (arc: { claimedPaths: string[]; phase: string; stashedPaths?: string[] }) => arc.phase === "stashed"
      ? { claimedPaths: [], phase: arc.phase, stashedPaths: arc.stashedPaths ?? [] }
      : { claimedPaths: arc.claimedPaths, phase: arc.phase };
    const base = ({ checkpointCommit, intentDescription, intentName, updatedAt }: WorkbenchGitArcPlanState | ArcMember | PlanMember | WorkbenchGitArcLifecycleState) => (
      { checkpointCommit, intentName, intentDescription, updatedAt }
    );
    const member = ({ repoRoot, rootId, rootIds, threadId }: ArcMember | PlanMember) => ({ threadId, repoRoot, rootId, rootIds });
    // Acceptance time and amend lineage live on the permanent commit row, never in the replaceable proposal cache.
    const proposals = (values: WorkbenchGitArcLifecycleState["proposals"]) => values.map(({ proposalId, rootId, status, summary }) => {
      if (!summary) return { proposalId, status, ...(rootId === undefined ? {} : { rootId }) };
      const { committedAt: _committedAt, replacedSha: _replacedSha, ...cached } = summary;
      return { proposalId, status, ...(rootId === undefined ? {} : { rootId }), summary: cached };
    });
    const result: WorkbenchThreadGitObservations = {};
    if (value.gitArc !== undefined) {
      const arc = value.gitArc;
      result.gitArc = arc === null ? null : WorkbenchGitArcLifecycleStateSchema.parse({
        ...base(arc), ...arcPaths(arc), proposals: proposals(arc.proposals),
        ...(arc.stackLayers?.length ? {
          stackLayers: arc.stackLayers.map(({ layerId, proposalIds, sealedAt, title }) => ({ layerId, proposalIds, sealedAt, title })),
        } : {}),
        ...(arc.memberRefs?.length ? {
          memberRefs: arc.memberRefs.map((entry) => ({ ...base(entry), ...member(entry), phase: entry.phase })),
        } : {}),
      });
    }
    if (value.gitArcPlan !== undefined) {
      const plan = value.gitArcPlan;
      result.gitArcPlan = plan === null ? null : WorkbenchGitArcPlanStateSchema.parse({
        ...base(plan), scopePaths: plan.scopePaths,
        ...(plan.members?.length ? {
          members: plan.members.map((entry) => ({ ...base(entry), ...member(entry), scopePaths: entry.scopePaths })),
        } : {}),
      });
    }
    return result;
  }

  /** Replaces the cache and promotes the live arc's committed proposals into permanent history, which only grows. */
  replace(threadId: string, value: WorkbenchThreadGitObservations) {
    const { gitArc: arc, gitArcPlan: plan } = this.project(value);
    this.database.transaction(() => {
      this.writeCommits(threadId, this.committedProposals(value.gitArc, this.nextHistoryIndex(threadId)));
      this.writeObservation(threadId, "arc", arc);
      this.writeObservation(threadId, "plan", plan);
    })();
  }

  private nextHistoryIndex(threadId: string) {
    return (this.database.prepare(`
      SELECT COALESCE(MAX(history_index) + 1, 0) AS next_index
      FROM workbench_thread_git_commits WHERE thread_id = ?
    `).get(threadId) as { next_index: number }).next_index;
  }

  private committedProposals(arc: WorkbenchGitArcLifecycleState | null | undefined, start: number) {
    if (!arc) return [];
    return arc.proposals.flatMap((proposal, index): PromotedCommit[] => {
      const summary = proposal.summary;
      return proposal.status === "committed" && proposal.rootId && summary?.committedSha
        ? [{
          ...(summary.committedAt ? { committedAt: summary.committedAt } : {}),
          commitSha: summary.committedSha,
          description: summary.description,
          historyIndex: start + index,
          ...(summary.replacedSha ? { replacedSha: summary.replacedSha } : {}),
          rootId: proposal.rootId,
          sourceProposalId: proposal.proposalId,
          title: summary.title,
        }]
        : [];
    });
  }

  /**
   * An accepted amend takes over its target's row: the replaced commit leaves history and its position passes on. The
   * target is found by commit, since a row keeps the root id it was written under even after that root is renamed.
   */
  private replaceAmendedCommit(threadId: string, commit: PromotedCommit) {
    if (!commit.replacedSha) return commit;
    const replaced = this.database.prepare(`
      SELECT root_id, source_proposal_id, history_index FROM workbench_thread_git_commits
      WHERE thread_id = ? AND commit_sha = ? AND source_proposal_id != ?
    `).get(threadId, commit.replacedSha, commit.sourceProposalId) as
      Pick<GitCommitRow, "history_index" | "root_id" | "source_proposal_id"> | undefined;
    if (!replaced) return commit;
    this.database.prepare(`
      DELETE FROM workbench_thread_git_commits WHERE thread_id = ? AND root_id = ? AND source_proposal_id = ?
    `).run(threadId, replaced.root_id, replaced.source_proposal_id);
    this.database.prepare(`
      UPDATE workbench_thread_git_commits SET history_index = ?
      WHERE thread_id = ? AND root_id = ? AND source_proposal_id = ?
    `).run(replaced.history_index, threadId, commit.rootId, commit.sourceProposalId);
    return { ...commit, historyIndex: replaced.history_index };
  }

  private writeCommits(threadId: string, promoted: readonly PromotedCommit[]) {
    const commits = promoted.map(commit => this.replaceAmendedCommit(threadId, commit));
    const upsert = this.database.prepare(`
      INSERT INTO workbench_thread_git_commits(
        thread_id, root_id, source_proposal_id, history_index, commit_sha, title, description, committed_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(thread_id, root_id, source_proposal_id) DO UPDATE SET
        commit_sha = excluded.commit_sha,
        title = excluded.title,
        description = excluded.description,
        committed_at = COALESCE(workbench_thread_git_commits.committed_at, excluded.committed_at)
    `);
    for (const commit of commits) {
      upsert.run(
        threadId, commit.rootId, commit.sourceProposalId, commit.historyIndex,
        commit.commitSha, commit.title, commit.description, commit.committedAt ?? null,
      );
    }
  }

  private writeObservation(
    threadId: string, kind: ObservationKind,
    value: WorkbenchGitArcLifecycleState | WorkbenchGitArcPlanState | null | undefined,
  ) {
    const existing = this.database.prepare(`
      SELECT id FROM workbench_thread_git_observations WHERE thread_id = ? AND observation_kind = ?
    `).get(threadId, kind) as { id: string } | undefined;
    if (value === undefined) {
      if (existing) this.database.prepare("DELETE FROM workbench_thread_git_observations WHERE id = ?").run(existing.id);
      return;
    }
    const id = existing?.id ?? randomUUID();
    if (existing) this.database.prepare("DELETE FROM workbench_thread_git_entries WHERE observation_id = ?").run(id);
    this.database.prepare(`
      INSERT INTO workbench_thread_git_observations(id, thread_id, observation_kind, has_value)
      VALUES (?, ?, ?, ?) ON CONFLICT(thread_id, observation_kind) DO UPDATE SET has_value = excluded.has_value
    `).run(id, threadId, kind, value === null ? 0 : 1);
    if (value === null) return;
    if ("claimedPaths" in value) {
      const paths = value.phase === "stashed" ? value.stashedPaths ?? [] : value.claimedPaths;
      this.writeEntry(id, kind, value, 0, { phase: value.phase, paths, proposals: value.proposals, stackLayers: value.stackLayers ?? [] });
      value.memberRefs?.forEach((member, memberIndex) => this.writeEntry(id, kind, member, memberIndex, {
        phase: member.phase, paths: [], proposals: [], member,
      }));
    } else {
      this.writeEntry(id, kind, value, 0, { phase: null, paths: value.scopePaths, proposals: [] });
      value.members?.forEach((member, memberIndex) => this.writeEntry(id, kind, member, memberIndex, {
        phase: null, paths: member.scopePaths, proposals: [], member,
      }));
    }
  }

  private writeEntry(observationId: string, kind: ObservationKind, value: GitEntryBase, index: number, facts: GitEntryFacts) {
    const id = randomUUID();
    const { member } = facts;
    this.database.prepare(`
      INSERT INTO workbench_thread_git_entries(
        id, observation_id, observation_kind, has_value, entry_kind, entry_index,
        checkpoint_commit, intent_name, intent_description, updated_at, phase, thread_id, repo_root, root_id
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, observationId, kind, member ? "member" : "summary", index,
      value.checkpointCommit, value.intentName, value.intentDescription, value.updatedAt,
      facts.phase, member?.threadId ?? null,
      member?.repoRoot ?? null, member?.rootId ?? null,
    );
    const insertPath = this.database.prepare(`
      INSERT INTO workbench_thread_git_paths(entry_id, path_index, path) VALUES (?, ?, ?)
    `);
    facts.paths.forEach((path, pathIndex) => insertPath.run(id, pathIndex, path));
    if (facts.proposals.length) {
      const insertProposal = this.database.prepare(`
        INSERT INTO workbench_thread_git_proposals(
          entry_id, observation_kind, proposal_index, proposal_id, root_id, status,
          summary_title, summary_description, summary_mode, summary_committed_sha, summary_files,
          summary_premise_additions, summary_premise_deletions, summary_test_additions, summary_test_deletions
        )
        VALUES (?, 'arc', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      facts.proposals.forEach((proposal, proposalIndex) => {
        const summary = proposal.summary;
        const totals = summary?.totals ?? null;
        insertProposal.run(
          id, proposalIndex, proposal.proposalId, proposal.rootId ?? null, proposal.status,
          summary?.title ?? null, summary?.description ?? null, summary?.mode ?? null,
          summary?.committedSha ?? null, totals?.files ?? null,
          totals?.premise.additions ?? null, totals?.premise.deletions ?? null,
          totals?.tests.additions ?? null, totals?.tests.deletions ?? null,
        );
      });
    }
    if (facts.stackLayers?.length) {
      const insertLayer = this.database.prepare(`
        INSERT INTO workbench_thread_git_stack_layers(entry_id, observation_kind, layer_index, layer_id, title, sealed_at)
        VALUES (?, 'arc', ?, ?, ?, ?)
      `);
      const insertLayerProposal = this.database.prepare(`
        INSERT INTO workbench_thread_git_stack_layer_proposals(entry_id, layer_index, member_index, proposal_id) VALUES (?, ?, ?, ?)
      `);
      facts.stackLayers.forEach((layer, layerIndex) => {
        insertLayer.run(id, layerIndex, layer.layerId, layer.title, layer.sealedAt);
        layer.proposalIds.forEach((proposalId, memberIndex) => insertLayerProposal.run(id, layerIndex, memberIndex, proposalId));
      });
    }
    if (member) {
      const insertRoot = this.database.prepare(`
        INSERT INTO workbench_thread_git_member_roots(entry_id, entry_kind, root_index, root_id) VALUES (?, 'member', ?, ?)
      `);
      member.rootIds.forEach((rootId, rootIndex) => insertRoot.run(id, rootIndex, rootId));
    }
  }

  private readBase(entry: GitEntry) {
    return {
      checkpointCommit: entry.checkpoint_commit,
      intentName: entry.intent_name,
      intentDescription: entry.intent_description,
      updatedAt: entry.updated_at,
    };
  }

  private readMember(entry: GitEntry, batch: GitReadBatch) {
    const roots = batch.roots.get(entry.id) ?? [];
    this.requireOrdered(roots.map((root) => root.root_index));
    return {
      threadId: entry.thread_id, repoRoot: entry.repo_root, rootId: entry.root_id,
      rootIds: roots.map((root) => root.root_id),
    };
  }

  private readArcPaths(entry: GitEntry, batch: GitReadBatch) {
    const paths = this.readPaths(entry.id, batch);
    return entry.phase === "stashed"
      ? { claimedPaths: [], phase: entry.phase, stashedPaths: paths }
      : { claimedPaths: paths, phase: entry.phase };
  }

  private readPaths(entryId: string, batch: GitReadBatch) {
    const paths = batch.paths.get(entryId) ?? [];
    this.requireOrdered(paths.map((path) => path.path_index));
    return paths.map((path) => path.path);
  }

  private readProposals(entryId: string, batch: GitReadBatch) {
    const proposals = batch.proposals.get(entryId) ?? [];
    this.requireOrdered(proposals.map((proposal) => proposal.proposal_index));
    return proposals.map((proposal) => ({
      proposalId: proposal.proposal_id, status: proposal.status,
      ...(proposal.root_id === null ? {} : { rootId: proposal.root_id }),
      ...(proposal.summary_title === null ? {} : {
        summary: {
          committedSha: proposal.summary_committed_sha,
          description: proposal.summary_description!,
          mode: proposal.summary_mode!,
          title: proposal.summary_title,
          totals: proposal.summary_files === null ? null : {
            files: proposal.summary_files,
            premise: { additions: proposal.summary_premise_additions!, deletions: proposal.summary_premise_deletions! },
            tests: { additions: proposal.summary_test_additions!, deletions: proposal.summary_test_deletions! },
          },
        } satisfies WorkbenchGitArcProposalSummary,
      }),
    }));
  }

  private readStackLayers(entryId: string, batch: GitReadBatch): StackLayers {
    const layers = batch.stackLayers.get(entryId) ?? [];
    this.requireOrdered(layers.map((layer) => layer.layer_index));
    return layers.map((layer) => {
      const members = batch.stackLayerProposals.get(`${entryId}\0${layer.layer_index}`) ?? [];
      this.requireOrdered(members.map((member) => member.member_index));
      return { layerId: layer.layer_id, proposalIds: members.map((member) => member.proposal_id), sealedAt: layer.sealed_at, title: layer.title };
    });
  }

  private requireOrdered(indices: readonly number[]) {
    if (indices.some((index, position) => index !== position)) throw new Error("Git observation has incomplete ordered facts.");
  }
}
