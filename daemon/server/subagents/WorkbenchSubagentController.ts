/*
 * Exports:
 * - WorkbenchSubagentControllerOptions: provider operations, durable store, message/claim-wait/compaction observations, settle handover ports and validated project dependencies.
 * - WorkbenchSubagentCompaction: whether a child is compacting now, and its changes.
 * - default WorkbenchSubagentController: own durable parent-child metadata, authorization, cross-harness lifecycle, per-child settlement with optional handover and the lanes left working after it, promotion into top-level threads and the user taking a promoted child back, forwarding or denying children's user decisions (approvals and permission requests), parents' shell policies and the children a shell audit reads, the live facts an unsettled list and a yielded wait show, the quota usage a profile listing shows, and waits that end on caller abort or runtime drain (never while a child compacts), reporting shell policy stops; children in other folders or on other daemons go through WorkbenchRemoteSubagents.
 */
import { randomUUID } from "node:crypto";

import type {
  WorkbenchHarness,
  WorkbenchPendingUserInputRequest,
  WorkbenchSubagentActivity,
  WorkbenchSubagentActivityFacts,
  WorkbenchSubagentRelationship,
  WorkbenchSubagentSummary,
} from "workbench-shared/types";
import {
  type AgentEndpointProjectResolver,
  type AgentEndpointProjectResolution,
} from "../lib/workbench/project/agent-endpoint-project";
import {
  countSubagentLanes,
  renderSubagentClaimWait,
  renderSubagentProfilesOutput,
  renderSubagentQuestionnaireOutput,
  renderSubagentSettleOutput,
  renderSubagentTurnOutput,
  renderSubagentWaitResultOutput,
  renderSubagentYieldOutput,
  renderForwardedPromotedNotice,
  type SubagentSettleHandover,
  type SubagentSettleReceipt,
} from "../lib/workbench/subagent/subagent-output";
import { readSubagentProfileUsage, type SubagentLimitsRead } from "../lib/workbench/subagent/subagent-profile-usage";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import type WorkbenchThreadInbox from "../thread/WorkbenchThreadInbox";
import { hasRecipientSelectors } from "../lib/workbench/messages/message-template";
import type { WorkbenchMessageContext } from "workbench-shared/workbench/provider/provider-input";
import type { WorkbenchThreadSettlementHold, WorkbenchThreadSidebarEntry, WorkbenchThreadStateRequest } from "workbench-shared/workbench/thread/thread-state";
import { gitArcPreventsThreadSettlement, isManagedSubagent, WorkbenchHarnessSchema } from "workbench-shared/workbench/thread/thread-state";
import type { JsonRpcRequest, JsonRpcResponse } from "../bridge-types";
import type WorkbenchComposerProfileStore from "../store/WorkbenchComposerProfileStore";
import WorkbenchSubagentStore from "./WorkbenchSubagentStore";
import type WorkbenchThreadIdentityController from "../thread/WorkbenchThreadIdentityController";
import { ThreadReferenceSchema, type DaemonId, type ProjectId, type ThreadReference, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { copyComposerSettings } from "workbench-shared/workbench/thread/thread-profile";
import { AGENT_NAME_ERROR, isChoosableAgentName } from "workbench-shared/workbench/thread/agent-name";
import { adoptionRefusal } from "./WorkbenchSubagentAdoption";
import type WorkbenchMessageWaitController from "../agent/WorkbenchMessageWaitController";
import type { RemoteChildRow } from "workbench-shared/workbench/network/network-remote-calls";
import { formatUntrustedRemoteOutput } from "../network/network-untrusted-output";
import type WorkbenchRemoteSubagents from "./WorkbenchRemoteSubagents";
import { adoptablePromotedThread, type RemoteSubagentNetwork } from "./WorkbenchRemoteSubagents";
import {
  resolveSubagentApproval, type ChildUserDecision, type ChildUserDecisionAnswer, type SubagentApprovalChoice,
} from "./subagent-approvals";
import { awaitSubagentSettleReadiness } from "./subagent-settle-readiness";
import type { RemoteCommandAuditQuery } from "workbench-shared/workbench/network/network-remote-calls";
import {
  renderSubagentShellPolicy, SUBAGENT_SHELL_POLICY_MAX_RULES, SubagentShellRuleInputSchema,
} from "../lib/workbench/subagent/subagent-shell-policy";
import type { ShellAuditChildren } from "../transcript/WorkbenchShellAuditController";
import { z } from "workbench-shared/schema";
import { SUBAGENT_IDENTITIES_KEY, subagentIdentity, type WorkbenchSubagentIdentity } from "workbench-shared/workbench/thread/subagent-identity";
import type { GitArcWait } from "workbench-shared/workbench/git/git-arc-wait";
import type WorkbenchGitArcWaitController from "../git/WorkbenchGitArcWaitController";
import type WorkbenchTaskSliceController from "../thread/WorkbenchTaskSliceController";
import type { WorkbenchTaskSliceState } from "workbench-shared/workbench/thread/thread-task-slice";

const POLL_INTERVAL_MS = 1_000;
/** Remote children report changes; this slower poll only covers reports lost while no app relayed them. */
const REMOTE_WAIT_POLL_MS = 15_000;
const PARENT_AGENT_NAME = "parent agent";
/** A take back's relayed call; the child's daemon may need to wake first. */
const REMOTE_TAKE_BACK_TIMEOUT_MS = 60_000;
const SETTLEMENT_HOLD_REASONS: Record<WorkbenchThreadSettlementHold, string> = {
  requiredTodos: "still holds required todos",
  addressedFeedback: "still addresses feedback that is not resolved or detached",
  taskSlices: "still has task slices waiting on the user",
};
type WorkbenchSubagentControllerStore = Pick<
  WorkbenchSubagentStore,
  "getOwnedMany" | "list" | "remove" | "replace" | "reserve" | "readShellPolicy" | "writeShellPolicy"
>;

export interface WorkbenchSubagentControllerOptions {
  provider: (harness: WorkbenchHarness) => Pick<WorkbenchProvider, "threads" | "interactions">;
  /** A child's first message and a taken-back child's notice reach their thread as agent turns. */
  inbox: Pick<WorkbenchThreadInbox, "agentTurn">;
  /**
   * Every request a harness's threads wait on: live Workbench approvals and the provider's own; a child waiting on one needs
   * interaction, not completion. Absent means only the provider's.
   */
  pendingInputs?: (harness: WorkbenchHarness) => Promise<readonly WorkbenchPendingUserInputRequest[]>;
  publicThreadId: (threadId: WorkbenchThreadId | ThreadReference, projectId: ProjectId) => Promise<WorkbenchThreadId>;
  identities: Pick<WorkbenchThreadIdentityController, "resolve" | "knownThread" | "provider">;
  onRelationshipCommitted: (record: WorkbenchSubagentRelationship) => Promise<void>;
  profileStore: Pick<WorkbenchComposerProfileStore, "read" | "mutate">;
  resolveProjectFromCwd: AgentEndpointProjectResolver;
  subagentStore: WorkbenchSubagentControllerStore;
  /** Stop: interrupt the live turn, dismiss its pending questionnaire and mark the thread stopped. */
  stopThread: (threadId: WorkbenchThreadId) => Promise<void>;
  /** Consume queue lines (paused holds, dropped places) owed to the parent about a child whose turn ended. */
  queueReleaseNote?: (threadId: WorkbenchThreadId) => string | null;
  /** Consume the commands a child's shell policy stopped that its parent has not heard about, as one note. */
  takeShellPolicyNote?: (threadId: WorkbenchThreadId) => string | null;
  /** Thread-owned work a child still holds; names why its settlement was not accepted. */
  settlementHold?: (threadId: WorkbenchThreadId) => Promise<WorkbenchThreadSettlementHold | null>;
  /**
   * A child's live facts from this daemon's stored transcript and workflow state. Only the list route asks, because the
   * wait routes poll child reads far more often than a user reads the list.
   */
  readChildActivity?: (threadId: WorkbenchThreadId) => Promise<WorkbenchSubagentActivityFacts>;
  /** Settle handover: move an owned child's complete Git claims, and its saved stash when asked, to the parent; throws the Git rejection. */
  adoptChildGitWork?: (input: {
    cwd: string; name: string; parentThreadId: WorkbenchThreadId; transferStash?: true;
  }) => Promise<void>;
  /** Settle handover: move every todo from one thread to another, returning the ids they received. */
  moveTodos?: (fromThreadId: WorkbenchThreadId, toThreadId: WorkbenchThreadId) => Promise<number[]>;
  messageWaits?: Pick<WorkbenchMessageWaitController, "isWaitingFor" | "subscribePending">;
  gitWaits?: Pick<WorkbenchGitArcWaitController, "read" | "subscribe">;
  /** One way into a top-level thread for a forwarded child here, when the user promotes it; refuses settled children. */
  promoteThread?: (threadId: WorkbenchThreadId) => Promise<void>;
  /** Children's user decisions (approvals and permission questionnaires): read and settle a child's, and ask the user on a parent's thread. */
  decisions?: {
    pendingFor(threadId: WorkbenchThreadId): Promise<ChildUserDecision[]>;
    decide(input: { threadId: WorkbenchThreadId; requestKey: string; answer: ChildUserDecisionAnswer }): Promise<unknown>;
    /** `invocation` is the agent call a reload replays; its replay re-attaches to the same question. `asking` may wait for an away user. */
    ask(
      parent: { harness: WorkbenchHarness; threadId: WorkbenchThreadId; cwd: string }, decision: ChildUserDecision, signal: AbortSignal,
      invocation?: AbortSignal, asking?: { confirmBlockUntilUserAvailability?: true },
    ): Promise<ChildUserDecisionAnswer>;
    /** A parent's message to its named child. */
    tell(parent: { threadId: WorkbenchThreadId; cwd: string }, childName: string, message: string): Promise<unknown>;
  };
  /** Children in other folders or on other daemons; absent where no relay exists. */
  remote?: WorkbenchRemoteSubagents;
  network?: Pick<RemoteSubagentNetwork, "self">;
  threadState?: {
    getEntry(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadSidebarEntry | null>;
    mutate(request: WorkbenchThreadStateRequest): Promise<{ accepted: boolean }>;
    subscribe(listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void): () => void;
  };
  /** Task slices the caller handed to the user; a wait may name them beside or instead of children, and their runs are sealed. */
  taskSlices?: () => Pick<WorkbenchTaskSliceController, "wait" | "sealedRun"> | null;
  /** Tells a parent something at its next input, without waking it. */
  noticeParent?: (parentThreadId: WorkbenchThreadId, text: string) => void;
  /** The children a forwarded child here would hand its parent when taken back. */
  adoptableChildren?: (projectId: ProjectId, threadId: WorkbenchThreadId) => Promise<readonly { name: string }[]>;
  /** One provider's account limits, for the quota usage a profile listing shows; absent lists profiles without usage. */
  readLimits?: SubagentLimitsRead;
  /** Whether a child is compacting now, and each change of it; absent treats no child as compacting. */
  compaction?: WorkbenchSubagentCompaction;
}

export interface WorkbenchSubagentCompaction {
  isCompacting(threadId: WorkbenchThreadId): Promise<boolean>;
  subscribe(listener: (threadId: string) => void): () => void;
}

function forwardedWaitOutput(name: string, threadId: string) {
  return `Subagent ${name} (${threadId}) is forwarded: it works with the user, and Workbench notes when it blocks. Message it with message_agent, or settle it once it is done.`;
}

function renderTaskSliceWaitOutput(sliceId: string, title: string, state: WorkbenchTaskSliceState, runName: string | null) {
  const ending = state === "completed" ? `completed by ${runName ?? "the user's subagent"}; its claims are yours again: review its work before proposing`
    : state === "doneByUser" ? "done by the user; its claims are yours again: review the work before proposing"
    : "dropped by the user; its claims are yours again";
  return `Task slice ${sliceId} (${title}) was ${ending}.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function requiredString(record: Record<string, unknown>, key: string) {
  const value = typeof record[key] === "string" ? record[key].trim() : "";
  if (!value) throw new Error(`${key} is required.`);
  return value;
}

function requireAgentName(value: string) {
  if (!isChoosableAgentName(value)) throw new Error(AGENT_NAME_ERROR);
  return value;
}

/** A wait names children by id or name, besides or instead of task slices. */
function selectsChildren(params: Record<string, unknown>) {
  return (Array.isArray(params.threadIds) && params.threadIds.length > 0) || typeof params.threadId === "string"
    || (Array.isArray(params.threadNames) && params.threadNames.length > 0) || (Array.isArray(params.names) && params.names.length > 0)
    || typeof params.threadName === "string" || typeof params.name === "string";
}

function requiredThreadIds(record: Record<string, unknown>) {
  const rawValues = Array.isArray(record.threadIds) ? record.threadIds : [record.threadId];
  const threadIds = rawValues.map((value) => typeof value === "string" ? value.trim() : "");
  if (!threadIds.length || threadIds.some((threadId) => !threadId)) throw new Error("threadIds are required.");
  if (new Set(threadIds).size !== threadIds.length) throw new Error("threadIds must be unique.");
  return threadIds;
}

function delay(ms: number, signal?: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Settles with `operation`, or rejects as soon as `signal` aborts even while `operation` still awaits. */
function untilAborted<T>(operation: Promise<T>, signal: AbortSignal) {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
    operation.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

export default class WorkbenchSubagentController {
  private readonly provider: WorkbenchSubagentControllerOptions["provider"];
  private readonly inbox: WorkbenchSubagentControllerOptions["inbox"];
  private readonly pendingInputs: NonNullable<WorkbenchSubagentControllerOptions["pendingInputs"]>;
  private readonly publicThreadId: NonNullable<WorkbenchSubagentControllerOptions["publicThreadId"]>;
  private readonly identities: WorkbenchSubagentControllerOptions["identities"];
  private createQueue: Promise<void> = Promise.resolve();
  private readonly onRelationshipCommitted: WorkbenchSubagentControllerOptions["onRelationshipCommitted"];
  private readonly profileStore: WorkbenchSubagentControllerOptions["profileStore"];
  private readonly resolveProjectFromCwd: AgentEndpointProjectResolver;
  private readonly subagentStore: WorkbenchSubagentControllerStore;
  private readonly stopThread: WorkbenchSubagentControllerOptions["stopThread"];
  private readonly queueReleaseNote: WorkbenchSubagentControllerOptions["queueReleaseNote"];
  private readonly takeShellPolicyNote: WorkbenchSubagentControllerOptions["takeShellPolicyNote"];
  private readonly settlementHold: WorkbenchSubagentControllerOptions["settlementHold"];
  private readonly readChildActivity: WorkbenchSubagentControllerOptions["readChildActivity"];
  private readonly adoptChildGitWork: WorkbenchSubagentControllerOptions["adoptChildGitWork"];
  private readonly moveTodos: WorkbenchSubagentControllerOptions["moveTodos"];
  private readonly threadState: WorkbenchSubagentControllerOptions["threadState"];
  private readonly messageWaits: WorkbenchSubagentControllerOptions["messageWaits"];
  private readonly gitWaits: WorkbenchSubagentControllerOptions["gitWaits"];
  private readonly taskSlices: WorkbenchSubagentControllerOptions["taskSlices"];
  private readonly remote: WorkbenchSubagentControllerOptions["remote"];
  private readonly network: WorkbenchSubagentControllerOptions["network"];
  private readonly promoteThread: WorkbenchSubagentControllerOptions["promoteThread"];
  private readonly decisions: WorkbenchSubagentControllerOptions["decisions"];
  private readonly readLimits: WorkbenchSubagentControllerOptions["readLimits"];
  private readonly compaction: WorkbenchSubagentControllerOptions["compaction"];
  private readonly noticeParent: WorkbenchSubagentControllerOptions["noticeParent"];
  private readonly adoptableChildren: WorkbenchSubagentControllerOptions["adoptableChildren"];
  /** Aborts every wait when the runtime drains, so long waits re-enter the next generation. */
  private readonly lifetime = new AbortController();
  private active = true;
  // Creation ordering cannot account for admitted messages, stops and waits.
  private readonly requests = new Set<Promise<JsonRpcResponse>>();

  constructor({
    provider,
    inbox,
    pendingInputs,
    publicThreadId,
    identities,
    onRelationshipCommitted,
    profileStore,
    resolveProjectFromCwd,
    subagentStore,
    stopThread,
    queueReleaseNote,
    takeShellPolicyNote,
    settlementHold,
    readChildActivity,
    adoptChildGitWork,
    moveTodos,
    threadState,
    messageWaits,
    gitWaits,
    remote,
    network,
    promoteThread,
    decisions,
    taskSlices,
    readLimits,
    compaction,
    noticeParent,
    adoptableChildren,
  }: WorkbenchSubagentControllerOptions) {
    this.adoptableChildren = adoptableChildren;
    this.readLimits = readLimits;
    this.compaction = compaction;
    this.noticeParent = noticeParent;
    this.remote = remote;
    this.network = network;
    this.promoteThread = promoteThread;
    this.decisions = decisions;
    this.provider = provider;
    this.inbox = inbox;
    this.pendingInputs = pendingInputs ?? (async harness => await provider(harness).interactions?.pending({ background: true }) ?? []);
    this.publicThreadId = publicThreadId;
    this.identities = identities;
    this.onRelationshipCommitted = onRelationshipCommitted;
    this.profileStore = profileStore;
    this.resolveProjectFromCwd = resolveProjectFromCwd;
    this.subagentStore = subagentStore;
    this.stopThread = stopThread;
    this.queueReleaseNote = queueReleaseNote;
    this.takeShellPolicyNote = takeShellPolicyNote;
    this.settlementHold = settlementHold;
    this.readChildActivity = readChildActivity;
    this.adoptChildGitWork = adoptChildGitWork;
    this.moveTodos = moveTodos;
    this.threadState = threadState;
    this.messageWaits = messageWaits;
    this.gitWaits = gitWaits;
    this.taskSlices = taskSlices;
  }

  beginRuntimeDrain() {
    this.active = false;
    if (!this.lifetime.signal.aborted) this.lifetime.abort(new Error("Subagent wait cancelled for runtime reload."));
  }

  async dispose() {
    this.beginRuntimeDrain();
    await Promise.all(this.requests);
  }

  /**
   * `signal` is the caller's: aborting it ends a wait at once, wherever the wait still awaits. `invocation` is the agent call a
   * reload replays; an approval it forwards belongs to it.
   */
  handleRequest(message: JsonRpcRequest, signal?: AbortSignal, invocation?: AbortSignal): Promise<JsonRpcResponse> {
    const operation = Promise.resolve().then(() => this.handleRequestOwned(message, signal, invocation));
    this.requests.add(operation);
    return operation.finally(() => this.requests.delete(operation));
  }

  private async handleRequestOwned(message: JsonRpcRequest, callerSignal?: AbortSignal, invocation?: AbortSignal): Promise<JsonRpcResponse> {
    const id = message.id ?? null;
    try {
      if (!this.active) throw new Error("Subagent controller is draining for runtime reload.");
      const params = isRecord(message.params) ? { ...message.params } : {};
      if (message.method === "workbench/subagent/wait") {
        const signal = callerSignal ? AbortSignal.any([callerSignal, this.lifetime.signal]) : this.lifetime.signal;
        return { id, result: await this.waitWithYield(params, signal) };
      }
      if (message.method === "workbench/subagent/approval" || message.method === "workbench/subagent/forward"
        || message.method === "workbench/subagent/shell-policy") {
        const signal = callerSignal ? AbortSignal.any([callerSignal, this.lifetime.signal]) : this.lifetime.signal;
        await this.canonicalParams(params);
        return { id, result: message.method === "workbench/subagent/approval" ? await this.approval(params, signal, invocation)
          : message.method === "workbench/subagent/forward" ? await this.forward(params, signal)
          : await this.shellPolicy(params, signal) };
      }
      await this.canonicalParams(params);
      switch (message.method) {
        case "workbench/subagent/list": return { id, result: await this.list(params) };
        case "workbench/subagent/profiles": return { id, result: await this.profiles(params, callerSignal ?? this.lifetime.signal) };
        case "workbench/subagent/create": return { id, result: await this.create(params, callerSignal ?? this.lifetime.signal) };
        case "workbench/subagent/stop": return { id, result: await this.stop(params, callerSignal ?? this.lifetime.signal) };
        case "workbench/subagent/settle": return { id, result: await this.settle(params, callerSignal ?? this.lifetime.signal) };
        default: throw new Error(`Unsupported Workbench subagent method: ${message.method ?? "unknown"}`);
      }
    } catch (error) {
      return { id, error: { code: -32000, message: error instanceof Error ? error.message : "Workbench subagent request failed." } };
    }
  }

  /** Replace caller-supplied thread references in `params` with canonical thread ids of the caller's project. */
  private async canonicalParams(params: Record<string, unknown>) {
    if (!this.identities) return params;
    const { project } = await this.resolveProjectFromCwd(requiredString(params, "cwd"), {
      endpointName: "Workbench subagent", ownerThreadId: typeof params.callerThreadId === "string" ? params.callerThreadId : null,
    });
    const canonicalId = async (threadId: string, remoteAllowed = false) => {
      const identity = await this.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), projectId: project.id });
      // Children in other folders or on other daemons are named by their own ids; ownership checks them against relationships.
      if (!identity && remoteAllowed) return ThreadReferenceSchema.parse(threadId) as unknown as WorkbenchThreadId;
      if (!identity) throw new Error("Subagent thread identity is unavailable in this project.");
      return identity.threadId;
    };
    for (const key of ["callerThreadId", "parentThreadId", "threadId"] as const) {
      if (typeof params[key] === "string") params[key] = await canonicalId(params[key], key === "threadId");
    }
    if (Array.isArray(params.threadIds)) params.threadIds = await Promise.all(params.threadIds.map((threadId) => {
      if (typeof threadId !== "string") throw new Error("Subagent thread IDs must be strings.");
      return canonicalId(threadId, true);
    }));
    return params;
  }

  mutateProfile(value: unknown) {
    return this.profileStore.mutate(value);
  }

  /** The provider a child runs on now, which receives its native commands. */
  private threadProvider(threadId: WorkbenchThreadId) {
    const harness = this.identities.provider(threadId);
    if (!harness) throw new Error("The subagent thread has no provider session.");
    return harness;
  }

  private readThreadId(params: Record<string, unknown>, key: string) {
    return this.identities.knownThread(ThreadReferenceSchema.parse(requiredString(params, key))).threadId;
  }

  private async resolveThreadHarness(
    threadId: string,
    cwd: string,
    project: AgentEndpointProjectResolution["project"],
    label: string,
    knownHarness?: WorkbenchHarness,
  ) {
    const identity = await this.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), projectId: project.id });
    if (!identity) throw new Error(`${label} has no admitted identity.`);
    const nativeHarness = identity.bindings[0]?.harness ?? knownHarness;
    if (!nativeHarness) throw new Error(`${label} has no native execution.`);
    const harness = WorkbenchHarnessSchema.parse(nativeHarness);
    const thread = await this.provider(harness).threads.read(identity.threadId);
    const threadProject = await this.resolveProjectFromCwd(thread.cwd, { endpointName: label, ownerThreadId: identity.threadId });
    if (threadProject.project.id === project.id) return { harness, thread, threadId: identity.threadId };
    throw new Error(`${label} does not belong to this cwd project.`);
  }

  private async resolveCaller(
    params: Record<string, unknown>,
    {
      knownHarness,
      requestedProject,
    }: {
      knownHarness?: WorkbenchHarness;
      requestedProject?: AgentEndpointProjectResolution;
    } = {},
  ) {
    const callerThreadId = requiredString(params, "callerThreadId");
    const cwd = requiredString(params, "cwd");
    const resolvedProject = requestedProject ?? await this.resolveProjectFromCwd(cwd, { endpointName: "Workbench subagent", ownerThreadId: callerThreadId });
    const caller = await this.resolveThreadHarness(
      callerThreadId,
      cwd,
      resolvedProject.project,
      "Workbench subagent caller",
      knownHarness,
    );
    return { callerThreadId: caller.threadId, cwd, harness: caller.harness, project: resolvedProject.project };
  }

  /**
   * Every direct child of the caller, settled or not, joined with its lifecycle here or on its own daemon. `joinActivity`
   * adds the live facts only an unsettled list shows, and only for the children that list displays; `only` narrows to those children.
   */
  private async summaries(
    params: Record<string, unknown>, signal: AbortSignal, joinActivity = false, only?: ReadonlySet<WorkbenchThreadId>,
  ): Promise<WorkbenchSubagentSummary[]> {
    const cwd = requiredString(params, "cwd");
    const parentThreadId = this.readThreadId(params, typeof params.parentThreadId === "string" ? "parentThreadId" : "callerThreadId");
    const project = await this.resolveProjectFromCwd(cwd, { endpointName: "Workbench subagent list", ownerThreadId: parentThreadId });
    const relationships = (await this.subagentStore.list({ parentThreadId, projectId: project.project.id })).subagents
      .filter(record => !only || only.has(record.threadId));
    const wantsRemote = Boolean(this.remote) && relationships.some(record => record.location);
    const caller = wantsRemote ? await this.remoteCaller(params) : null;
    const remoteRows = wantsRemote
      ? await this.remote!.read(caller!, relationships, signal) : new Map<WorkbenchThreadId, RemoteChildRow>();
    const rows = await Promise.all(relationships.map(async (relationship): Promise<WorkbenchSubagentSummary> => {
      const row = remoteRows.get(relationship.threadId);
      if (row) return {
        ...relationship, activityStatus: row.lifecycle.kind === "working" ? "active" as const : "inactive" as const,
        lastActivityAt: row.activityAt, lifecycle: row.lifecycle, forwarded: row.pinned, claimWait: row.claimWait,
      };
      const entry = await this.threadState?.getEntry(project.project.id, relationship.threadId);
      return entry?.entryKind === "subagent"
        ? { ...relationship, activityStatus: entry.lifecycle.kind === "working" ? "active" as const : "inactive" as const, lastActivityAt: entry.activityAt, lifecycle: entry.lifecycle, forwarded: entry.forwarded, claimWait: this.gitWaits?.read(relationship.threadId) }
        : { ...relationship, activityStatus: "unknown" as const, lastActivityAt: relationship.updatedAt, forwarded: false };
    }));
    if (!joinActivity) return rows;
    const live = rows.filter(row => !row.lifecycle?.settled);
    const reported = caller
      ? await this.remote!.activity(caller, live, signal) : new Map<WorkbenchThreadId, WorkbenchSubagentActivity>();
    await Promise.all(live.map(async (row) => {
      if (row.location || !this.readChildActivity) return;
      reported.set(row.threadId, { kind: "reported", ...await this.readChildActivity(row.threadId) });
    }));
    return rows.map((row) => {
      const activity = reported.get(row.threadId);
      return activity ? { ...row, activity } : row;
    });
  }

  private async list(params: Record<string, unknown>) {
    const wantsSettled = params.settled === true;
    const joined = await this.summaries(params, this.lifetime.signal, !wantsSettled);
    const filtered = joined.filter((relationship) => Boolean(relationship.lifecycle?.settled) === wantsSettled).sort((left, right) => {
      const rank = (record: WorkbenchSubagentSummary) => record.lifecycle?.kind === "needsAttention" ? 0 : record.lifecycle?.kind === "completed" || record.lifecycle?.kind === "stopped" ? 1 : 2;
      return rank(left) - rank(right) || Number(Boolean(right.forwarded)) - Number(Boolean(left.forwarded)) || right.lastActivityAt - left.lastActivityAt || left.threadId.localeCompare(right.threadId);
    });
    if (!wantsSettled) return { nextCursor: null, subagents: filtered };
    const offset = typeof params.cursor === "string" && /^\d+$/u.test(params.cursor) ? Number(params.cursor) : 0;
    const limit = typeof params.limit === "number" ? Math.min(20, Math.max(1, params.limit)) : 20;
    const subagents = filtered.slice(offset, offset + limit);
    return { nextCursor: offset + subagents.length < filtered.length ? String(offset + subagents.length) : null, subagents };
  }

  private async profiles(params: Record<string, unknown>, signal: AbortSignal) {
    const all = params.all === true;
    if (typeof params.folder === "string") {
      const { target, profiles, usage } = await this.requireRemote().profiles(await this.remoteCaller(params), params.folder, signal);
      const listing = `Profiles for ${target.rootPath} on ${target.hostname}.\n${renderSubagentProfilesOutput(profiles, usage, { all })}`;
      return { text: target.daemonId === this.network?.self()?.daemonId ? listing
        : formatUntrustedRemoteOutput({ hostname: target.hostname, source: `profiles for ${target.rootPath}` }, listing) };
    }
    const cwd = requiredString(params, "cwd");
    await this.resolveProjectFromCwd(cwd, {
      endpointName: "Workbench subagent profiles", ownerThreadId: typeof params.callerThreadId === "string" ? params.callerThreadId : null,
    });
    const { profiles } = await this.profileStore.read();
    const usage = this.readLimits ? await readSubagentProfileUsage(profiles, this.readLimits) : null;
    return { text: renderSubagentProfilesOutput(profiles, usage, { all }) };
  }

  private buildPromptContext(name: string, workbenchOrigin: string | undefined): WorkbenchMessageContext {
    return {
      subagentName: name,
      workbenchOrigin: workbenchOrigin ?? null,
      workflowIds: ["subagent"],
    };
  }

  private async create(params: Record<string, unknown>, signal: AbortSignal) {
    const caller = await this.resolveCaller(params);
    if (await this.isManagedCaller(caller.project.id, caller.callerThreadId)) {
      throw new Error("Workbench subagents cannot create their own subagents.");
    }
    const template = params.template === true;
    const name = requireAgentName(requiredString(params, "name"));
    if (typeof params.folder === "string") {
      if (template && hasRecipientSelectors(requiredString(params, "message"))) {
        throw new Error("Template selectors resolve only for subagents in this folder; render them out of briefs sent with folder.");
      }
      return await this.requireRemote().create(await this.remoteCaller(params), {
        address: params.folder, profileId: requiredString(params, "profileId"), name,
        title: requiredString(params, "title"), message: requiredString(params, "message"),
        userVisibleSimpleVersion: requiredString(params, "userVisibleSimpleVersion"),
      }, signal);
    }
    const profileId = requiredString(params, "profileId");
    const title = requiredString(params, "title");
    const userMessage = requiredString(params, "message");
    const userVisibleSimpleVersion = requiredString(params, "userVisibleSimpleVersion");
    const workbenchOrigin = typeof params.workbenchOrigin === "string" ? params.workbenchOrigin : undefined;
    let result: { threadId: WorkbenchThreadId; [SUBAGENT_IDENTITIES_KEY]: WorkbenchSubagentIdentity[] } | null = null;
    const operation = this.createQueue.catch(() => undefined).then(async () => {
      await this.assertChildNameFree(caller.callerThreadId, caller.project.id, name);
      const profile = (await this.profileStore.read()).profiles.find((candidate) => candidate.id === profileId);
      if (!profile) throw new Error("That profile does not exist.");
      const reservationId = randomUUID();
      const now = Date.now();
      const reservation = await this.subagentStore.reserve({
        createdAt: now, cwd: caller.cwd,
        name, parentThreadId: caller.callerThreadId, profileId: profile.id, profileName: profile.name,
        projectId: caller.project.id, reservationId, title, updatedAt: now,
      });
      let childId: WorkbenchThreadId | null = null;
      try {
        const threads = this.provider(profile.harness).threads;
        const start = await threads.create({
          cwd: caller.cwd,
          profile: { kind: "profile", profileId: profile.id, settings: copyComposerSettings(profile) },
          context: this.buildPromptContext(name, workbenchOrigin),
        });
        childId = await this.publicThreadId(ThreadReferenceSchema.parse(start.id), caller.project.id);
        const startedAt = Date.now();
        const { reservationId: _reservationId, ...metadata } = reservation;
        const record = { ...metadata, threadId: childId, updatedAt: startedAt };
        await this.subagentStore.replace(caller.callerThreadId, reservationId, record);
        await this.onRelationshipCommitted(record);
        await threads.rename(childId, title);
        await this.inbox.agentTurn(childId, {
          cwd: caller.cwd, context: this.buildPromptContext(name, workbenchOrigin),
          message: {
            message: userMessage,
            senderName: PARENT_AGENT_NAME,
            senderThreadId: caller.callerThreadId,
            userVisibleSimpleVersion,
            ...(template ? { template: true as const } : {}),
          },
        }, { holdFor: null });
        result = { threadId: childId, [SUBAGENT_IDENTITIES_KEY]: [subagentIdentity(record)] };
      } catch (error) {
        try {
          // Removal by reservation ID leaves an activated child's membership intact.
          await this.subagentStore.remove(caller.callerThreadId, reservationId);
        } catch (cleanupError) {
          throw new AggregateError([error, cleanupError], "Subagent creation failed and its reservation could not be released.", { cause: cleanupError });
        }
        throw new Error(`${error instanceof Error ? error.message : String(error)}${childId ? ` (subagent thread ${await this.publicThreadId(childId, caller.project.id)})` : ""}`, { cause: error });
      }
    });
    this.createQueue = operation.then(() => undefined, () => undefined);
    await operation;
    if (!result) throw new Error("Subagent creation did not return a thread id.");
    await this.pushRostersIfRemote(params, signal);
    return result;
  }

  /**
   * Whether a thread here is a managed subagent, which may hold no children. A forwarded child works like a top-level thread,
   * so its entry, not its relationship row, decides; without thread state, any relationship row counts.
   */
  private async isManagedCaller(projectId: ProjectId, threadId: WorkbenchThreadId) {
    const entry = await this.threadState?.getEntry(projectId, threadId);
    if (entry) return isManagedSubagent(entry);
    return (await this.subagentStore.list({ projectId })).subagents.some(record => record.threadId === threadId);
  }

  private async assertChildNameFree(parentThreadId: WorkbenchThreadId, projectId: ProjectId, name: string) {
    const relationships = await this.subagentStore.list({ parentThreadId, projectId });
    const sameName = relationships.subagents.filter((relationship) => relationship.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase());
    for (const relationship of sameName) {
      if (await this.holdsName(relationship)) throw new Error(`An unsettled direct child already owns the name ${relationship.name}.`);
    }
  }

  /** Remote children's settlement is recorded on their relationship; local ones read lifecycle here. */
  private async holdsName(record: WorkbenchSubagentRelationship) {
    if (record.location) return record.location.settledAt === null;
    const entry = await this.threadState?.getEntry(record.projectId, record.threadId);
    return !entry || entry.entryKind !== "subagent" || !entry.lifecycle.settled;
  }

  /**
   * The user undoing a parent's promotion: the promoted thread, in this folder, another folder or on another daemon, becomes
   * that parent's subagent again, keeping its turn and work, and the parent hears it from the child. The caller proves the
   * parent promoted it.
   */
  async takeBack({ cwd, name, parentThreadId, childThreadId, projectId }: {
    cwd: string; name: string; parentThreadId: WorkbenchThreadId; childThreadId: WorkbenchThreadId; projectId: ProjectId;
  }) {
    const operation = this.createQueue.catch(() => undefined).then(async () => {
      const [parent, child] = await Promise.all([
        this.identities.resolve({ threadId: parentThreadId }), this.identities.resolve({ threadId: childThreadId }),
      ]);
      const parentHarness = this.identities.provider(parentThreadId);
      if (!parentHarness || parent?.projectId !== projectId) throw new Error("This thread is not on this daemon.");
      if (await this.isManagedCaller(projectId, parentThreadId)) {
        throw new Error("This thread is a subagent, and subagents can't have their own.");
      }
      await this.assertChildNameFree(parentThreadId, projectId, name);
      let senderHost: string | null = null;
      if (child?.bindings.length && child.projectId === projectId) {
        const { title, profileId, profileName } = await adoptablePromotedThread(
          await this.threadState?.getEntry(projectId, childThreadId) ?? null, name, () => this.profileStore.read());
        const now = Date.now();
        const reservationId = randomUUID();
        const { reservationId: _reservationId, ...metadata } = await this.subagentStore.reserve({
          createdAt: now, cwd, name, parentThreadId, profileId, profileName, projectId, reservationId, title, updatedAt: now,
        });
        const record = { ...metadata, threadId: childThreadId };
        await this.subagentStore.replace(parentThreadId, reservationId, record);
        await this.onRelationshipCommitted(record);
      } else {
        const parentEntry = await this.threadState?.getEntry(projectId, parentThreadId);
        ({ hostname: senderHost } = await this.requireRemote().takeBack(
          { threadId: parentThreadId, cwd, projectId, title: parentEntry?.entryKind === "draft" ? "agent" : parentEntry?.title || "agent" },
          { threadId: childThreadId, name }, AbortSignal.timeout(REMOTE_TAKE_BACK_TIMEOUT_MS)));
      }
      const publicChildId = child ? await this.publicThreadId(childThreadId, child.projectId) : childThreadId;
      await this.inbox.agentTurn(parentThreadId, {
        cwd,
        message: {
          message: `The user made me (${name}, thread ${publicChildId}) your subagent again. I keep my turn and my work; manage and settle me like any child.`,
          senderName: name,
          senderThreadId: childThreadId,
          ...(senderHost ? { senderHost } : {}),
          userVisibleSimpleVersion: `${name} is a subagent again.`,
        },
      }, { holdFor: null });
    });
    this.createQueue = operation.then(() => undefined, () => undefined);
    await operation;
  }

  /** Every family change re-pushes the full sibling roster to children in other folders, so their daemons admit new siblings. */
  private async pushRostersIfRemote(params: Record<string, unknown>, signal: AbortSignal) {
    if (!this.remote) return;
    const caller = await this.resolveCaller(params);
    const children = (await this.subagentStore.list({ parentThreadId: caller.callerThreadId, projectId: caller.project.id })).subagents;
    if (children.some(record => record.location && record.location.settledAt === null)) {
      await this.remote.pushRosters(await this.remoteCaller(params), signal);
    }
  }

  async resolveGitArcPeer(input: { cwd: string; parentThreadId: WorkbenchThreadId; name: string }) {
    const records = await this.ownedRecords({ cwd: input.cwd, callerThreadId: input.parentThreadId, name: input.name });
    const record = records[0];
    if (!record) throw new Error("The owned subagent is unavailable.");
    if (record.location) throw new Error(`Subagent ${record.name} works in another folder; Git claims cannot move between folders.`);
    await this.assertManaged(record.projectId, records, "move claims to or from");
    return { identity: subagentIdentity(record), threadId: record.threadId };
  }

  /** The identity of `threadId` when it is the caller's own child, settled or not; any other thread has none. */
  async findOwnedSubagentIdentity(input: { cwd: string; parentThreadId: WorkbenchThreadId; threadId: WorkbenchThreadId }) {
    const project = await this.resolveProjectFromCwd(input.cwd, { endpointName: "Workbench subagent", ownerThreadId: input.parentThreadId });
    const records = await this.subagentStore.getOwnedMany(input.parentThreadId, project.project.id, [input.threadId]);
    const record = records?.[0];
    return record ? subagentIdentity(record) : null;
  }

  private async ownedRecords(params: Record<string, unknown>) {
    const callerThreadId = this.readThreadId(params, "callerThreadId");
    const cwd = requiredString(params, "cwd");
    const project = await this.resolveProjectFromCwd(cwd, { endpointName: "Workbench subagent", ownerThreadId: callerThreadId });
    // canonicalParams already resolved local ids; a remote child's id is checked against relationships below.
    const threadIds = Array.isArray(params.threadIds) || typeof params.threadId === "string"
      ? requiredThreadIds(params).map(threadId => ThreadReferenceSchema.parse(threadId) as unknown as WorkbenchThreadId) : [];
    const rawNames = Array.isArray(params.threadNames) ? params.threadNames : Array.isArray(params.names) ? params.names : [params.threadName ?? params.name];
    const threadNames = rawNames
      .map((value) => typeof value === "string" ? value.trim() : "")
      .filter(Boolean);
    if (!threadIds.length && !threadNames.length) throw new Error("threadIds or threadNames are required.");
    if (new Set(threadNames.map((name) => name.toLocaleLowerCase())).size !== threadNames.length) throw new Error("threadNames must be unique.");
    if (threadNames.length) {
      const relationships = await this.subagentStore.list({ parentThreadId: callerThreadId, projectId: project.project.id });
      for (const name of threadNames) {
        const matches = relationships.subagents.filter((record) => record.name.trim().toLocaleLowerCase() === name.toLocaleLowerCase());
        const unsettled = [] as WorkbenchSubagentRelationship[];
        for (const record of matches) if (await this.holdsName(record)) unsettled.push(record);
        if (unsettled.length !== 1) throw new Error(unsettled.length ? `Subagent name ${name} is ambiguous.` : `Unsettled subagent ${name} was not found.`);
        threadIds.push(unsettled[0]!.threadId);
      }
    }
    if (new Set(threadIds).size !== threadIds.length) throw new Error("Subagent targets must resolve uniquely.");
    const records = await this.subagentStore.getOwnedMany(callerThreadId, project.project.id, threadIds);
    if (!records) {
      throw new Error("Every requested subagent must be owned by the current thread.");
    }
    return records;
  }

  /** A sealed child runs one of its parent's pending task slices for the user. */
  async sealedRun(parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId) {
    return await this.taskSlices?.()?.sealedRun(parentThreadId, threadId) ?? false;
  }

  /**
   * A forwarded child works with the user, so its parent may only message it, settle it once done, and forward it or take
   * it back; a sealed one (a task slice run) refuses even those until the user resolves its slice. Remote children's
   * forwarding lives on their own daemons, which refuse the same.
   */
  private async assertManaged(
    projectId: ProjectId, records: readonly WorkbenchSubagentRelationship[], action: string, forwardedMay = false,
  ) {
    for (const record of records) {
      if (await this.sealedRun(record.parentThreadId, record.threadId)) {
        throw new Error(`Subagent ${record.name} runs the user's task slice: you cannot reach it until the user resolves the slice.`);
      }
    }
    if (forwardedMay || !this.threadState) return;
    const entries = await Promise.all(records.filter(record => !record.location)
      .map((record) => this.threadState!.getEntry(projectId, record.threadId)));
    const forwarded = entries.find((entry) => entry?.entryKind === "subagent" && entry.forwarded);
    if (forwarded?.entryKind === "subagent") {
      throw new Error(`Subagent ${forwarded.name} is forwarded: the user works with it directly, so you cannot ${action} it. Message it with message_agent; Workbench notes when it blocks.`);
    }
  }

  private async pendingQuestionnaire(record: WorkbenchSubagentRelationship) {
    return (await this.pendingInputs(this.threadProvider(record.threadId))).find((entry) => entry.threadId === record.threadId) ?? null;
  }

  private async waitWithYield(params: Record<string, unknown>, caller: AbortSignal) {
    const deadline = z.number().int().positive().parse(params.yieldUntil);
    const expiry = new AbortController();
    const yielded = new Error("Subagent wait yielded.");
    const timer = setTimeout(() => expiry.abort(yielded), Math.max(0, deadline - Date.now()));
    const signal = AbortSignal.any([caller, expiry.signal]);
    const canonical = this.canonicalParams(params);
    try {
      return await untilAborted(canonical.then(resolved => this.waitIncludingSlices(resolved, signal)), signal);
    } catch (error) {
      if (error !== yielded || caller.aborted) throw error;
      return { yielded: true, output: await this.yieldOutput(await canonical, caller) };
    } finally {
      clearTimeout(timer);
    }
  }

  /** The selected children's live progress; a failed read still yields, saying why progress is missing. */
  private async yieldOutput(params: Record<string, unknown>, signal: AbortSignal) {
    const fallback = "No selected child became ready before the yield time. Inspect progress or wait again.";
    if (!selectsChildren(params)) return fallback;
    try {
      const selected = new Set((await this.ownedRecords(params)).map(record => record.threadId));
      return renderSubagentYieldOutput(await this.summaries(params, signal, true, selected));
    } catch (error) {
      signal.throwIfAborted();
      return `${fallback}\nProgress could not be read: ${error instanceof Error ? error.message : String(error)}`;
    }
  }

  /** Waits on named children and task slices together: whichever is ready first answers and the other wait ends. */
  private async waitIncludingSlices(params: Record<string, unknown>, signal: AbortSignal) {
    const sliceIds = Array.isArray(params.sliceIds) ? z.array(z.uuid()).parse(params.sliceIds) : [];
    if (!sliceIds.length) return await this.wait(params, signal);
    const taskSlices = this.taskSlices?.();
    if (!taskSlices) throw new Error("Task slices are unavailable on this daemon.");
    const hasChildren = selectsChildren(params);
    const loser = new AbortController();
    const shared = AbortSignal.any([signal, loser.signal]);
    const slices = taskSlices.wait(requiredString(params, "callerThreadId"), sliceIds, shared, hasChildren)
      .then(({ slice, runName }) => ({ output: renderTaskSliceWaitOutput(slice.id, slice.title, slice.state, runName) }));
    const children = hasChildren ? this.wait(params, shared) : null;
    // The target that loses the race rejects once aborted; nobody awaits it.
    for (const pending of [slices, children]) pending?.catch(() => undefined);
    try {
      return await (children ? Promise.race([slices, children]) : slices);
    } finally {
      loser.abort(new Error("Another wait target answered first."));
    }
  }

  private async claimWaitOutput(record: WorkbenchSubagentRelationship, claims: GitArcWait) {
    const roster = await this.subagentStore.list({ parentThreadId: record.parentThreadId, projectId: record.projectId });
    const names = new Map(roster.subagents.map(child => [child.threadId, child.name]));
    return {
      claimWait: { threadId: record.threadId, ...claims },
      output: renderSubagentClaimWait(record.name, claims, record.parentThreadId, names),
    };
  }

  private async wait(params: Record<string, unknown>, signal: AbortSignal) {
    const records = await this.ownedRecords(params);
    return { ...await this.waitOn(records, params, signal), [SUBAGENT_IDENTITIES_KEY]: records.map(subagentIdentity) };
  }

  private async waitOn(records: WorkbenchSubagentRelationship[], params: Record<string, unknown>, signal: AbortSignal) {
    await this.assertManaged(records[0]!.projectId, records, "wait on");
    signal.throwIfAborted();
    const waitingForParent = () => records.find(record => this.messageWaits?.isWaitingFor(record.threadId, record.parentThreadId));
    const messageWaitOutput = (record: WorkbenchSubagentRelationship) => ({ output: `${record.name} is waiting for a message from you.` });
    if (this.remote && records.some(record => record.location)) {
      return await this.waitAcrossFolders(params, records, waitingForParent, messageWaitOutput, signal);
    }
    if (this.threadState) {
      type Ready =
        | { kind: "message"; record: WorkbenchSubagentRelationship }
        | { kind: "claims"; record: WorkbenchSubagentRelationship; claims: GitArcWait }
        | { kind: "lifecycle"; entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>; record: WorkbenchSubagentRelationship };
      const recordIds = new Set<string>(records.map((record) => record.threadId));
      const selectReady = async (): Promise<Ready | null> => {
        const waiting = waitingForParent();
        if (waiting) return { kind: "message", record: waiting };
        for (const record of records) {
          const claims = this.gitWaits?.read(record.threadId);
          if (claims) return { kind: "claims", record, claims };
        }
        for (const record of records) {
          const entry = await this.threadState!.getEntry(record.projectId, record.threadId);
          if (signal.aborted) throw signal.reason;
          if (entry?.entryKind === "subagent" && await this.childTurnEnded(entry)) return { kind: "lifecycle", entry, record };
        }
        return null;
      };
      const reselect = () => { void selectReady().then(value => { if (value) selected.resolve(value); }, selected.reject); };
      const selected = Promise.withResolvers<Ready>();
      const onAbort = () => selected.reject(signal.reason);
      const unsubscribeMessages = this.messageWaits?.subscribePending(() => {
        const record = waitingForParent();
        if (record) selected.resolve({ kind: "message", record });
      });
      const unsubscribeClaims = this.gitWaits?.subscribe(threadId => {
        const record = records.find(record => record.threadId === threadId);
        const claims = record && this.gitWaits?.read(threadId);
        if (record && claims) selected.resolve({ kind: "claims", record, claims });
      });
      const unsubscribeState = this.threadState.subscribe((projectId, entry) => {
        if (entry.entryKind !== "subagent" || projectId !== records[0]!.projectId || !recordIds.has(entry.threadId)) return;
        if (!entry.forwarded && entry.lifecycle.kind === "working") return;
        const record = records.find(candidate => candidate.threadId === entry.threadId);
        if (!record) return;
        void this.childTurnEnded(entry).then(ended => { if (ended) selected.resolve({ kind: "lifecycle", entry, record }); }, selected.reject);
      });
      // A compaction ending moves no lifecycle, so its end must wake the wait itself.
      const unsubscribeCompaction = this.compaction?.subscribe(threadId => { if (recordIds.has(threadId)) reselect(); });
      signal.addEventListener("abort", onAbort, { once: true });
      let ready: Ready;
      try {
        if (signal.aborted) onAbort();
        else reselect();
        ready = await selected.promise;
      } finally {
        unsubscribeMessages?.();
        unsubscribeClaims?.();
        unsubscribeState();
        unsubscribeCompaction?.();
        signal.removeEventListener("abort", onAbort);
      }
      if (ready.kind === "message") return messageWaitOutput(ready.record);
      if (ready.kind === "claims") return await this.claimWaitOutput(ready.record, ready.claims);
      if (ready.entry.forwarded) return { output: forwardedWaitOutput(ready.record.name, await this.publicThreadId(ready.record.threadId, ready.record.projectId)) };
      const thread = await this.provider(this.threadProvider(ready.record.threadId)).threads.readLatest(ready.record.threadId);
      const pending = ready.entry.lifecycle.kind === "needsAttention" && ready.entry.lifecycle.reason === "pendingInput"
        ? await this.pendingQuestionnaire(ready.record)
        : null;
      return { output: renderSubagentWaitResultOutput({
        multiplexed: records.length > 1,
        name: ready.record.name,
        outcome: pending ? "needs-interaction" : "finished",
        output: pending
          ? this.withShellPolicyNote(ready.record.threadId, renderSubagentQuestionnaireOutput(thread, pending.request))
          : this.withNotes(ready.record.threadId, renderSubagentTurnOutput(thread, ready.entry.lifecycle)),
        threadId: await this.publicThreadId(ready.record.threadId, ready.record.projectId),
      }) };
    }
    while (true) {
      const waiting = waitingForParent();
      if (waiting) return messageWaitOutput(waiting);
      for (const record of records) {
        const claims = this.gitWaits?.read(record.threadId);
        if (claims) return await this.claimWaitOutput(record, claims);
      }
      const pendingByScope = new Map<string, Promise<readonly WorkbenchPendingUserInputRequest[]>>();
      const states = await Promise.all(records.map(async (record) => {
        const harness = this.threadProvider(record.threadId);
        const scopeKey = `${harness}\0${record.cwd}`;
        let pendingPromise = pendingByScope.get(scopeKey);
        if (!pendingPromise) {
          pendingPromise = this.pendingInputs(harness);
          pendingByScope.set(scopeKey, pendingPromise);
        }
        const [thread, pending] = await Promise.all([
          this.provider(harness).threads.read(record.threadId, { background: true }),
          pendingPromise,
        ]);
        return { pending: pending.find((entry) => entry.threadId === record.threadId) ?? null, record, thread };
      }));
      const nowWaiting = waitingForParent();
      if (nowWaiting) return messageWaitOutput(nowWaiting);
      const questionnaireState = states.find((state) => state.pending);
      if (questionnaireState?.pending) {
        const thread = await this.provider(this.threadProvider(questionnaireState.record.threadId)).threads.readLatest(questionnaireState.record.threadId);
        return { output: renderSubagentWaitResultOutput({
          multiplexed: records.length > 1,
          name: questionnaireState.record.name,
          outcome: "needs-interaction",
          output: renderSubagentQuestionnaireOutput(thread, questionnaireState.pending.request),
          threadId: await this.publicThreadId(questionnaireState.record.threadId, questionnaireState.record.projectId),
        }) };
      }
      const finishedState = states.find((state) => state.thread.status === "idle" || state.thread.status === "systemError");
      if (finishedState) {
        const thread = await this.provider(this.threadProvider(finishedState.record.threadId)).threads.readLatest(finishedState.record.threadId);
        if (thread.status === "active" || thread.status === "notLoaded") {
          await delay(POLL_INTERVAL_MS, signal);
          continue;
        }
        return { output: renderSubagentWaitResultOutput({
          multiplexed: records.length > 1,
          name: finishedState.record.name,
          outcome: "finished",
          output: this.withNotes(finishedState.record.threadId, renderSubagentTurnOutput(thread, null)),
          threadId: await this.publicThreadId(finishedState.record.threadId, finishedState.record.projectId),
        }) };
      }
      await delay(POLL_INTERVAL_MS, signal);
    }
  }

  /**
   * Waits that include children in other folders read them from their own daemons: each read follows a reported child
   * change, a local change, a parent message wait, or a slow poll for reports lost while no app relayed.
   */
  private async waitAcrossFolders(
    params: Record<string, unknown>,
    records: readonly WorkbenchSubagentRelationship[],
    waitingForParent: () => WorkbenchSubagentRelationship | undefined,
    messageWaitOutput: (record: WorkbenchSubagentRelationship) => { output: string },
    signal: AbortSignal,
  ) {
    const remote = this.requireRemote();
    const caller = await this.remoteCaller(params);
    const self = this.network?.self()?.daemonId ?? null;
    while (true) {
      const waiting = waitingForParent();
      if (waiting) return messageWaitOutput(waiting);
      const rows = await remote.read(caller, records, signal);
      for (const record of records) {
        const threadId = await this.publicThreadId(record.threadId, record.projectId).catch(() => record.threadId);
        const row = rows.get(record.threadId);
        const claims = row?.claimWait ?? (!record.location ? this.gitWaits?.read(record.threadId) : null);
        if (claims) {
          const result = await this.claimWaitOutput(record, claims);
          return record.location && record.location.daemonId !== self
            ? { ...result, output: formatUntrustedRemoteOutput({ hostname: record.location.hostname, source: `subagent ${record.name}` }, result.output) }
            : result;
        }
        if (row && (row.pinned || (row.lifecycle.kind !== "working" && !row.compacting))) {
          if (row.pinned) return { output: forwardedWaitOutput(record.name, threadId) };
          const text = row.output ?? "";
          const output = record.location!.daemonId === self ? text
            : formatUntrustedRemoteOutput({ hostname: record.location!.hostname, source: `subagent ${record.name}` }, text);
          return { output: renderSubagentWaitResultOutput({
            multiplexed: records.length > 1, name: record.name, outcome: row.needsInteraction ? "needs-interaction" : "finished",
            output, threadId,
          }) };
        }
        if (record.location || !this.threadState) continue;
        const entry = await this.threadState.getEntry(record.projectId, record.threadId);
        if (entry?.entryKind !== "subagent" || !await this.childTurnEnded(entry)) continue;
        if (entry.forwarded) return { output: forwardedWaitOutput(record.name, threadId) };
        const thread = await this.provider(this.threadProvider(record.threadId)).threads.readLatest(record.threadId);
        const pending = entry.lifecycle.kind === "needsAttention" && entry.lifecycle.reason === "pendingInput"
          ? await this.pendingQuestionnaire(record) : null;
        return { output: renderSubagentWaitResultOutput({
          multiplexed: records.length > 1, name: record.name, outcome: pending ? "needs-interaction" : "finished",
          output: pending
            ? this.withShellPolicyNote(record.threadId, renderSubagentQuestionnaireOutput(thread, pending.request))
            : this.withNotes(record.threadId, renderSubagentTurnOutput(thread, entry.lifecycle)),
          threadId,
        }) };
      }
      const woken = Promise.withResolvers<void>();
      const stops = [
        remote.subscribeChanges(parents => { if (parents.includes(caller.threadId)) woken.resolve(); }),
        this.messageWaits?.subscribePending(() => { if (waitingForParent()) woken.resolve(); }) ?? (() => undefined),
        this.gitWaits?.subscribe(threadId => { if (records.some(record => record.threadId === threadId)) woken.resolve(); }) ?? (() => undefined),
        this.threadState?.subscribe((_projectId, entry) => {
          if (entry.entryKind !== "draft" && records.some(record => record.threadId === entry.threadId)) woken.resolve();
        }) ?? (() => undefined),
        this.compaction?.subscribe(threadId => { if (records.some(record => record.threadId === threadId)) woken.resolve(); })
          ?? (() => undefined),
      ];
      try { await Promise.race([woken.promise, delay(REMOTE_WAIT_POLL_MS, signal)]); }
      finally { for (const stop of stops) stop(); }
      signal.throwIfAborted();
    }
  }

  private requireRemote() {
    if (!this.remote) throw new Error("Subagents in other folders are unavailable in this runtime.");
    return this.remote;
  }

  /** The calling parent, as cross-folder subagent commands name it to other daemons. */
  private async remoteCaller(params: Record<string, unknown>) {
    const caller = await this.resolveCaller(params);
    const thread = await this.provider(caller.harness).threads.read(caller.callerThreadId, { background: true });
    return { threadId: caller.callerThreadId, cwd: caller.cwd, projectId: caller.project.id,
      title: thread?.name?.trim() || thread?.agentNickname?.trim() || "agent" };
  }

  /** A wait answers once the child's turn ended; a hidden compaction moves no lifecycle, so the child is still working through it. */
  private async childTurnEnded(entry: Extract<WorkbenchThreadSidebarEntry, { entryKind: "subagent" }>) {
    if (entry.forwarded) return true;
    return entry.lifecycle.kind !== "working" && !await this.compaction?.isCompacting(entry.threadId);
  }

  /** A child's output with the shell policy stops its parent has not heard about. */
  private withShellPolicyNote(threadId: WorkbenchThreadId, output: string) {
    return [output, this.takeShellPolicyNote?.(threadId) ?? null].filter(Boolean).join("\n\n");
  }

  /** A finished child's output with what its parent is owed about it: queue releases and shell policy stops. */
  private withNotes(threadId: WorkbenchThreadId, output: string) {
    const queue = this.queueReleaseNote?.(threadId);
    return this.withShellPolicyNote(threadId, queue ? `${output}\n\nQueue: ${queue}` : output);
  }

  /** Show or replace the caller's shell policy over its children, pushing it to children in other folders and daemons. */
  private async shellPolicy(params: Record<string, unknown>, signal: AbortSignal) {
    const caller = await this.resolveCaller(params);
    if (params.rules === undefined) return { output: renderSubagentShellPolicy(await this.subagentStore.readShellPolicy(caller.callerThreadId)) };
    const rules = z.array(SubagentShellRuleInputSchema).max(SUBAGENT_SHELL_POLICY_MAX_RULES).parse(params.rules)
      .map(rule => ({ profileId: rule.profileId ?? null, pattern: rule.pattern ?? null, limitMs: rule.timeoutMs }));
    await this.subagentStore.writeShellPolicy(caller.callerThreadId, rules);
    const missed = this.remote ? await this.remote.pushShellPolicy(await this.remoteCaller(params), signal) : [];
    return { output: [
      renderSubagentShellPolicy(rules),
      ...missed.map(child => `Not yet applied to ${child.name}: ${child.hostname} did not accept it; it keeps its earlier rules.`),
    ].join("\n") };
  }

  /** The caller's children for a shell audit, grouped by the daemon whose database holds their transcripts. */
  async auditChildren(params: { callerThreadId: WorkbenchThreadId; cwd: string; names?: readonly string[] | undefined }): Promise<ShellAuditChildren> {
    const caller = await this.resolveCaller(params);
    const all = (await this.subagentStore.list({ parentThreadId: caller.callerThreadId, projectId: caller.project.id })).subagents;
    const wanted = params.names?.map(name => name.toLocaleLowerCase());
    const unknown = wanted?.filter(name => !all.some(record => record.name.toLocaleLowerCase() === name)) ?? [];
    if (unknown.length) throw new Error(`No subagent of yours is named ${unknown.join(", ")}.`);
    const selected = wanted ? all.filter(record => wanted.includes(record.name.toLocaleLowerCase())) : all;
    const self = this.network?.self()?.daemonId ?? null;
    const local = selected.filter(record => !record.location || record.location.daemonId === self);
    const remote = [...Map.groupBy(selected.filter(record => record.location && record.location.daemonId !== self), record => record.location!.daemonId)]
      .map(([daemonId, group]) => ({
        daemonId, hostname: group[0]!.location!.hostname,
        children: group.map(record => ({ threadId: record.threadId, name: record.name })),
      }));
    return { local: local.map(record => ({ threadId: record.threadId, name: record.name })), remote };
  }

  /** One slice of a shell audit over the caller's children on another daemon. */
  async readRemoteAudit(params: { callerThreadId: WorkbenchThreadId; cwd: string }, daemonId: DaemonId, threadIds: readonly WorkbenchThreadId[],
    query: RemoteCommandAuditQuery, signal: AbortSignal) {
    return await this.requireRemote().audit(await this.remoteCaller(params), daemonId, threadIds, query, signal);
  }

  /** The parent forwards its children to the user, or takes them back; each child's own daemon records it. */
  private async forward(params: Record<string, unknown>, signal: AbortSignal) {
    const records = await this.ownedRecords(params);
    if (typeof params.forwarded !== "boolean") throw new Error("forwarded must be true or false.");
    const forwarded = params.forwarded;
    const adoptChildren = params.confirmAdoptChildren === true;
    await this.assertManaged(records[0]!.projectId, records, "forward", true);
    const caller = records.some(record => record.location) ? await this.remoteCaller(params) : null;
    const lines: string[] = [];
    for (const record of records) {
      const threadId = record.location ? record.threadId : await this.publicThreadId(record.threadId, record.projectId);
      try {
        if (record.location) await this.requireRemote().forward(caller!, record, forwarded, adoptChildren, signal);
        else {
          // Taking back a child with its own subagents hands them to the caller, which must confirm it.
          const children = !forwarded && !adoptChildren ? await this.adoptableChildren?.(record.projectId, record.threadId) ?? [] : [];
          if (children.length) throw new Error(adoptionRefusal(record.name, children));
          await this.setForwarded(record, forwarded);
        }
        lines.push(`${forwarded ? "Forwarded" : "Took back"} ${record.name} (${threadId}).`);
      } catch (error) {
        lines.push(`${record.name} (${threadId}) unchanged: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    return { output: lines.join("\n"), [SUBAGENT_IDENTITIES_KEY]: records.map(subagentIdentity) };
  }

  private async setForwarded(record: WorkbenchSubagentRelationship, forwarded: boolean) {
    if (!this.threadState) throw new Error("Forwarding is unavailable in this runtime.");
    const result = await this.threadState.mutate({
      method: "workbench/thread-state/forward/set", projectId: record.projectId, threadId: record.threadId, forwarded,
    });
    if (!result.accepted) throw new Error("settled subagents cannot be forwarded.");
  }

  /**
   * The user promotes a forwarded child on this daemon from the sidebar: one way, it becomes a top-level thread and leaves
   * its parent, freeing its name. The parent hears at its next input. A parent in another folder or on another daemon owns the
   * relationship, so its daemon ends it first; an unreachable one changes nothing.
   */
  async promoteForUser(projectId: ProjectId, threadId: WorkbenchThreadId) {
    const entry = await this.threadState?.getEntry(projectId, threadId);
    if (entry?.entryKind !== "subagent" || !entry.forwarded) throw new Error("Only forwarded subagents can be promoted.");
    if (entry.lifecycle.settled) throw new Error("only an unsettled subagent can be promoted.");
    if (!this.promoteThread) throw new Error("Promotion is unavailable in this runtime.");
    if (entry.parentDaemonId) {
      await this.requireRemote().endForPromotion(entry);
      await this.promoteThread(threadId);
      return;
    }
    const record = (await this.subagentStore.getOwnedMany(entry.parentThreadId, projectId, [threadId]))?.[0];
    if (!record) throw new Error(`Subagent ${entry.name} has no parent record here.`);
    if (await this.sealedRun(record.parentThreadId, record.threadId)) {
      throw new Error(`Subagent ${record.name} runs a task slice; resolve the slice instead.`);
    }
    await this.promoteThread(record.threadId);
    await this.subagentStore.remove(record.parentThreadId, record.threadId);
    this.noticeParent?.(record.parentThreadId, renderForwardedPromotedNotice(record.name, await this.publicThreadId(record.threadId, record.projectId)));
  }

  /** Forward one child's user decision (approval or permission request) to the user on this thread, or deny it. */
  private async approval(params: Record<string, unknown>, signal: AbortSignal, invocation?: AbortSignal) {
    const decisions = this.decisions;
    if (!decisions) throw new Error("Subagent approvals are unavailable in this runtime.");
    const records = await this.ownedRecords(params);
    if (records.length !== 1) throw new Error("Name exactly one subagent.");
    const record = records[0]!;
    await this.assertManaged(record.projectId, records, "answer approvals for");
    const text = (key: string) => typeof params[key] === "string" && params[key].trim() ? params[key].trim() : null;
    const choice: SubagentApprovalChoice = params.decision === "deny"
      ? { kind: "deny", feedback: text("feedback") }
      : { kind: "forward", justification: text("justification") };
    const parent = await this.resolveCaller(params);
    const remote = record.location ? { owner: this.requireRemote(), caller: await this.remoteCaller(params) } : null;
    const asker = { harness: parent.harness, threadId: parent.callerThreadId, cwd: parent.cwd };
    return { output: await resolveSubagentApproval({
      name: record.name,
      threadId: record.threadId,
      read: async () => remote ? await remote.owner.decisions(remote.caller, record, signal) : await decisions.pendingFor(record.threadId),
      decide: async (requestKey, answer) => remote
        ? await remote.owner.decide(remote.caller, record, requestKey, answer, signal)
        : await decisions.decide({ threadId: record.threadId, requestKey, answer }),
      ask: (decision, askSignal) => decisions.ask(asker, decision, askSignal, invocation,
        params.confirmBlockUntilUserAvailability === true ? { confirmBlockUntilUserAvailability: true } : {}),
      tell: feedback => decisions.tell(asker, record.name, feedback),
    }, choice, signal) };
  }

  private async stop(params: Record<string, unknown>, signal: AbortSignal) {
    const records = await this.ownedRecords(params);
    await this.assertManaged(records[0]!.projectId, records, "stop");
    for (const record of records) if (!record.location) await this.stopThread(record.threadId);
    if (records.some(record => record.location)) await this.requireRemote().stop(await this.remoteCaller(params), records, signal);
    return params.settle === true ? await this.settle(params, signal) : { [SUBAGENT_IDENTITIES_KEY]: records.map(subagentIdentity) };
  }

  /**
   * Settles every selected child it can and reports each outcome with the lanes left after it; any child left unsettled fails
   * the call with the full receipt. Lanes that cannot be read say why rather than undo a settle that happened.
   */
  private async settle(params: Record<string, unknown>, signal: AbortSignal) {
    // Settled children leave the family's lists, so the receipt keeps what names and colours them in the transcript.
    const owned = await this.ownedRecords(params);
    const outcome = await this.settleChildren(params, owned, signal);
    const settledIds = new Set<string>(outcome.settled.map(entry => entry.threadId));
    const lanes = await this.summaries(params, signal).then(
      children => countSubagentLanes(children.filter(child => !child.lifecycle?.settled)),
      (error: unknown) => ({ unreadable: error instanceof Error ? error.message : "unknown failure" }),
    );
    const receipt = { ...outcome, lanes };
    if (receipt.blocked.length) throw new Error(renderSubagentSettleOutput(receipt));
    return { ...receipt, [SUBAGENT_IDENTITIES_KEY]: owned.filter(record => settledIds.has(record.threadId)).map(subagentIdentity) };
  }

  /**
   * The user resolved the task slice `threadId` runs: it settles with handover, so its claims, stash and todos return to
   * the parent at once. Only the slice owner calls this, as the user's agent; the parent itself cannot reach a sealed run.
   */
  async settleSliceRun(input: { parentThreadId: WorkbenchThreadId; projectId: ProjectId; cwd: string; threadId: WorkbenchThreadId }, signal: AbortSignal) {
    const owned = await this.subagentStore.getOwnedMany(input.parentThreadId, input.projectId, [input.threadId]);
    if (!owned?.length) throw new Error("The slice's subagent is no longer the parent's.");
    const receipt = await this.settleChildren(
      { callerThreadId: input.parentThreadId, cwd: input.cwd, handover: true }, owned, signal, true,
    );
    if (receipt.blocked.length) throw new Error(renderSubagentSettleOutput({ ...receipt, lanes: { unreadable: "not read" } }));
  }

  private async settleChildren(
    params: Record<string, unknown>, owned: WorkbenchSubagentRelationship[], signal: AbortSignal, sliceRun = false,
  ): Promise<SubagentSettleReceipt> {
    const threadState = this.threadState;
    if (!threadState) throw new Error("Subagent lifecycle state is unavailable.");
    if (!sliceRun) await this.assertManaged(owned[0]!.projectId, owned, "settle", true);
    const handover = params.handover === true;
    // Children in other folders settle on their own daemons; their Git claims cannot cross folders, so handover refuses them.
    const remoteReceipt: SubagentSettleReceipt = { settled: [], blocked: [] };
    for (const record of owned.filter(item => item.location)) {
      const target = { name: record.name, threadId: record.threadId };
      if (handover) {
        remoteReceipt.blocked.push({ ...target, reason: "works in another folder; handover cannot move Git claims between folders. Have it propose its own work, then settle without handover." });
        continue;
      }
      try {
        await this.requireRemote().settle(await this.remoteCaller(params), record, signal);
        remoteReceipt.settled.push(target);
      } catch (error) {
        remoteReceipt.blocked.push({ ...target, reason: error instanceof Error ? error.message : "could not be settled." });
      }
    }
    const local = owned.filter(item => !item.location);
    if (!local.length) return remoteReceipt;
    const parent = handover ? { threadId: this.readThreadId(params, "callerThreadId") } : null;
    const entryOf = (record: WorkbenchSubagentRelationship) => threadState.getEntry(record.projectId, record.threadId);
    // Settling stops working children; a forwarded one works for the user, so it settles only once it is done.
    const busyForwarded = new Set<WorkbenchSubagentRelationship>();
    for (const record of local) {
      const entry = await entryOf(record);
      if (!sliceRun && entry?.entryKind === "subagent" && entry.forwarded && entry.lifecycle.kind === "working") busyForwarded.add(record);
    }
    const records = local.filter(record => !busyForwarded.has(record));
    for (const record of busyForwarded) {
      remoteReceipt.blocked.push({ name: record.name, threadId: record.threadId, reason: "is forwarded and still working for the user; settle it once it is done." });
    }
    const working = await awaitSubagentSettleReadiness(records, {
      getEntry: (projectId, threadId) => threadState.getEntry(projectId, threadId),
      isWaitingFor: (callerThreadId, senderThreadId) => this.messageWaits?.isWaitingFor(callerThreadId, senderThreadId) ?? false,
      stopThread: this.stopThread,
      assertActive: () => { if (!this.active) throw new Error("Subagent controller is draining for runtime reload."); },
    }, signal);
    const receipt: SubagentSettleReceipt = { settled: [...remoteReceipt.settled], blocked: [...remoteReceipt.blocked] };
    for (const record of records) {
      const target = { name: record.name, threadId: record.threadId };
      if (working.includes(record)) {
        receipt.blocked.push({ ...target, reason: "can be settled only after it is Completed or Stopped." });
        continue;
      }
      let moved: SubagentSettleHandover | undefined;
      if (parent) {
        const handed = await this.handOver(record, parent, await entryOf(record));
        if ("reason" in handed) {
          receipt.blocked.push({ ...target, reason: handed.reason });
          continue;
        }
        moved = handed;
      }
      const { accepted } = await threadState.mutate({ threadId: record.threadId, method: "workbench/thread-state/settle", projectId: record.projectId });
      if (accepted) receipt.settled.push({ ...target, ...moved ? { handover: moved } : {} });
      else receipt.blocked.push({ ...target, reason: await this.settlementRefusal(record, await entryOf(record)) });
    }
    // Remote settles push rosters themselves; settled local siblings must leave remote children's rosters too.
    if (receipt.settled.some(settled => records.some(record => record.threadId === settled.threadId))) {
      await this.pushRostersIfRemote(params, signal);
    }
    return receipt;
  }

  /** Moves a terminal child's Git work and todos to its parent; a refused Git adoption leaves the child untouched. */
  private async handOver(
    record: WorkbenchSubagentRelationship,
    parent: { threadId: WorkbenchThreadId },
    entry: WorkbenchThreadSidebarEntry | null,
  ): Promise<SubagentSettleHandover | { reason: string }> {
    if (!this.adoptChildGitWork || !this.moveTodos) return { reason: "handover is unavailable in this runtime." };
    // Handover moves required todos itself; any other hold would leave the child unsettled after its work moved.
    const hold = await this.settlementHold?.(record.threadId);
    if (hold && hold !== "requiredTodos") return { reason: `${SETTLEMENT_HOLD_REASONS[hold]} and cannot be settled.` };
    const arc = entry?.entryKind === "subagent" ? entry.gitArc ?? null : null;
    const stashedPathCount = arc?.phase === "stashed" ? arc.claimedPaths.length : arc?.stashedPaths?.length ?? 0;
    const claimCount = arc?.phase === "stashed" ? 0 : arc?.claimedPaths.length ?? 0;
    const leftDirtStashes = arc?.dirtStashes ?? [];
    // Settled children keep saved work, but a parent takes their arc stash as well as their claims.
    if (claimCount || stashedPathCount) {
      try {
        await this.adoptChildGitWork({
          cwd: record.cwd, name: record.name, parentThreadId: parent.threadId,
          ...stashedPathCount ? { transferStash: true } : {},
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : "Git adoption failed.";
        return { reason: `handover failed: ${message}${stashedPathCount ? " Adopt it with discardStash only if the user wants that stash gone." : ""}` };
      }
    }
    return {
      claimCount, ...leftDirtStashes.length ? { leftDirtStashes } : {}, stashedPathCount,
      todoIds: await this.moveTodos(record.threadId, parent.threadId),
    };
  }

  private async settlementRefusal(record: WorkbenchSubagentRelationship, entry: WorkbenchThreadSidebarEntry | null) {
    const arc = entry?.entryKind === "subagent" ? entry.gitArc ?? null : null;
    if (gitArcPreventsThreadSettlement(arc)) return "still holds live Git arc claims and cannot be settled.";
    const hold = await this.settlementHold?.(record.threadId);
    return hold ? `${SETTLEMENT_HOLD_REASONS[hold]} and cannot be settled.` : "could not be settled.";
  }
}
