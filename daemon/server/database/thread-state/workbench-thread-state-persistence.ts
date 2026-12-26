/*
 * Exports:
 * - WorkbenchStoredThreadDraft: draft body and its persistent sidebar flags.
 * - WorkbenchThreadStateCommit: changed facts committed together before publication.
 * - WorkbenchThreadRecordQuery: project, provider-working, history or explicit-record selection.
 * - WorkbenchThreadStateProjectDocument: assembled consumer document, never a stored JSON blob.
 * - WorkbenchThreadStatePersistence: typed worker boundary; all thread and turn references are canonical.
 * - WorkbenchSubagentRelationshipRead/WorkbenchSubagentPersistence: scoped membership reads, atomic parent allocation and shell policies.
 * - WorkbenchUnsettledRemoteChild: a local parent's child elsewhere, not yet known settled.
 */
import type {
  WorkbenchComposerProfileSelectionState, WorkbenchThreadDraft,
} from "workbench-shared/workbench/thread/thread-state";
import type { ThreadDisplayLayout } from "workbench-shared/workbench/thread/thread-display-layout";
import type { WorkbenchThreadStateRecord } from "../../thread/workbench-thread-state-record";
import type { WorkbenchThreadLayoutOwner } from "./WorkbenchThreadStateLayoutRepository";
import type { WorkbenchHarness, WorkbenchSubagentRelationship } from "workbench-shared/types";
import type { WorkbenchSubagentReservation } from "../../subagents/workbench-subagent-record";
import type { ProjectDocument } from "./workbench-thread-state-document-source";
import type { DaemonId, DraftId, ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { SiblingRosterEntry } from "workbench-shared/workbench/network/network-remote-calls";
import type { AgentNameOrigin } from "workbench-shared/workbench/thread/agent-name";
import type { SubagentShellLimitRule, SubagentShellRule } from "../../lib/workbench/subagent/subagent-shell-policy";

export type WorkbenchThreadStateProjectDocument = ProjectDocument & { version: 4 };

export interface WorkbenchSubagentRelationshipRead {
  projectId: ProjectId;
  parentThreadId?: WorkbenchThreadId;
}

/** A local parent's child in another folder or on another daemon, not yet known settled. */
export interface WorkbenchUnsettledRemoteChild {
  parentThreadId: WorkbenchThreadId;
  threadId: WorkbenchThreadId;
  daemonId: DaemonId;
}

export interface WorkbenchSubagentPersistence {
  readSubagents(query: WorkbenchSubagentRelationshipRead): Promise<WorkbenchSubagentRelationship[]>;
  readOwnedSubagents(parentThreadId: WorkbenchThreadId, projectId: ProjectId, threadIds: readonly WorkbenchThreadId[]): Promise<WorkbenchSubagentRelationship[] | null>;
  reserveSubagent(record: Omit<WorkbenchSubagentReservation, "directSubagentIndex">, origin: AgentNameOrigin): Promise<WorkbenchSubagentReservation>;
  activateSubagent(parentThreadId: WorkbenchThreadId, reservationId: string, record: WorkbenchSubagentRelationship): Promise<void>;
  removeSubagent(parentThreadId: WorkbenchThreadId, identifier: string): Promise<void>;
  /** An adopted child's new agent name. */
  renameSubagent(threadId: WorkbenchThreadId, name: string, at: number): Promise<void>;
  setRemoteSubagentSettled(parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId, settledAt: number | null): Promise<boolean>;
  writeSubagentRoster(threadId: WorkbenchThreadId, siblings: readonly SiblingRosterEntry[]): Promise<void>;
  readSubagentRoster(threadId: WorkbenchThreadId): Promise<SiblingRosterEntry[]>;
  readRemoteSubagentParents(daemonId: DaemonId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadId[]>;
  /** One parent's children in other folders or on other daemons not yet known settled. */
  readRemoteSubagentIds(parentThreadId: WorkbenchThreadId): Promise<WorkbenchThreadId[]>;
  /** Every local parent's children in other folders or on other daemons not yet known settled. */
  readUnsettledRemoteSubagents(): Promise<WorkbenchUnsettledRemoteChild[]>;
  writeSubagentShellPolicy(parentThreadId: WorkbenchThreadId, rules: readonly SubagentShellRule[]): Promise<void>;
  readSubagentShellPolicy(parentThreadId: WorkbenchThreadId): Promise<SubagentShellRule[]>;
  writePushedSubagentShellRules(threadId: WorkbenchThreadId, rules: readonly SubagentShellLimitRule[]): Promise<void>;
  readSubagentShellLimitRules(threadId: WorkbenchThreadId): Promise<SubagentShellLimitRule[]>;
}

export interface WorkbenchStoredThreadDraft {
  draft: WorkbenchThreadDraft;
  pinned: boolean;
  snoozed: boolean;
}

export interface WorkbenchThreadStateCommit {
  projectId?: ProjectId;
  records?: readonly WorkbenchThreadStateRecord[];
  /** Subagents whose top-level records in `records` promote them; any other subagent refuses a top-level write. */
  promotedThreadIds?: readonly WorkbenchThreadId[];
  deletedThreadIds?: readonly WorkbenchThreadId[];
  drafts?: readonly WorkbenchStoredThreadDraft[];
  deletedDraftIds?: readonly DraftId[];
  /** Each project's saved selection for new threads, or for its task slice cards. */
  projectProfiles?: readonly { projectId: ProjectId; slot: "new-thread" | "task-slice"; profile: WorkbenchComposerProfileSelectionState | null }[];
  layouts?: readonly { owner: WorkbenchThreadLayoutOwner; revision: number; displayOrder: ThreadDisplayLayout }[];
}

export type WorkbenchThreadRecordQuery =
  | { selection: "live"; projectId: ProjectId }
  /** Working threads, optionally only those running on `provider`. */
  | { selection: "working"; provider?: WorkbenchHarness }
  | { selection: "threads"; threadIds: readonly WorkbenchThreadId[]; projectId?: ProjectId }
  | { selection: "children"; parentThreadId: WorkbenchThreadId }
  | { selection: "parentStatus"; parentThreadIds: readonly WorkbenchThreadId[] }
  | { selection: "gitRetention"; projectId: ProjectId; settledBefore: number }
  | { selection: "project"; projectId: ProjectId };

export interface WorkbenchThreadStatePersistence {
  readRecords(query: WorkbenchThreadRecordQuery): Promise<WorkbenchThreadStateRecord[]>;
  readProjectActivity(projectId: ProjectId): Promise<number | null>;
  readDrafts(projectId: ProjectId): Promise<WorkbenchStoredThreadDraft[]>;
  readProjectProfile(projectId: ProjectId): Promise<WorkbenchComposerProfileSelectionState | null>;
  readLayout(owner: WorkbenchThreadLayoutOwner): Promise<{ revision: number; displayOrder: ThreadDisplayLayout } | null>;
  readNextArchiveEligibility(): Promise<number | null>;
  readArchiveEligible(activeBefore: number): Promise<Array<{ projectId: ProjectId; record: WorkbenchThreadStateRecord }>>;
  commit(changes: WorkbenchThreadStateCommit): Promise<void>;
}
