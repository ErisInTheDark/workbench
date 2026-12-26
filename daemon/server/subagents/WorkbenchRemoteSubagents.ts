/*
 * Exports:
 * - RemoteSubagentNetwork: relayed calls a parent's daemon makes to its children's daemons, and which daemons are in reach.
 * - RemoteSubagentCaller: the local parent thread behind one cross-folder subagent command.
 * - adoptablePromotedThread: a promoted thread's title and profile, if it may become a subagent again.
 * - default WorkbenchRemoteSubagents: own subagents whose parent and child live in different folders or daemons: the parent side
 *   lists profiles with their quota usage, creates, reads, stops, halts (with their stopping parent), settles, forwards, takes back, decides user decisions (approvals and permission requests), audits commands and pushes sibling rosters and shell
 *   policies through relayed calls; the child side executes those calls and tells the parent's daemon when a child changes, compaction
 *   included, when a forwarded child is blocked on the user, and when the user promotes one (its parent's daemon ends the relationship). The
 *   child's daemon owns its lifecycle and enforces pushed shell policy; the parent's owns the relationship and the policy.
 */
import { randomUUID } from "node:crypto";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type {
  WorkbenchComposerProfile, WorkbenchHarness, WorkbenchPendingUserInputRequest, WorkbenchSubagentActivity,
  WorkbenchSubagentActivityFacts, WorkbenchSubagentRelationship,
} from "workbench-shared/types";
import {
  ThreadReferenceSchema, WorkbenchThreadIdSchema, type DaemonId, type ProjectId, type ThreadReference, type WorkbenchThreadId,
} from "workbench-shared/workbench/identity";
import type { NetworkHistoryEntry, NetworkTarget } from "workbench-shared/workbench/network/network-access";
import {
  RemoteChildActivitySchema, RemoteChildApprovalSchema, RemoteChildRowSchema, RemoteCommandAuditResultSchema, RemoteTakenBackChildSchema, type RemoteCall,
  type RemoteCaller, type RemoteChildActivity, type RemoteChildApproval, type RemoteChildRow, type RemoteCommandAuditQuery,
  type RemoteCommandAuditResult, type RemoteTakenBackChild, type SiblingRosterEntry,
} from "workbench-shared/workbench/network/network-remote-calls";
import { conformToZodSchema } from "workbench-shared/workbench/zod-schema-conformer";
import type { z } from "workbench-shared/schema";
import { resolveSubagentShellRules, type SubagentShellLimitRule } from "../lib/workbench/subagent/subagent-shell-policy";
import type { ChildUserDecision, ChildUserDecisionAnswer } from "./subagent-approvals";
import type { WorkbenchMessageContext } from "workbench-shared/workbench/provider/provider-input";
import type { WorkbenchThreadSidebarEntry, WorkbenchThreadStateRequest } from "workbench-shared/workbench/thread/thread-state";
import { copyComposerSettings } from "workbench-shared/workbench/thread/thread-profile";
import { AGENT_NAME_ERROR, isChoosableAgentName } from "workbench-shared/workbench/thread/agent-name";
import {
  renderForwardedBlockedNotice, renderForwardedPromotedNotice, renderSubagentQuestionnaireOutput, renderSubagentTurnOutput,
} from "../lib/workbench/subagent/subagent-output";
import {
  readSubagentProfileUsage, SubagentProfileUsageSchema, type SubagentLimitsRead, type SubagentProfileUsage,
} from "../lib/workbench/subagent/subagent-profile-usage";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import type WorkbenchThreadInbox from "../thread/WorkbenchThreadInbox";
import type WorkbenchSubagentStore from "./WorkbenchSubagentStore";
import type WorkbenchGitArcWaitController from "../git/WorkbenchGitArcWaitController";
import type WorkbenchMessageWaitController from "../agent/WorkbenchMessageWaitController";
import { awaitSubagentSettleReadiness } from "./subagent-settle-readiness";
import type { WorkbenchSubagentCompaction } from "./WorkbenchSubagentController";

type FolderTarget = Extract<NetworkTarget, { kind: "folder" }>;
type RemoteChildEntry = Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>;
type Outcome = { text: string | null; data: unknown };

export interface RemoteSubagentCaller {
  threadId: WorkbenchThreadId;
  cwd: string;
  title: string;
  projectId: ProjectId;
}

export interface RemoteSubagentNetwork {
  self(): { daemonId: DaemonId; hostname: string } | null;
  /** Daemons some connected app reaches now; calls to any other cannot land. */
  reachable(): ReadonlySet<DaemonId>;
  subscribeReachable(listener: () => void): () => void;
  resolveFolder(caller: RemoteSubagentCaller, address: string, signal: AbortSignal): Promise<FolderTarget>;
  /** The daemon a thread id lives on, as the relay finds it. */
  resolveThread(threadId: WorkbenchThreadId, signal: AbortSignal): Promise<{ daemonId: DaemonId; hostname: string }>;
  /** A call the target authorizes against a folder grant; refusals prompt the user once. */
  call(caller: RemoteSubagentCaller, input: { daemonId: DaemonId; call: RemoteCall; reason: string; target: () => Promise<NetworkTarget> },
    signal: AbortSignal): Promise<Outcome>;
  /** A call the target authorizes from its own family records; it never prompts. */
  family(caller: { threadId: WorkbenchThreadId; title: string }, daemonId: DaemonId, call: RemoteCall, signal: AbortSignal): Promise<Outcome>;
}

