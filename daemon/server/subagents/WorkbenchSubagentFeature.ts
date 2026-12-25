/*
 * Exports:
 * - WorkbenchSubagentFeatureContext: current-generation project, relationship, settle handover, promotion, user decision, parent
 *   message, stop, listening, next-input notice, shell policy stop, command audit, account limits, compaction, summary fact and
 *   thread-state ports.
 * - default WorkbenchSubagentFeature: own the reloadable subagent controller, its cross-folder and cross-daemon children, the
 *   durable relationship-store wrapper (and the children-elsewhere and forwarded-children summary facts it keeps current), which parents' forwarded children
 *   elsewhere need the user, the children a shell audit reads, the user taking a promoted child back, moving a taken-back
 *   forwarded child's own children to its parent, telling
 *   parents when a child waits on them, and halting a stopped or out-of-usage thread's subagents.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type {
  WorkbenchHarness, WorkbenchPendingUserInputRequest, WorkbenchSubagentActivityFacts, WorkbenchSubagentRelationship,
} from "workbench-shared/types";
import WorkbenchSubagentAttention, { type WorkbenchSubagentAttentionPorts } from "./WorkbenchSubagentAttention";
import WorkbenchSubagentAdoption, { adoptionRefusal } from "./WorkbenchSubagentAdoption";
import WorkbenchForwardedAttentionElsewhere from "./WorkbenchForwardedAttentionElsewhere";
import type { WorkbenchThreadSidebarEntry, WorkbenchThreadStateRequest } from "workbench-shared/workbench/thread/thread-state";
import type { AgentEndpointProjectResolver } from "../lib/workbench/project/agent-endpoint-project";
import type { JsonRpcRequest, JsonRpcResponse } from "../bridge-types";
import type WorkbenchComposerProfileStore from "../store/WorkbenchComposerProfileStore";
import type { SubagentLimitsRead } from "../lib/workbench/subagent/subagent-profile-usage";
import { renderForwardedBlockedNotice } from "../lib/workbench/subagent/subagent-output";
import WorkbenchSubagentController from "./WorkbenchSubagentController";
import WorkbenchSubagentStore from "./WorkbenchSubagentStore";
import type WorkbenchThreadIdentityController from "../thread/WorkbenchThreadIdentityController";
import type { WorkbenchSubagentCompaction, WorkbenchSubagentControllerOptions } from "./WorkbenchSubagentController";
import type { WorkbenchSubagentPersistence } from "../database/thread-state/workbench-thread-state-persistence";
import { ProjectIdSchema, type ProjectId, type ThreadReference, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { forwardedAskingAncestors } from "workbench-shared/workbench/thread/thread-sidebar-row";
import type { NetworkHistoryEntry, NetworkTarget } from "workbench-shared/workbench/network/network-access";
import WorkbenchRemoteSubagents, { type RemoteSubagentNetwork } from "./WorkbenchRemoteSubagents";
import WorkbenchSubagentHalt, { type SubagentHaltCause, type SubagentStopCause } from "./WorkbenchSubagentHalt";
import type { RemoteCommandAuditQuery, RemoteCommandAuditResult } from "workbench-shared/workbench/network/network-remote-calls";
import type { ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";

/** A halt waits this long on other daemons; their children stay as they are past it. */
const REMOTE_HALT_TIMEOUT_MS = 30_000;
/** An adopting parent's roster push to its children elsewhere; one that misses keeps their older roster. */
const ROSTER_PUSH_TIMEOUT_MS = 60_000;

