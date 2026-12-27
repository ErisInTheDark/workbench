/*
 * Exports:
 * - RemoteCallPorts: what this daemon's owners offer relayed calls; none of them can relay further.
 * - RemoteCallEntry/remoteCallRegistry: per call kind, how this daemon authorizes it against its own records and executes it;
 *   subagents reach a local caller's own nested folders without a grant; mirror commands need the folder grant and the
 *   caller's live replica there.
 */
import type { ProjectId, WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { isPathInside } from "../lib/comparable-path";
import type {
  GitMirrorRemoveResult, GitMirrorShellResult, GitMirrorShellTail,
} from "workbench-shared/workbench/git/git-mirror-contracts";
import { NetworkGrant, type NetworkNeed, type NetworkGrant as Grant } from "workbench-shared/workbench/network/network-grants";
import type {
  RemoteAdoptionReservation, RemoteAdoptionStep, RemoteCall, RemoteCaller, RemoteCallOutcome, RemoteChildActivity, RemoteChildApproval, RemoteChildRow, RemoteCommandAuditQuery,
  RemoteCommandAuditResult, RemoteTakenBackChild, SiblingRosterEntry,
} from "workbench-shared/workbench/network/network-remote-calls";

/** A local thread's subagent facts, as authorization reads them. */
export interface RemoteCallThread {
  threadId: WorkbenchThreadId;
  /** Present for subagents; `parentDaemonId` only when the parent lives on another daemon. */
  parent: { threadId: WorkbenchThreadId; daemonId: string | null } | null;
}

export interface RemoteCallPorts {
  /** This daemon's id; a child whose parent is local names no parent daemon. */
  selfDaemonId(): string | null;
  grants(caller: RemoteCaller): Promise<Grant[]>;
  /** The root path of a nested folder (a commits-mode submodule) catalogued here; null for any other folder. */
  nestedFolderRoot(projectId: ProjectId): Promise<string | null>;
  /** Root paths of local thread `threadId`'s project; none for threads this daemon has not recorded. */
  threadRoots(threadId: WorkbenchThreadId): Promise<string[]>;
  thread(threadId: WorkbenchThreadId): Promise<RemoteCallThread | null>;
  roster(threadId: WorkbenchThreadId): Promise<SiblingRosterEntry[]>;
  /** Whether `caller` is a child of local `parentThreadId` that lives on the caller's daemon. */
  isRemoteChild(parentThreadId: WorkbenchThreadId, caller: RemoteCaller): Promise<boolean>;
  /** Local threads whose remote children include `caller`. */
  remoteParentsOf(caller: RemoteCaller): Promise<WorkbenchThreadId[]>;
  recall(input: Extract<RemoteCall, { kind: "recall" }>, signal: AbortSignal): Promise<string>;
  transcript(body: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  feedbackStats(projectId: ProjectId | null, body: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  message(caller: RemoteCaller, input: Extract<RemoteCall, { kind: "message" }>): Promise<void>;
  subagentProfiles(projectId: ProjectId): Promise<unknown>;
  subagentCreate(caller: RemoteCaller, input: Extract<RemoteCall, { kind: "subagentCreate" }>): Promise<{ threadId: WorkbenchThreadId; cwd: string }>;
  childRead(threadIds: readonly WorkbenchThreadId[]): Promise<RemoteChildRow[]>;
  childStop(threadIds: readonly WorkbenchThreadId[]): Promise<void>;
  /** Stop those of these children that would run again, halting the rest's children; resolves the ones it stopped. */
  childHalt(threadIds: readonly WorkbenchThreadId[]): Promise<WorkbenchThreadId[]>;
  childSettle(threadId: WorkbenchThreadId, parentThreadId: WorkbenchThreadId, signal: AbortSignal): Promise<string>;
  writeRoster(threadId: WorkbenchThreadId, siblings: readonly SiblingRosterEntry[]): Promise<void>;
  childShellPolicy(threadId: WorkbenchThreadId, rules: Extract<RemoteCall, { kind: "childShellPolicy" }>["rules"]): Promise<void>;
  childCommandAudit(threadIds: readonly WorkbenchThreadId[], query: RemoteCommandAuditQuery): Promise<RemoteCommandAuditResult>;
  /** These children's live activity, derived from this daemon's stored transcript and workflow facts. */
  childActivity(threadIds: readonly WorkbenchThreadId[]): Promise<RemoteChildActivity[]>;
  /** `adoptChildren` confirms that taking back a child with its own subagents moves them to the caller. */
  childForward(threadId: WorkbenchThreadId, forwarded: boolean, adoptChildren: boolean): Promise<void>;
  /** One step of moving `caller`'s own subagent up to local `parentThreadId`; a reserve answers the place it took. */
  childAdopt(caller: RemoteCaller, parentThreadId: WorkbenchThreadId, step: RemoteAdoptionStep): Promise<RemoteAdoptionReservation | null>;
  /** `caller`, the local child's parent, hands it to its own parent. */
  childReparent(caller: RemoteCaller, call: Extract<RemoteCall, { kind: "childReparent" }>): Promise<void>;
  /** Whether `threadId`'s unrevoked network history holds `caller`; promotion records a former parent on another daemon there. */
  promotedFrom(threadId: WorkbenchThreadId, caller: RemoteCaller): Promise<boolean>;
  childTakeBack(caller: RemoteCaller, input: Extract<RemoteCall, { kind: "childTakeBack" }>): Promise<RemoteTakenBackChild>;
  childApprovals(threadId: WorkbenchThreadId): Promise<RemoteChildApproval[]>;
  childApprovalDecide(input: Extract<RemoteCall, { kind: "childApprovalDecide" }>): Promise<void>;
  childPermissionAnswer(input: Extract<RemoteCall, { kind: "childPermissionAnswer" }>): Promise<void>;
  childChanged(parentThreadIds: readonly WorkbenchThreadId[]): void;
  /** Quietly tells `caller`'s local parents it is blocked, at their next input. */
  childBlocked(caller: RemoteCaller, asks: string | null): Promise<void>;
  /** Ends `caller`'s relationship with its local parents, which hear at their next input. */
  childPromoted(caller: RemoteCaller): Promise<void>;
  queue(caller: RemoteCaller, parentThreadId: WorkbenchThreadId, body: Record<string, unknown>, signal: AbortSignal): Promise<string>;
  /** Drops every grant `caller` holds here and every replica it mirrors here; resolves the grant count. */
  release(caller: RemoteCaller): Promise<number>;
  /** Replicas other daemons' threads mirror into this daemon's folders, and their commands. */
  mirror: {
    hasReplica(caller: RemoteCaller, projectId: ProjectId): Promise<boolean>;
    shell(caller: RemoteCaller, call: Extract<RemoteCall, { kind: "mirrorShell" }>, signal: AbortSignal): Promise<GitMirrorShellResult>;
    /** Output of the caller's command past the offsets, once there is some or it finished; unknown runs read as finished. */
    tail(caller: RemoteCaller, call: Extract<RemoteCall, { kind: "mirrorShellTail" }>, signal: AbortSignal): Promise<GitMirrorShellTail>;
    stop(caller: RemoteCaller, runId: string): void;
    remove(caller: RemoteCaller, projectId: ProjectId): Promise<GitMirrorRemoveResult>;
  };
}

type Authorization = { allowed: true } | { allowed: false; need: NetworkNeed | null; failure: string };
type Ok = Extract<RemoteCallOutcome, { kind: "ok" }>;

export interface RemoteCallEntry<Call extends RemoteCall> {
  authorize(ports: RemoteCallPorts, caller: RemoteCaller, call: Call): Promise<Authorization>;
  execute(ports: RemoteCallPorts, caller: RemoteCaller, call: Call, signal: AbortSignal): Promise<Ok>;
}

const allowed: Authorization = { allowed: true };
const text = (value: string): Ok => ({ kind: "ok", text: value, data: null });
const data = (value: unknown): Ok => ({ kind: "ok", text: null, data: value as Ok["data"] });

async function grant(ports: RemoteCallPorts, caller: RemoteCaller, need: NetworkNeed, failure: string): Promise<Authorization> {
  return NetworkGrant.authorizes(await ports.grants(caller), caller, need) ? allowed : { allowed: false, need, failure };
}

/** Folders need a grant, except nested folders inside the roots of the calling thread's own project on this daemon. */
async function folderAllowed(ports: RemoteCallPorts, caller: RemoteCaller, projectId: ProjectId): Promise<Authorization> {
  if (caller.daemonId === ports.selfDaemonId()) {
    const nested = await ports.nestedFolderRoot(projectId);
    if (nested && (await ports.threadRoots(caller.threadId)).some(root => isPathInside(nested, root))) return allowed;
  }
  return await grant(ports, caller, { kind: "folder", projectId }, "This daemon has not granted you that folder.");
}

async function threadsGranted(ports: RemoteCallPorts, caller: RemoteCaller, threadIds: readonly WorkbenchThreadId[]) {
  for (const threadId of threadIds) {
    if (!await ports.thread(threadId)) return { allowed: false as const, need: null, failure: `Thread ${threadId} does not exist on this daemon.` };
    const result = await grant(ports, caller, { kind: "thread", threadId }, `This daemon has not granted you thread ${threadId}.`);
    if (!result.allowed) return result;
  }
  return allowed;
}

/** Child operations come only from the parent recorded on each child. */
function isParent(ports: RemoteCallPorts, thread: RemoteCallThread, caller: RemoteCaller) {
  return Boolean(thread.parent) && (thread.parent!.daemonId ?? ports.selfDaemonId()) === caller.daemonId
    && thread.parent!.threadId === caller.threadId;
}

/** Calls a child makes about itself come only from a remote child some local thread records. */
async function remoteChildCaller(ports: RemoteCallPorts, caller: RemoteCaller): Promise<Authorization> {
  return (await ports.remoteParentsOf(caller)).length
    ? allowed : { allowed: false, need: null, failure: "You are not a subagent of any thread on this daemon." };
}

async function ownChildren(ports: RemoteCallPorts, caller: RemoteCaller, threadIds: readonly WorkbenchThreadId[]): Promise<Authorization> {
  for (const threadId of threadIds) {
    const thread = await ports.thread(threadId);
    if (!thread || !isParent(ports, thread, caller)) {
      return { allowed: false, need: null, failure: `Thread ${threadId} is not your subagent on this daemon.` };
    }
  }
  return allowed;
}

/**
 * Messages need a grant, or a family tie this daemon can verify from its own records: the caller is the target's
 * recorded parent, a remote child of the target, or a sibling on the target's parent-pushed roster.
 */
async function messageAllowed(ports: RemoteCallPorts, caller: RemoteCaller, threadId: WorkbenchThreadId): Promise<Authorization> {
  const thread = await ports.thread(threadId);
  if (!thread) return { allowed: false, need: null, failure: `Thread ${threadId} does not exist on this daemon.` };
  const parent = thread.parent;
  if (isParent(ports, thread, caller)) return allowed;
  if (await ports.isRemoteChild(threadId, caller)) return allowed;
  if (parent?.daemonId && (await ports.roster(threadId)).some(sibling =>
    sibling.daemonId === caller.daemonId && sibling.threadId === caller.threadId)) return allowed;
  if (parent && !parent.daemonId && await ports.isRemoteChild(parent.threadId, caller)) return allowed;
  return await grant(ports, caller, { kind: "message", threadId }, `This daemon has not granted you messaging thread ${threadId}.`);
}

export const remoteCallRegistry: { [Kind in RemoteCall["kind"]]: RemoteCallEntry<Extract<RemoteCall, { kind: Kind }>> } = {
  recall: {
    authorize: (ports, caller, call) => threadsGranted(ports, caller, [call.threadId]),
    execute: async (ports, _caller, call, signal) => text(await ports.recall(call, signal)),
  },
  transcript: {
    authorize: (ports, caller, call) => threadsGranted(ports, caller, call.threadIds),
    execute: async (ports, _caller, call, signal) => text(await ports.transcript({ ...call.body, threads: call.threadIds }, signal)),
  },
  feedbackStats: {
    authorize: (ports, caller, call) => grant(ports, caller, { kind: "feedback", projectId: call.projectId },
      "This daemon has not granted you its feedback."),
    execute: async (ports, _caller, call, signal) => text(await ports.feedbackStats(call.projectId, call.body, signal)),
  },
  message: {
    authorize: (ports, caller, call) => messageAllowed(ports, caller, call.threadId),
    execute: async (ports, caller, call) => {
      await ports.message(caller, call);
      return text("Delivered.");
    },
  },
  subagentProfiles: {
    authorize: (ports, caller, call) => folderAllowed(ports, caller, call.projectId),
    execute: async (ports, _caller, call) => data(await ports.subagentProfiles(call.projectId)),
  },
  subagentCreate: {
    authorize: (ports, caller, call) => folderAllowed(ports, caller, call.projectId),
    execute: async (ports, caller, call) => data(await ports.subagentCreate(caller, call)),
  },
  childRead: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, call.threadIds),
    execute: async (ports, _caller, call) => data(await ports.childRead(call.threadIds)),
  },
  childStop: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, call.threadIds),
    execute: async (ports, _caller, call) => {
      await ports.childStop(call.threadIds);
      return text("Stopped.");
    },
  },
  childHalt: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, call.threadIds),
    execute: async (ports, _caller, call) => data(await ports.childHalt(call.threadIds)),
  },
  childSettle: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, [call.threadId]),
    execute: async (ports, caller, call, signal) => text(await ports.childSettle(call.threadId, caller.threadId, signal)),
  },
  siblingRoster: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, [call.threadId]),
    execute: async (ports, _caller, call) => {
      await ports.writeRoster(call.threadId, call.siblings);
      return text("Recorded.");
    },
  },
  childShellPolicy: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, [call.threadId]),
    execute: async (ports, _caller, call) => {
      await ports.childShellPolicy(call.threadId, call.rules);
      return text("Recorded.");
    },
  },
  childCommandAudit: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, call.threadIds),
    execute: async (ports, _caller, call) => data(await ports.childCommandAudit(call.threadIds, call.query)),
  },
  childActivity: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, call.threadIds),
    execute: async (ports, _caller, call) => data(await ports.childActivity(call.threadIds)),
  },
  childForward: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, [call.threadId]),
    execute: async (ports, _caller, call) => {
      await ports.childForward(call.threadId, call.forwarded, Boolean(call.adoptChildren));
      return text(call.forwarded ? "Forwarded." : "Taken back.");
    },
  },
  childAdopt: {
    authorize: async (ports, caller, call) => await ports.isRemoteChild(call.parentThreadId, caller)
      ? allowed : { allowed: false, need: null, failure: "You are not a subagent of that thread." },
    execute: async (ports, caller, call) => data(await ports.childAdopt(caller, call.parentThreadId, call.step)),
  },
  childReparent: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, [call.threadId]),
    execute: async (ports, caller, call) => {
      await ports.childReparent(caller, call);
      return text("Moved.");
    },
  },
  childTakeBack: {
    authorize: async (ports, caller, call) => {
      const thread = await ports.thread(call.threadId);
      return thread && !thread.parent && await ports.promotedFrom(call.threadId, caller) ? allowed
        : { allowed: false, need: null, failure: `Thread ${call.threadId} does not list you as its former parent.` };
    },
    execute: async (ports, caller, call) => data(await ports.childTakeBack(caller, call)),
  },
  childApprovals: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, [call.threadId]),
    execute: async (ports, _caller, call) => data(await ports.childApprovals(call.threadId)),
  },
  childApprovalDecide: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, [call.threadId]),
    execute: async (ports, _caller, call) => {
      await ports.childApprovalDecide(call);
      return text("Decided.");
    },
  },
  childPermissionAnswer: {
    authorize: (ports, caller, call) => ownChildren(ports, caller, [call.threadId]),
    execute: async (ports, _caller, call) => {
      await ports.childPermissionAnswer(call);
      return text("Answered.");
    },
  },
  childChanged: {
    authorize: remoteChildCaller,
    execute: async (ports, caller) => {
      ports.childChanged(await ports.remoteParentsOf(caller));
      return text("Noted.");
    },
  },
  childBlocked: {
    authorize: remoteChildCaller,
    execute: async (ports, caller, call) => {
      await ports.childBlocked(caller, call.asks);
      return text("Noted.");
    },
  },
  childPromoted: {
    authorize: remoteChildCaller,
    execute: async (ports, caller) => {
      await ports.childPromoted(caller);
      return text("Relationship ended.");
    },
  },
  queue: {
    authorize: async (ports, caller, call) => await ports.isRemoteChild(call.parentThreadId, caller)
      ? allowed : { allowed: false, need: null, failure: "You are not a subagent of that thread." },
    execute: async (ports, caller, call, signal) => text(await ports.queue(caller, call.parentThreadId, call.body, signal)),
  },
  release: {
    authorize: async () => allowed,
    execute: async (ports, caller) => text(`Released ${await ports.release(caller)} grants.`),
  },
  mirrorShell: {
    authorize: async (ports, caller, call) => {
      const granted = await grant(ports, caller, { kind: "folder", projectId: call.projectId }, "This daemon has not granted you that folder.");
      if (!granted.allowed) return granted;
      return await ports.mirror.hasReplica(caller, call.projectId)
        ? allowed : { allowed: false, need: null, failure: "You do not mirror into that folder; start mirroring first." };
    },
    execute: async (ports, caller, call, signal) => data(await ports.mirror.shell(caller, call, signal)),
  },
  mirrorShellTail: {
    authorize: async () => allowed,
    execute: async (ports, caller, call, signal) => data(await ports.mirror.tail(caller, call, signal)),
  },
  mirrorShellStop: {
    authorize: async () => allowed,
    execute: async (ports, caller, call) => {
      ports.mirror.stop(caller, call.runId);
      return text("Stopped.");
    },
  },
  mirrorRemove: {
    // Removal only ever gives the folder back, so it needs no grant: a revoked source can still clean up after itself.
    authorize: async () => allowed,
    execute: async (ports, caller, call) => data(await ports.mirror.remove(caller, call.projectId)),
  },
};