const PARENT_AGENT_NAME = "parent agent";
/** Families are shallow; a longer walk up means stale records loop. */
const MAX_ANCESTRY = 32;
/** Handover never crosses folders, so these children propose their own work under the default workflow. */
const subagentContext = (name: string, workbenchOrigin: string | null): WorkbenchMessageContext => ({
  subagentName: name, workbenchOrigin, workflowIds: ["default"],
});

/** Another daemon's answer, whatever version it runs: fields this daemon does not know drop, as does any entry it cannot read. */
function conformRemote<Schema extends z.ZodType>(schema: Schema, data: unknown, what: string): z.output<Schema> {
  const result = conformToZodSchema(schema, data);
  if (!result.success) throw new Error(`Its daemon sent ${what} in a shape this daemon cannot read.`);
  return result.data;
}

/** A promoted thread that may become a subagent again: still top-level, unsettled and unarchived, keeping its own profile. */
export async function adoptablePromotedThread(entry: WorkbenchThreadSidebarEntry | null, name: string,
  readProfiles: () => Promise<{ profiles: WorkbenchComposerProfile[] }>) {
  if (entry?.entryKind !== "thread") throw new Error(`${name} is not a sidebar thread any more.`);
  if (entry.lifecycle.settled || entry.metadata.archived) throw new Error(`${name} is settled or archived; restore it first.`);
  const profileId = entry.profile?.kind === "profile" ? entry.profile.profileId : "";
  const profileName = profileId ? (await readProfiles()).profiles.find(profile => profile.id === profileId)?.name ?? "" : "";
  return { title: entry.title, profileId, profileName };
}

export default class WorkbenchRemoteSubagents {
  readonly #changes = new Set<(parentThreadIds: readonly WorkbenchThreadId[]) => void>();
  readonly #stops: Array<() => void> = [];
  readonly #endedTurnNotes = new Map<WorkbenchThreadId, { turnKey: string; note: string | null }>();
  readonly #notices = new AbortController();