export interface WorkbenchSubagentFeatureContext {
  identities: WorkbenchThreadIdentityController;
  provider: WorkbenchSubagentControllerOptions["provider"];
  inbox: WorkbenchSubagentControllerOptions["inbox"];
  onRelationshipCommitted: (record: WorkbenchSubagentRelationship) => Promise<void>;
  profileStore: WorkbenchComposerProfileStore;
  /** One provider's account limits, for the quota usage profile listings show. */
  readLimits: SubagentLimitsRead;
  resolveProjectFromCwd: AgentEndpointProjectResolver;
  persistence: WorkbenchSubagentPersistence;
  /** Stop a thread on this daemon, halting its own children with it; a parent's stop by default. */
  stopThread: (threadId: WorkbenchThreadId, cause?: SubagentStopCause) => Promise<void>;
  /** Whether the thread holds MCP event subscriptions, so events would start its turns. */
  listening: (threadId: WorkbenchThreadId) => boolean;
  /** Tell a thread something at its next input, without starting a turn. */
  notify: (threadId: WorkbenchThreadId, text: string) => Promise<void>;
  queueReleaseNote: NonNullable<WorkbenchSubagentControllerOptions["queueReleaseNote"]>;
  takeShellPolicyNote: NonNullable<WorkbenchSubagentControllerOptions["takeShellPolicyNote"]>;
  /** This daemon's recorded commands of some threads, for shell audits relayed from their parents. */
  auditCommands: (threadIds: readonly WorkbenchThreadId[], query: RemoteCommandAuditQuery) => Promise<RemoteCommandAuditResult>;
  /** One thread's live facts from this daemon's stored transcript and workflow state, for its parent's list. */
  readChildActivity: (threadId: WorkbenchThreadId) => Promise<WorkbenchSubagentActivityFacts>;
  settlementHold: NonNullable<WorkbenchSubagentControllerOptions["settlementHold"]>;
  adoptChildGitWork: NonNullable<WorkbenchSubagentControllerOptions["adoptChildGitWork"]>;
  moveTodos: NonNullable<WorkbenchSubagentControllerOptions["moveTodos"]>;
  messageWaits: NonNullable<WorkbenchSubagentControllerOptions["messageWaits"]>;
  gitWaits: NonNullable<WorkbenchSubagentControllerOptions["gitWaits"]>;
  /** Whether a thread is compacting now: its hidden compaction turn moves no lifecycle, so waits read this too. */
  compaction: WorkbenchSubagentCompaction;
  threadState: {
    getEntry(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadSidebarEntry | null>;
    /** Every entry of one project. */
    entries(projectId: ProjectId): Promise<readonly WorkbenchThreadSidebarEntry[]>;
    mutate(request: WorkbenchThreadStateRequest): Promise<{ accepted: boolean }>;
    subscribe(listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void): () => void;
  };
  /** One way into a top-level thread; a former parent on another daemon stays in its network history. */
  promoteThread(threadId: WorkbenchThreadId, formerParent: NetworkTarget | null): Promise<void>;
  /** Remote targets the user approved for a thread, including a promoted thread's former parent. */
  networkHistory: { read(threadId: WorkbenchThreadId): Promise<NetworkHistoryEntry[]> };
  /** Live Workbench-owned approvals across threads. */
  liveApprovals(): readonly WorkbenchPendingUserInputRequest[];
  /** Children's user decisions: read and settled per child, and asked on a parent's thread. */
  decisions: NonNullable<WorkbenchSubagentControllerOptions["decisions"]>;
  /** Message a child's parent as the child, wherever the parent lives. */
  tellParent: WorkbenchSubagentAttentionPorts["tellParent"];
  /** Relayed calls to other folders and daemons. */
  network: RemoteSubagentNetwork;
  resolveProject: (projectId: ProjectId) => Promise<{ id: ProjectId; rootPath: string; daemonProject: boolean }>;
  workbenchOrigin: string | null;
  taskSlices?: WorkbenchSubagentControllerOptions["taskSlices"];
  /** Push a thread's live summary facts; a parent's children elsewhere ride them. */
  setSummaryFacts(threadId: WorkbenchThreadId, facts: ThreadSummaryFacts): void;
}

export default class WorkbenchSubagentFeature {
  private readonly controller: WorkbenchSubagentController;
  private readonly store: WorkbenchSubagentStore;
  /** Children whose parent and child live in different folders or daemons. */
  readonly remote: WorkbenchRemoteSubagents;
  private readonly attention: WorkbenchSubagentAttention;
  /** Moves a forwarded subagent's own children to its parent when it is taken back. */
  readonly adoption: WorkbenchSubagentAdoption;
  private readonly stops: Array<() => void> = [];
  /** Local parents whose forwarded child elsewhere needs the user, for their sidebar rows. */
  readonly forwardedAttentionElsewhere: WorkbenchForwardedAttentionElsewhere;
  private readonly halt: WorkbenchSubagentHalt;

  constructor(private readonly context: WorkbenchSubagentFeatureContext) {
    this.store = new WorkbenchSubagentStore(context.persistence, parentThreadId => {
      void this.store.readRemoteChildIds(parentThreadId).then(
        subagentsElsewhere => context.setSummaryFacts(parentThreadId, { subagentsElsewhere }),
        error => logProcess({ source: "SUBAGENT", subject: "children elsewhere summary fact", status: "failed", error }),
      );
    });
    /** Every request a harness's threads wait on: live Workbench approvals and the provider's own. */
    const pendingInputs = async (harness: WorkbenchHarness) => [
      ...context.liveApprovals().filter(entry => entry.harness === harness),
      ...await context.provider(harness).interactions?.pending({ background: true }) ?? [],
    ];
    const publicThreadId = async (threadId: WorkbenchThreadId | ThreadReference, projectId: ProjectId) => {
      const identity = await context.identities.resolve({ threadId, projectId });
      if (!identity) throw new Error("Subagent metadata is unavailable for public output.");
      return identity.threadId;
    };
    this.remote = new WorkbenchRemoteSubagents({
      network: context.network,
      store: this.store,
      provider: context.provider,
      inbox: context.inbox,
      profiles: () => context.profileStore.read(),
      readLimits: context.readLimits,
      resolveProject: context.resolveProject,
      publicThreadId,
      resolveThread: async threadId => {
        const identity = await context.identities.resolve({ threadId });
        const harness = context.identities.provider(threadId);
        return identity && harness ? { projectId: identity.projectId, harness } : null;
      },
      installChild: context.onRelationshipCommitted,
      takeShellPolicyNote: context.takeShellPolicyNote,
      auditCommands: context.auditCommands,
      readChildActivity: context.readChildActivity,
      gitWaits: context.gitWaits,
      compaction: context.compaction,
      messageWaits: context.messageWaits,
      threadState: context.threadState,
      stopThread: context.stopThread,
      networkHistory: context.networkHistory,
      pendingInputs,
      decisions: context.decisions,
      workbenchOrigin: context.workbenchOrigin,
      notice: (threadId, text) => void context.notify(threadId, text).catch((error: unknown) =>
        logProcess({ source: "SUBAGENT", subject: `${threadId} remote child notice`, status: "failed", error })),
      descendantsAsking: async (projectId, threadId) => forwardedAskingAncestors(
        await context.threadState.entries(projectId), this.forwardedAttentionElsewhere.parentsAsking(),
      ).has(threadId),
      log: logProcess,
    });
    this.controller = new WorkbenchSubagentController({
      provider: context.provider,
      inbox: context.inbox,
      pendingInputs,
      identities: context.identities,
      remote: this.remote,
      network: context.network,
      publicThreadId,
      onRelationshipCommitted: context.onRelationshipCommitted,
      profileStore: context.profileStore,
      resolveProjectFromCwd: context.resolveProjectFromCwd,
      subagentStore: this.store,
      stopThread: context.stopThread,
      queueReleaseNote: context.queueReleaseNote,
      takeShellPolicyNote: context.takeShellPolicyNote,
      settlementHold: context.settlementHold,
      readChildActivity: context.readChildActivity,
      adoptChildGitWork: context.adoptChildGitWork,
      moveTodos: context.moveTodos,
      threadState: context.threadState,
      messageWaits: context.messageWaits,
      gitWaits: context.gitWaits,
      compaction: context.compaction,
      promoteThread: threadId => context.promoteThread(threadId, null),
      decisions: context.decisions,
      taskSlices: context.taskSlices,
      readLimits: context.readLimits,
      noticeParent: (parentThreadId, text) => void context.notify(parentThreadId, text).catch((error: unknown) =>
        logProcess({ source: "SUBAGENT", subject: `${parentThreadId} parent notice`, status: "failed", error })),
      adoptableChildren: (projectId, threadId) => this.adoption.adoptable(projectId, threadId),
    });
    this.adoption = new WorkbenchSubagentAdoption({
      store: this.store,
      thread: async threadId => {
        const identity = await context.identities.resolve({ threadId });
        const entry = identity ? await context.threadState.getEntry(identity.projectId, threadId) : null;
        return identity && entry && entry.entryKind !== "draft" ? { projectId: identity.projectId, entry } : null;
      },
      self: () => context.network.self(),
      sealedRun: (parentThreadId, threadId) => this.controller.sealedRun(parentThreadId, threadId),
      family: (caller, daemonId, call, signal) => context.network.family(caller, daemonId, call, signal),
      installChild: context.onRelationshipCommitted,
      pushRosters: parent => this.remote.pushRosters(parent, AbortSignal.timeout(ROSTER_PUSH_TIMEOUT_MS)),
      notice: (threadId, text) => void context.notify(threadId, text).catch((error: unknown) =>
        logProcess({ source: "SUBAGENT", subject: `${threadId} adoption notice`, status: "failed", error })),
      log: logProcess,
    });
    this.attention = new WorkbenchSubagentAttention({
      subscribe: listener => context.threadState.subscribe(listener),
      pendingRequest: async entry => {
        const { lifecycle } = entry;
        if (lifecycle.kind !== "needsAttention" || lifecycle.reason !== "pendingInput") return null;
        // Durable questionnaires are published before the wait, so they never race the live lists.
        if (entry.pendingQuestionnaire?.requestKey === lifecycle.requestKey) return entry.pendingQuestionnaire.request;
        const harness = context.identities.provider(entry.threadId);
        return harness ? (await pendingInputs(harness)).find(pending => pending.threadId === entry.threadId)?.request ?? null : null;
      },
      readLatest: async threadId => {
        const harness = context.identities.provider(threadId);
        if (!harness) throw new Error(`Thread ${threadId} has no provider.`);
        return await context.provider(harness).threads.readLatest(threadId);
      },
      tellParent: context.tellParent,
      // A parent in another folder or on another daemon writes its notice from its own record of the child.
      noticeParent: (entry, asks) => {
        const sent = entry.parentDaemonId
          ? this.remote.tellBlocked(entry, asks)
          : context.notify(entry.parentThreadId, renderForwardedBlockedNotice(entry.name, entry.threadId, asks));
        void sent.catch((error: unknown) =>
          logProcess({ source: "SUBAGENT", subject: `${entry.name} forwarded notice`, status: "failed", error }));
      },
      sealed: entry => this.controller.sealedRun(entry.parentThreadId, entry.threadId),
      log: logProcess,
    });
    this.forwardedAttentionElsewhere = new WorkbenchForwardedAttentionElsewhere({
      children: () => this.store.readUnsettledRemoteChildren(),
      readAsking: async (parentThreadId, daemonId, signal) => {
        const identity = await context.identities.resolve({ threadId: parentThreadId });
        if (!identity) return null;
        const records = (await this.store.list({ parentThreadId, projectId: identity.projectId })).subagents
          .filter(record => record.location?.daemonId === daemonId && record.location.settledAt === null);
        if (!records.length) return { projectId: identity.projectId, asking: [] };
        const title = (await context.threadState.getEntry(identity.projectId, parentThreadId))?.title || "agent";
        const rows = await this.remote.read({ threadId: parentThreadId, title }, records, signal);
        return {
          projectId: identity.projectId,
          asking: [...rows.values()].filter(row => row.pinned && !row.lifecycle.settled
            && (row.lifecycle.kind === "needsAttention" || row.descendantsAsking)).map(row => row.threadId),
        };
      },
      reachable: () => context.network.reachable(),
      subscribeReachable: listener => context.network.subscribeReachable(listener),
      subscribeChildChanges: listener => this.remote.subscribeChanges(listener),
      parentChanged: parentThreadId => this.remote.reportUpward(parentThreadId),
      log: logProcess,
    });
    this.stops.push(this.keepForwardedChildren());
    this.halt = new WorkbenchSubagentHalt({
      children: async parentThreadId => {
        const identity = await context.identities.resolve({ threadId: parentThreadId });
        return identity ? (await this.store.list({ parentThreadId, projectId: identity.projectId })).subagents : [];
      },
      entry: async threadId => {
        const identity = await context.identities.resolve({ threadId });
        return identity ? await context.threadState.getEntry(identity.projectId, threadId) : null;
      },
      listening: context.listening,
      stop: threadId => context.stopThread(threadId, "ancestorStopped"),
      haltRemote: async (parentThreadId, children) => {
        const harness = context.identities.provider(parentThreadId);
        const thread = harness ? await context.provider(harness).threads.read(parentThreadId, { background: true }) : null;
        const title = thread?.name?.trim() || thread?.agentNickname?.trim() || "agent";
        return await this.remote.halt({ threadId: parentThreadId, title }, children, AbortSignal.timeout(REMOTE_HALT_TIMEOUT_MS));
      },
      notify: context.notify,
      log: logProcess,
    });
  }