  constructor(private readonly ports: {
    network: RemoteSubagentNetwork;
    store: Pick<WorkbenchSubagentStore,
      "list" | "reserve" | "replace" | "remove" | "setRemoteSettled" | "writeRoster" | "parentsOfRemoteChild" | "readShellPolicy" | "writePushedShellRules">;
    /** Commands a child's shell policy stopped since its parent last heard, as the note its parent reads; reading reports them. */
    takeShellPolicyNote(threadId: WorkbenchThreadId): string | null;
    /** This daemon's recorded commands of `threadIds`, for a parent's shell audit. */
    auditCommands(threadIds: readonly WorkbenchThreadId[], query: RemoteCommandAuditQuery): Promise<RemoteCommandAuditResult>;
    /** One child thread's live facts, for its parent's list. */
    readChildActivity(threadId: WorkbenchThreadId): Promise<WorkbenchSubagentActivityFacts>;
    gitWaits?: Pick<WorkbenchGitArcWaitController, "read" | "subscribe">;
    /** A compacting child is still working; absent reports none compacting. */
    compaction?: WorkbenchSubagentCompaction;
    messageWaits?: Pick<WorkbenchMessageWaitController, "isWaitingFor">;
    provider(harness: WorkbenchHarness): Pick<WorkbenchProvider, "threads" | "interactions">;
    /** A remote parent's first message reaches its new child as an agent turn. */
    inbox: Pick<WorkbenchThreadInbox, "agentTurn">;
    profiles: () => Promise<{ profiles: WorkbenchComposerProfile[] }>;
    /** One provider's account limits, for the quota usage a profile listing shows; absent lists profiles without usage. */
    readLimits?: SubagentLimitsRead;
    resolveProject(projectId: ProjectId): Promise<{ id: ProjectId; rootPath: string; daemonProject: boolean }>;
    publicThreadId(threadId: WorkbenchThreadId | ThreadReference, projectId: ProjectId): Promise<WorkbenchThreadId>;
    resolveThread(threadId: WorkbenchThreadId): Promise<{ projectId: ProjectId; harness: WorkbenchHarness } | null>;
    installChild(relationship: WorkbenchSubagentRelationship): Promise<void>;
    threadState: {
      getEntry(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadSidebarEntry | null>;
      mutate(request: WorkbenchThreadStateRequest): Promise<{ accepted: boolean }>;
      subscribe(listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void): () => void;
    };
    networkHistory: { read(threadId: WorkbenchThreadId): Promise<NetworkHistoryEntry[]> };
    stopThread(threadId: WorkbenchThreadId): Promise<void>;
    /** Every request a harness's threads wait on, as the local controller reads them. */
    pendingInputs(harness: WorkbenchHarness): Promise<readonly WorkbenchPendingUserInputRequest[]>;
    /** This daemon's children's user decisions, read and settled for a parent elsewhere. */
    decisions: {
      pendingFor(threadId: WorkbenchThreadId): Promise<ChildUserDecision[]>;
      decide(input: { threadId: WorkbenchThreadId; requestKey: string; answer: ChildUserDecisionAnswer }): Promise<unknown>;
    };
    workbenchOrigin: string | null;
    /** Tell a local thread at its next input, without waking it. */
    notice(threadId: WorkbenchThreadId, text: string): void;
    /** Whether a forwarded subagent below this local thread, here or elsewhere, needs the user. */
    descendantsAsking(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<boolean>;
    log: ProcessLogPort;
  }) {
    // Each lifecycle change of a child whose parent lives elsewhere wakes that parent's waits on its daemon.
    const reported = new Map<WorkbenchThreadId, string>();
    this.#stops.push(ports.threadState.subscribe((_projectId, entry) => {
      if (entry.entryKind !== "subagent") return;
      const key = `${entry.lifecycle.kind}:${entry.lifecycle.settled}:${entry.forwarded}`;
      if (reported.get(entry.threadId) === key) return;
      reported.set(entry.threadId, key);
      // A forwarded grandchild here asking moves the attention of its ancestor's parent elsewhere too.
      if (entry.parentDaemonId) this.notifyParent(entry);
      else if (entry.forwarded) this.reportUpward(entry.parentThreadId);
    }));
    for (const [changes, notice] of [[ports.gitWaits, "claim-wait"], [ports.compaction, "compaction"]] as const) {
      if (changes) this.#stops.push(changes.subscribe(threadId => {
        void this.reportChange(WorkbenchThreadIdSchema.parse(threadId)).catch(error => {
          if (!this.#notices.signal.aborted) ports.log({
            source: "SUBAGENT", subject: `remote parent ${notice} notice`, status: "failed", error,
          });
        });
      }));
    }
  }

  /**
   * A forwarded descendant of `threadId` changed whether it needs the user: the first ancestor here (itself included) whose
   * parent lives elsewhere tells that parent's daemon.
   */
  reportUpward(threadId: WorkbenchThreadId) {
    void (async () => {
      for (let id: WorkbenchThreadId | null = threadId, depth = 0; id && depth < MAX_ANCESTRY; depth++) {
        const resolved = await this.ports.resolveThread(id);
        const entry: WorkbenchThreadSidebarEntry | null = resolved ? await this.ports.threadState.getEntry(resolved.projectId, id) : null;
        if (entry?.entryKind !== "subagent") return;
        if (entry.parentDaemonId) return this.notifyParent(entry);
        id = entry.parentThreadId;
      }
    })().catch(error => {
      if (!this.#notices.signal.aborted) this.ports.log({ source: "SUBAGENT", subject: "forwarded attention upward notice", status: "failed", error });
    });
  }

  /** A change that moves no lifecycle (claim waits, compaction) still wakes the parent's waits. */
  private async reportChange(threadId: WorkbenchThreadId) {
    const resolved = await this.ports.resolveThread(threadId);
    if (!resolved) return;
    const entry = await this.ports.threadState.getEntry(resolved.projectId, threadId);
    if (entry?.entryKind === "subagent") this.notifyParent(entry);
  }

  private notifyParent(entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>) {
    if (!entry.parentDaemonId || this.#notices.signal.aborted) return;
    void this.ports.network.family({ threadId: entry.threadId, title: entry.title }, entry.parentDaemonId,
      { kind: "childChanged" }, AbortSignal.any([this.#notices.signal, AbortSignal.timeout(60_000)])).catch(error => {
      if (!this.#notices.signal.aborted) this.ports.log({
        source: "SUBAGENT", subject: "remote parent child-change notice", status: "failed", error,
      });
    });
  }

  dispose() {
    this.#notices.abort();
    for (const stop of this.#stops.splice(0)) stop();
  }

  /** Wakes waits on any of `parentThreadIds` when a remote child reports a change. */
  subscribeChanges(listener: (parentThreadIds: readonly WorkbenchThreadId[]) => void) {
    this.#changes.add(listener);
    return () => { this.#changes.delete(listener); };
  }

  childChanged(parentThreadIds: readonly WorkbenchThreadId[]) {
    for (const listener of [...this.#changes]) listener(parentThreadIds);
  }

  /** Child side: a forwarded child here is blocked on the user, so its parent elsewhere hears quietly. */
  async tellBlocked(entry: RemoteChildEntry, asks: string | null) {
    await this.ports.network.family({ threadId: entry.threadId, title: entry.title }, entry.parentDaemonId!,
      { kind: "childBlocked", asks }, AbortSignal.any([this.#notices.signal, AbortSignal.timeout(60_000)]));
  }

  /** Child side: the user promotes a forwarded child here; its parent's daemon ends the relationship first, so none dangles. */
  async endForPromotion(entry: RemoteChildEntry) {
    await this.ports.network.family({ threadId: entry.threadId, title: entry.title }, entry.parentDaemonId!,
      { kind: "childPromoted" }, AbortSignal.timeout(60_000));
  }

  /** Parent side: `caller`, a forwarded child elsewhere, is blocked; each local parent's notice names it from its own record. */
  async childBlocked(caller: RemoteCaller, asks: string | null) {
    for (const record of await this.recordsOf(caller)) {
      this.ports.notice(record.parentThreadId, renderForwardedBlockedNotice(record.name, record.threadId, asks));
    }
  }

  /** Parent side: the user promoted `caller`; its relationships here end and each parent hears. */
  async childPromoted(caller: RemoteCaller) {
    for (const record of await this.recordsOf(caller)) {
      await this.ports.store.remove(record.parentThreadId, record.threadId);
      this.ports.notice(record.parentThreadId, renderForwardedPromotedNotice(record.name, record.threadId));
    }
  }

  /** The unsettled relationships local parents hold with `caller`, a child on its daemon. */
  private async recordsOf(caller: RemoteCaller) {
    const records: WorkbenchSubagentRelationship[] = [];
    for (const parentThreadId of await this.parentsOf(caller)) {
      const parent = await this.ports.resolveThread(parentThreadId);
      if (!parent) continue;
      const { subagents } = await this.ports.store.list({ parentThreadId, projectId: parent.projectId });
      records.push(...subagents.filter(record => record.threadId === caller.threadId
        && record.location?.daemonId === caller.daemonId && record.location.settledAt === null));
    }
    return records;
  }

  // Parent side.

  async profiles(caller: RemoteSubagentCaller, address: string, signal: AbortSignal) {
    const target = await this.ports.network.resolveFolder(caller, address, signal);
    return { target, ...await this.remoteProfiles(caller, target, signal) };
  }

  async create(caller: RemoteSubagentCaller, input: {
    address: string; profileId: string; name: string; title: string; message: string; userVisibleSimpleVersion: string;
  }, signal: AbortSignal) {
    const { target, profiles } = await this.profiles(caller, input.address, signal);
    const profile = profiles.find(candidate => candidate.id === input.profileId);
    if (!profile) throw new Error(`${input.profileId} is not a profile on ${target.hostname}; list them with wb subagent profiles --folder ${input.address}.`);
    const now = Date.now();
    const reservationId = randomUUID();
    const reservation = await this.ports.store.reserve({
      createdAt: now, cwd: target.rootPath, name: input.name, parentThreadId: caller.threadId,
      profileId: profile.id, profileName: profile.name, projectId: caller.projectId, reservationId, title: input.title, updatedAt: now,
    }, { kind: "chosen", at: now });
    let childId: WorkbenchThreadId | null = null;
    try {
      const created = await this.ports.network.call(caller, {
        daemonId: target.daemonId, target: async () => target, reason: this.reason(caller, target),
        call: {
          kind: "subagentCreate", projectId: target.projectId, profileId: profile.id, name: input.name, title: input.title,
          message: input.message, userVisibleSimpleVersion: input.userVisibleSimpleVersion,
          directSubagentIndex: reservation.directSubagentIndex, siblings: await this.roster(caller),
        },
      }, signal);
      const child = created.data as { threadId: WorkbenchThreadId; cwd: string };
      childId = WorkbenchThreadIdSchema.parse(child.threadId);
      const { reservationId: _reservation, ...metadata } = reservation;
      await this.ports.store.replace(caller.threadId, reservationId, {
        ...metadata, threadId: childId, cwd: child.cwd, updatedAt: Date.now(),
        location: { daemonId: target.daemonId, hostname: target.hostname, projectId: target.projectId, settledAt: null },
      });
    } catch (error) {
      await this.ports.store.remove(caller.threadId, reservationId);
      throw new Error(`${error instanceof Error ? error.message : String(error)}${childId ? ` (subagent thread ${childId} on ${target.hostname})` : ""}`, { cause: error });
    }
    await this.pushRosters(caller, signal);
    await this.pushShellPolicy(caller, signal, childId);
    return { threadId: childId };
  }

  /**
   * Pushes the caller's shell policy, resolved per child, to its unsettled children on other folders and daemons; returns
   * the children whose daemons did not take it, which keep their older rules.
   */
  async pushShellPolicy(caller: RemoteSubagentCaller, signal: AbortSignal, only?: WorkbenchThreadId) {
    const rules = await this.ports.store.readShellPolicy(caller.threadId);
    const children = (await this.ports.store.list({ parentThreadId: caller.threadId, projectId: caller.projectId })).subagents
      .filter(record => record.location && record.location.settledAt === null && (!only || record.threadId === only));
    const missed: Array<{ name: string; hostname: string }> = [];
    for (const child of children) {
      const resolved: SubagentShellLimitRule[] = resolveSubagentShellRules(rules, child.profileId);
      try {
        await this.ports.network.family(caller, child.location!.daemonId, { kind: "childShellPolicy", threadId: child.threadId, rules: resolved }, signal);
      } catch (error) {
        this.ports.log({ source: "SUBAGENT", subject: `shell policy push to ${child.location!.hostname}`, status: "failed", error });
        missed.push({ name: child.name, hostname: child.location!.hostname });
      }
    }
    return missed;
  }

  /** One slice of a shell audit over children whose transcripts live on `daemonId`. */
  async audit(caller: RemoteSubagentCaller, daemonId: DaemonId, threadIds: readonly WorkbenchThreadId[], query: RemoteCommandAuditQuery,
    signal: AbortSignal): Promise<RemoteCommandAuditResult> {
    const outcome = await this.ports.network.family(caller, daemonId, { kind: "childCommandAudit", threadIds: [...threadIds], query }, signal);
    return conformRemote(RemoteCommandAuditResultSchema, outcome.data, "its commands");
  }

  /**
   * Live activity of the caller's remote children, one daemon at a time. A daemon that cannot answer (older installation,
   * unreachable) leaves its children marked unavailable by host; abort and runtime drain still propagate.
   */
  async activity(caller: RemoteSubagentCaller, records: readonly WorkbenchSubagentRelationship[], signal: AbortSignal) {
    const activity = new Map<WorkbenchThreadId, WorkbenchSubagentActivity>();
    for (const [daemonId, group] of Map.groupBy(records.filter(record => record.location), record => record.location!.daemonId)) {
      const { hostname } = group[0]!.location!;
      try {
        const outcome = await this.ports.network.family(caller, daemonId, { kind: "childActivity", threadIds: group.map(record => record.threadId) }, signal);
        for (const row of conformRemote(RemoteChildActivitySchema.array(), outcome.data, "child activity")) {
          if (!group.some(record => record.threadId === row.threadId)) continue;
          // Daemons predating mode, parent-message and model-wait facts omit them, so the list leaves those lines out instead of saying "none".
          activity.set(row.threadId, {
            kind: "reported", lastEditAt: row.lastEditAt, runningCalls: row.runningCalls,
            ...row.mode !== undefined ? { mode: row.mode } : {},
            ...row.lastParentMessageAt !== undefined ? { lastParentMessageAt: row.lastParentMessageAt } : {},
            ...row.modelWait !== undefined ? { modelWait: row.modelWait } : {},
          });
        }
      } catch (error) {
        signal.throwIfAborted();
        this.ports.log({ source: "SUBAGENT", subject: `child activity from ${hostname}`, status: "failed", error });
      }
      for (const record of group) {
        if (!activity.has(record.threadId)) activity.set(record.threadId, { kind: "unavailable", hostname });
      }
    }
    return activity;
  }

  /** Lifecycle rows of remote children, grouped per daemon; settlements they report free the children's names. */
  async read(caller: Pick<RemoteSubagentCaller, "threadId" | "title">, records: readonly WorkbenchSubagentRelationship[], signal: AbortSignal) {
    const rows = new Map<WorkbenchThreadId, RemoteChildRow>();
    for (const [daemonId, group] of Map.groupBy(records.filter(record => record.location), record => record.location!.daemonId)) {
      const outcome = await this.ports.network.family(caller, daemonId, { kind: "childRead", threadIds: group.map(record => record.threadId) }, signal);
      for (const row of conformRemote(RemoteChildRowSchema.array(), outcome.data, "child rows")) {
        rows.set(row.threadId, row);
        const record = group.find(item => item.threadId === row.threadId)!;
        const settledAt = row.lifecycle.settled ? record.location!.settledAt ?? Date.now() : null;
        if (settledAt !== record.location!.settledAt) await this.ports.store.setRemoteSettled(caller.threadId, row.threadId, settledAt);
      }
    }
    return rows;
  }

  async stop(caller: RemoteSubagentCaller, records: readonly WorkbenchSubagentRelationship[], signal: AbortSignal) {
    for (const [daemonId, group] of Map.groupBy(records.filter(record => record.location), record => record.location!.daemonId)) {
      await this.ports.network.family(caller, daemonId, { kind: "childStop", threadIds: group.map(record => record.threadId) }, signal);
    }
  }

  /**
   * Halts remote children on their own daemons, which stop those that would run again; resolves the ones stopped. A daemon that
   * cannot answer, or predates halting, stops none of its children and is logged.
   */
  async halt(caller: { threadId: WorkbenchThreadId; title: string }, records: readonly WorkbenchSubagentRelationship[], signal: AbortSignal) {
    const stopped: WorkbenchThreadId[] = [];
    for (const [daemonId, group] of Map.groupBy(records.filter(record => record.location), record => record.location!.daemonId)) {
      try {
        const outcome = await this.ports.network.family(caller, daemonId, { kind: "childHalt", threadIds: group.map(record => record.threadId) }, signal);
        const halted = conformRemote(WorkbenchThreadIdSchema.array(), outcome.data, "halted children");
        stopped.push(...halted.filter(threadId => group.some(record => record.threadId === threadId)));
      } catch (error) {
        this.ports.log({ source: "SUBAGENT", subject: `subagent halt on ${group[0]!.location!.hostname}`, status: "failed", error });
      }
    }
    return stopped;
  }

  /** Settles one remote child on its own daemon; a refusal names why. */
  async settle(caller: RemoteSubagentCaller, record: WorkbenchSubagentRelationship, signal: AbortSignal) {
    const outcome = await this.ports.network.family(caller, record.location!.daemonId, { kind: "childSettle", threadId: record.threadId }, signal);
    await this.ports.store.setRemoteSettled(caller.threadId, record.threadId, Date.now());
    await this.pushRosters(caller, signal);
    return outcome.text ?? "Settled.";
  }

  /** Forwards a remote child on its own daemon or takes it back; `adoptChildren` confirms its own subagents move to the caller. */
  async forward(caller: RemoteSubagentCaller, record: WorkbenchSubagentRelationship, forwarded: boolean, adoptChildren: boolean,
    signal: AbortSignal) {
    await this.ports.network.family(caller, record.location!.daemonId, {
      kind: "childForward", threadId: record.threadId, forwarded, ...adoptChildren ? { adoptChildren: true as const } : {},
    }, signal);
  }

  /**
   * The user takes back a thread the caller promoted from another folder or daemon, rebuilding the record pair `create`
   * makes. A child on this daemon is adopted directly; one elsewhere is asked over the relay. Returns its host when remote.
   */
  async takeBack(caller: RemoteSubagentCaller, input: { threadId: WorkbenchThreadId; name: string },
    signal: AbortSignal) {
    const self = this.ports.network.self();
    if (!self) throw new Error("Agent networking is unavailable on this daemon.");
    const local = Boolean(await this.ports.resolveThread(input.threadId));
    const host = local ? self : await this.ports.network.resolveThread(input.threadId, signal);
    const now = Date.now();
    const reservationId = randomUUID();
    // Folder and profile stay the parent's until the child's daemon reports its own.
    const reservation = await this.ports.store.reserve({
      createdAt: now, cwd: caller.cwd, name: input.name, parentThreadId: caller.threadId,
      profileId: "", profileName: "", projectId: caller.projectId, reservationId, title: "", updatedAt: now,
    }, { kind: "given" });
    try {
      const call = {
        kind: "childTakeBack" as const, threadId: input.threadId, name: input.name,
        directSubagentIndex: reservation.directSubagentIndex, siblings: await this.roster(caller),
      };
      const child = local
        ? await this.adoptForParent({ daemonId: self.daemonId, hostname: self.hostname, threadId: caller.threadId }, call)
        : conformRemote(RemoteTakenBackChildSchema, (await this.ports.network.family(caller, host.daemonId, call, signal)).data, "the taken-back thread");
      const { reservationId: _reservation, ...metadata } = reservation;
      await this.ports.store.replace(caller.threadId, reservationId, {
        ...metadata, threadId: input.threadId, cwd: child.cwd, title: child.title,
        profileId: child.profileId, profileName: child.profileName, updatedAt: Date.now(),
        location: { daemonId: host.daemonId, hostname: host.hostname, projectId: child.projectId, settledAt: null },
      });
    } catch (error) {
      await this.ports.store.remove(caller.threadId, reservationId);
      throw error;
    }
    await this.pushRosters(caller, signal);
    return { hostname: local ? null : host.hostname };
  }

  async decisions(caller: RemoteSubagentCaller, record: WorkbenchSubagentRelationship, signal: AbortSignal): Promise<ChildUserDecision[]> {
    const outcome = await this.ports.network.family(caller, record.location!.daemonId, { kind: "childApprovals", threadId: record.threadId }, signal);
    return conformRemote(RemoteChildApprovalSchema.array(), outcome.data, "approvals")
      .map((entry): ChildUserDecision => "subject" in entry ? { kind: "approval", ...entry } : entry);
  }

  async decide(caller: RemoteSubagentCaller, record: WorkbenchSubagentRelationship, requestKey: string,
    answer: ChildUserDecisionAnswer, signal: AbortSignal) {
    await this.ports.network.family(caller, record.location!.daemonId, answer.kind === "approval"
      ? { kind: "childApprovalDecide", threadId: record.threadId, requestKey, decision: answer.decision }
      : { kind: "childPermissionAnswer", threadId: record.threadId, requestKey, response: answer.response }, signal);
  }

  /** Pushes the full unsettled family to every remote child's daemon; a failed push leaves that child's older roster. */
  async pushRosters(caller: RemoteSubagentCaller, signal: AbortSignal) {
    const children = (await this.ports.store.list({ parentThreadId: caller.threadId, projectId: caller.projectId })).subagents;
    const siblings = await this.roster(caller);
    for (const child of children.filter(record => record.location && record.location.settledAt === null)) {
      await this.ports.network.family(caller, child.location!.daemonId, { kind: "siblingRoster", threadId: child.threadId, siblings }, signal)
        .catch(error => this.ports.log({ source: "SUBAGENT", subject: `sibling roster push to ${child.location!.hostname}`, status: "failed", error }));
    }
  }

  private async roster(caller: RemoteSubagentCaller): Promise<SiblingRosterEntry[]> {
    const self = this.ports.network.self();
    const children = (await this.ports.store.list({ parentThreadId: caller.threadId, projectId: caller.projectId })).subagents;
    return children.filter(record => !record.location?.settledAt).flatMap(record => {
      const daemonId = record.location?.daemonId ?? self?.daemonId;
      return daemonId ? [{ daemonId, threadId: record.threadId, name: record.name }] : [];
    });
  }

  /** A daemon predating usage, or sending a malformed one, lists its profiles without usage. */
  private async remoteProfiles(caller: RemoteSubagentCaller, target: FolderTarget, signal: AbortSignal) {
    const outcome = await this.ports.network.call(caller, {
      daemonId: target.daemonId, target: async () => target, reason: this.reason(caller, target),
      call: { kind: "subagentProfiles", projectId: target.projectId },
    }, signal);
    const data = outcome.data as { profiles?: WorkbenchComposerProfile[]; usage?: unknown } | null;
    const usage = conformToZodSchema(SubagentProfileUsageSchema, data?.usage);
    return { profiles: data?.profiles ?? [], usage: usage.success ? usage.data : null };
  }

  private reason(caller: RemoteSubagentCaller, target: FolderTarget) {
    return `"${caller.title}" wants to create subagents in ${target.rootPath} on ${target.hostname}.`;
  }

  // Child side: calls a parent's daemon relayed here, already authorized by WorkbenchRemoteCallController.

  /** This daemon's profiles a folder's children may use, with the quota usage they spend here. */
  async profilesFor(projectId: ProjectId) {
    await this.ports.resolveProject(projectId);
    const { profiles } = await this.ports.profiles();
    const usage: SubagentProfileUsage | null = this.ports.readLimits ? await readSubagentProfileUsage(profiles, this.ports.readLimits) : null;
    return { profiles, usage };
  }

  async createForRemoteParent(caller: RemoteCaller, call: Extract<RemoteCall, { kind: "subagentCreate" }>) {
    if (!isChoosableAgentName(call.name)) throw new Error(AGENT_NAME_ERROR);
    const project = await this.ports.resolveProject(call.projectId);
    if (project.daemonProject) throw new Error("Subagents cannot be created in a daemon's own project from another daemon.");
    const profile = (await this.ports.profiles()).profiles.find(candidate => candidate.id === call.profileId);
    if (!profile) throw new Error("That profile does not exist on the target daemon.");
    const context = subagentContext(call.name, this.ports.workbenchOrigin);
    const threads = this.ports.provider(profile.harness).threads;
    const start = await threads.create({
      cwd: project.rootPath, profile: { kind: "profile", profileId: profile.id, settings: copyComposerSettings(profile) }, context,
    });
    const threadId = await this.ports.publicThreadId(ThreadReferenceSchema.parse(start.id), project.id);
    const now = Date.now();
    await this.ports.installChild({
      threadId, parentThreadId: caller.threadId, projectId: project.id, cwd: project.rootPath,
      name: call.name, title: call.title, profileId: profile.id, profileName: profile.name,
      directSubagentIndex: call.directSubagentIndex, createdAt: now, updatedAt: now,
      parent: { daemonId: caller.daemonId, hostname: caller.hostname },
    });
    await this.ports.store.writeRoster(threadId, call.siblings);
    await threads.rename(threadId, call.title);
    await this.ports.inbox.agentTurn(threadId, {
      cwd: project.rootPath, context,
      message: {
        message: call.message, senderName: PARENT_AGENT_NAME, senderThreadId: caller.threadId, senderHost: caller.hostname,
        userVisibleSimpleVersion: call.userVisibleSimpleVersion,
      },
    }, { holdFor: null });
    return { threadId, cwd: project.rootPath };
  }

  async readChildren(threadIds: readonly WorkbenchThreadId[]): Promise<RemoteChildRow[]> {
    return await Promise.all(threadIds.map(async threadId => {
      const resolved = await this.ports.resolveThread(threadId);
      const entry = resolved ? await this.ports.threadState.getEntry(resolved.projectId, threadId) : null;
      if (!resolved || entry?.entryKind !== "subagent") throw new Error(`Subagent ${threadId} is not on this daemon.`);
      const working = entry.lifecycle.kind === "working";
      const pending = entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"
        ? (await this.ports.pendingInputs(resolved.harness)).find(item => item.threadId === threadId) ?? null
        : null;
      const thread = working ? null : await this.ports.provider(resolved.harness).threads.readLatest(threadId);
      const note = thread ? this.endedTurnNote(threadId, `${entry.lifecycle.kind}:${entry.activityAt}`) : null;
      if (working) this.#endedTurnNotes.delete(threadId);
      const rendered = !thread ? null : pending ? renderSubagentQuestionnaireOutput(thread, pending.request) : renderSubagentTurnOutput(thread, entry.lifecycle);
      const compacting = await this.ports.compaction?.isCompacting(threadId) ?? false;
      const descendantsAsking = entry.forwarded && await this.ports.descendantsAsking(resolved.projectId, threadId);
      return {
        threadId, lifecycle: entry.lifecycle, activityAt: entry.activityAt, pinned: entry.forwarded, needsInteraction: Boolean(pending),
        ...compacting ? { compacting } : {},
        ...descendantsAsking ? { descendantsAsking: true as const } : {},
        claimWait: working ? this.ports.gitWaits?.read(threadId) ?? null : null,
        output: rendered === null ? null : [rendered, note].filter(Boolean).join("\n\n"),
      };
    }));
  }

  /** Lists and waits both read an ended turn; the stops taken for it stay with it so whichever reads first cannot lose them. */
  private endedTurnNote(threadId: WorkbenchThreadId, turnKey: string) {
    const held = this.#endedTurnNotes.get(threadId);
    if (held?.turnKey === turnKey) return held.note;
    const note = this.ports.takeShellPolicyNote(threadId);
    this.#endedTurnNotes.set(threadId, { turnKey, note });
    return note;
  }

  writeShellPolicy(threadId: WorkbenchThreadId, rules: readonly SubagentShellLimitRule[]) {
    return this.ports.store.writePushedShellRules(threadId, rules);
  }

  auditChildren(threadIds: readonly WorkbenchThreadId[], query: RemoteCommandAuditQuery) {
    return this.ports.auditCommands(threadIds, query);
  }

  /** These children's live facts, for their parent's list; a thread with no stored activity still answers with empty facts. */
  async activitiesOf(threadIds: readonly WorkbenchThreadId[]): Promise<RemoteChildActivity[]> {
    return await Promise.all(threadIds.map(async threadId => ({ threadId, ...await this.ports.readChildActivity(threadId) })));
  }

  async stopChildren(threadIds: readonly WorkbenchThreadId[]) {
    for (const threadId of threadIds) await this.ports.stopThread(threadId);
  }

  async settleChild(threadId: WorkbenchThreadId, parentThreadId: WorkbenchThreadId, signal: AbortSignal) {
    const resolved = await this.ports.resolveThread(threadId);
    if (!resolved) throw new Error(`Subagent ${threadId} is not on this daemon.`);
    await awaitSubagentSettleReadiness([{ projectId: resolved.projectId, threadId, parentThreadId }], {
      getEntry: (projectId, entryThreadId) => this.ports.threadState.getEntry(projectId, entryThreadId),
      isWaitingFor: (callerThreadId, senderThreadId) => this.ports.messageWaits?.isWaitingFor(callerThreadId, senderThreadId) ?? false,
      stopThread: entryThreadId => this.ports.stopThread(entryThreadId),
    }, signal);
    const { accepted } = await this.ports.threadState.mutate({
      threadId, method: "workbench/thread-state/settle", projectId: resolved.projectId,
    });
    if (!accepted) throw new Error("It must be Completed or Stopped, with no live Git claims, required todos or addressed feedback, to settle.");
    return "Settled.";
  }

  writeRoster(threadId: WorkbenchThreadId, siblings: readonly SiblingRosterEntry[]) {
    return this.ports.store.writeRoster(threadId, siblings);
  }

  /** A parent on another daemon forwards its child here or takes it back. */
  async forwardForRemoteParent(threadId: WorkbenchThreadId, forwarded: boolean) {
    const resolved = await this.ports.resolveThread(threadId);
    if (!resolved) throw new Error(`Subagent ${threadId} is not on this daemon.`);
    const result = await this.ports.threadState.mutate({
      method: "workbench/thread-state/forward/set", projectId: resolved.projectId, threadId, forwarded,
    });
    if (!result.accepted) throw new Error(`Subagent ${threadId} cannot be ${forwarded ? "forwarded" : "taken back"} now.`);
  }

  /** Whether the thread still networks with `caller`, as promotion leaves a former parent on another daemon. */
  async promotedFrom(caller: RemoteCaller, threadId: WorkbenchThreadId) {
    return (await this.ports.networkHistory.read(threadId)).some(({ target, revokedAt }) => revokedAt === null
      && target.kind === "thread" && target.daemonId === caller.daemonId && target.threadId === caller.threadId);
  }

  /** A top-level thread here becomes `parent`'s subagent again, recorded as `createForRemoteParent` records a new one. */
  async adoptForParent(parent: Pick<RemoteCaller, "daemonId" | "hostname" | "threadId">,
    call: Extract<RemoteCall, { kind: "childTakeBack" }>): Promise<RemoteTakenBackChild> {
    const resolved = await this.ports.resolveThread(call.threadId);
    if (!resolved) throw new Error(`${call.name} is not on this daemon.`);
    const entry = await this.ports.threadState.getEntry(resolved.projectId, call.threadId);
    const { title, profileId, profileName } = await adoptablePromotedThread(entry, call.name, this.ports.profiles);
    const project = await this.ports.resolveProject(resolved.projectId);
    const now = Date.now();
    await this.ports.installChild({
      threadId: call.threadId, parentThreadId: parent.threadId, projectId: project.id, cwd: project.rootPath,
      name: call.name, title, profileId, profileName, directSubagentIndex: call.directSubagentIndex, createdAt: now, updatedAt: now,
      parent: { daemonId: parent.daemonId, hostname: parent.hostname },
    });
    await this.ports.store.writeRoster(call.threadId, call.siblings);
    return { projectId: project.id, cwd: project.rootPath, title, profileId, profileName };
  }

  async approvalsOf(threadId: WorkbenchThreadId): Promise<RemoteChildApproval[]> {
    return (await this.ports.decisions.pendingFor(threadId)).map(decision => decision.kind === "approval"
      ? { requestKey: decision.requestKey, subject: decision.subject } : decision);
  }

  async decideApprovalOf(call: Extract<RemoteCall, { kind: "childApprovalDecide" }>) {
    await this.ports.decisions.decide({ threadId: call.threadId, requestKey: call.requestKey, answer: { kind: "approval", decision: call.decision } });
  }

  async answerPermissionOf(call: Extract<RemoteCall, { kind: "childPermissionAnswer" }>) {
    await this.ports.decisions.decide({ threadId: call.threadId, requestKey: call.requestKey, answer: { kind: "permission", response: call.response } });
  }

  parentsOf(caller: RemoteCaller) {
    return this.ports.store.parentsOfRemoteChild(caller.daemonId, caller.threadId);
  }
}