  /** Each local parent's forwarded children in its folder ride its summary, so the sidebar lists them at any depth. */
  private keepForwardedChildren() {
    const seen = new Map<WorkbenchThreadId, { parentThreadId: WorkbenchThreadId | null; key: string }>();
    const publish = async (projectId: ProjectId, parentThreadId: WorkbenchThreadId) => {
      const entries = await this.context.threadState.entries(projectId);
      const forwardedSubagents = entries.flatMap(entry => entry.entryKind === "subagent" && entry.parentThreadId === parentThreadId
        && !entry.parentDaemonId && entry.forwarded && !entry.lifecycle.settled ? [entry.threadId] : []);
      this.context.setSummaryFacts(parentThreadId, { forwardedSubagents });
    };
    return this.context.threadState.subscribe((projectId, entry) => {
      if (entry.entryKind !== "subagent") return;
      const parentThreadId = entry.parentDaemonId ? null : entry.parentThreadId;
      const key = `${parentThreadId}:${entry.forwarded}:${entry.lifecycle.settled}`;
      const previous = seen.get(entry.threadId);
      if (previous?.key === key) return;
      seen.set(entry.threadId, { parentThreadId, key });
      for (const parent of new Set([previous?.parentThreadId ?? null, parentThreadId])) {
        if (parent) void publish(ProjectIdSchema.parse(projectId), parent).catch(error =>
          logProcess({ source: "SUBAGENT", subject: "forwarded children summary fact", status: "failed", error }));
      }
    });
  }

  beginRuntimeDrain() { this.controller.beginRuntimeDrain(); }
  dispose() {
    for (const stop of this.stops.splice(0)) stop();
    this.forwardedAttentionElsewhere.dispose();
    this.attention.dispose();
    this.remote.dispose();
    return this.controller.dispose();
  }
  handleRequest(request: JsonRpcRequest, signal?: AbortSignal, invocation?: AbortSignal): Promise<JsonRpcResponse> {
    return this.controller.handleRequest(request, signal, invocation);
  }
  listRelationships(projectId: ProjectId) { return this.store.list({ projectId }); }
  sealedRun(parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId) { return this.controller.sealedRun(parentThreadId, threadId); }
  settleSliceRun(...input: Parameters<WorkbenchSubagentController["settleSliceRun"]>) { return this.controller.settleSliceRun(...input); }
  promoteForUser(projectId: ProjectId, threadId: WorkbenchThreadId) { return this.controller.promoteForUser(projectId, threadId); }
  /** A parent elsewhere forwards its child here or takes it back; taking back one with its own subagents needs `adoptChildren`. */
  async forwardForRemoteParent(threadId: WorkbenchThreadId, forwarded: boolean, adoptChildren: boolean) {
    const identity = !forwarded && !adoptChildren ? await this.context.identities.resolve({ threadId }) : null;
    const entry = identity ? await this.context.threadState.getEntry(identity.projectId, threadId) : null;
    if (identity && entry?.entryKind === "subagent" && entry.forwarded) {
      const children = await this.adoption.adoptable(identity.projectId, threadId);
      if (children.length) throw new Error(adoptionRefusal(entry.name, children));
    }
    await this.remote.forwardForRemoteParent(threadId, forwarded);
  }
  /** The thread stopped or ran out of usage: its subagents that would run again stop too, and it hears which at its next input. */
  haltChildren(parentThreadId: WorkbenchThreadId, cause: SubagentHaltCause) { return this.halt.haltChildren(parentThreadId, cause); }
  /** A remote parent's halt of its children on this daemon; resolves the ones stopped. */
  haltThreads(threadIds: readonly WorkbenchThreadId[]) { return this.halt.haltThreads(threadIds); }
  takeBack(input: Parameters<WorkbenchSubagentController["takeBack"]>[0]) { return this.controller.takeBack(input); }
  readRoster(threadId: WorkbenchThreadId) { return this.store.readRoster(threadId); }
  auditChildren(input: Parameters<WorkbenchSubagentController["auditChildren"]>[0]) { return this.controller.auditChildren(input); }
  /** The live facts of some children on this daemon, as their parent's list asks for them. */
  activitiesOf(threadIds: readonly WorkbenchThreadId[]) { return this.remote.activitiesOf(threadIds); }
  readRemoteAudit(...input: Parameters<WorkbenchSubagentController["readRemoteAudit"]>) { return this.controller.readRemoteAudit(...input); }
  getOwned(parentThreadId: WorkbenchThreadId, projectId: ProjectId, threadId: WorkbenchThreadId) {
    return this.store.getOwned(parentThreadId, projectId, threadId);
  }
  resolveGitArcPeer(input: { cwd: string; parentThreadId: WorkbenchThreadId; name: string }) {
    return this.controller.resolveGitArcPeer(input);
  }
  findOwnedSubagentIdentity(input: Parameters<WorkbenchSubagentController["findOwnedSubagentIdentity"]>[0]) {
    return this.controller.findOwnedSubagentIdentity(input);
  }
  /** A thread's unsettled relatives in this folder: a remote parent or other-folder child never shares its Git arcs. */
  async resolveGitArcFamily(input: { projectId: ProjectId; threadId: WorkbenchThreadId }) {
    const { subagents } = await this.store.list({ projectId: input.projectId });
    const own = subagents.find(({ threadId }) => threadId === input.threadId);
    return {
      childThreadIds: subagents.filter(({ location, parentThreadId }) => parentThreadId === input.threadId && !location).map(({ threadId }) => threadId),
      parentThreadId: own && !own.parent ? own.parentThreadId : null,
    };
  }
}
