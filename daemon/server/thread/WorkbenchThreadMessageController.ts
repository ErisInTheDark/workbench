/*
 * Exports:
 * - WorkbenchThreadMessageControllerOptions: provider, identity, project, relationship, thread-state and shell policy stop ports.
 * - default WorkbenchThreadMessageController: own message admission (including messages to and from threads on other daemons, refusing
 *   templated ones whose selectors only a local recipient can resolve, and the shell policy stops a child's message to its parent carries), Workbench
 *   notices, MCP server event deliveries, sender lookup, message waits and their undelivered mail, parent questionnaire settlement,
 *   holding messages for users whose sidebar thread is due to compact or awaits a questionnaire answer, and reload drain.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type {
  WorkbenchHarness,
  WorkbenchSubagentRelationship,
} from "workbench-shared/types";
import {
  ThreadReferenceSchema,
  WorkbenchTurnIdSchema,
  type DaemonId,
  type ProjectId,
  type WorkbenchThreadId,
} from "workbench-shared/workbench/identity";
import type { WorkbenchMessageContext } from "workbench-shared/workbench/provider/provider-input";
import type { WorkbenchQuestionnaireHistoryEntryState, WorkbenchThreadSidebarEntry } from "workbench-shared/workbench/thread/thread-state";
import { isManagedSubagent, isWorkbenchFamilyRoot, WorkbenchHarnessSchema } from "workbench-shared/workbench/thread/thread-state";
import { isWorkbenchMcpQuestionnaireRequestKey } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import { isWorkbenchUserDecisionRequest } from "workbench-shared/workbench/thread/thread-user-input-requests";
import { isThreadStatusActive } from "workbench-shared/workbench/thread/thread-runtime-state";
import {
  WorkbenchThreadMessageRequestSchema,
  WorkbenchMessageWaitRequestSchema,
  type WorkbenchThreadMessageRequest,
} from "workbench-shared/workbench/thread/thread-message";
import type {
  AgentEndpointProjectResolution,
  AgentEndpointProjectResolver,
} from "../lib/workbench/project/agent-endpoint-project";
import { createEmptySubagentQuestionnaireResponse } from "../lib/workbench/subagent/subagent-output";
import { hasRecipientSelectors } from "../lib/workbench/messages/message-template";
import type WorkbenchProvider from "../providers/WorkbenchProvider";
import type WorkbenchThreadIdentityController from "./WorkbenchThreadIdentityController";
import type WorkbenchThreadInbox from "./WorkbenchThreadInbox";
import type WorkbenchQuestionnaireController from "../interactions/WorkbenchQuestionnaireController";
import type { WorkbenchQuestionnaireResponseStatePort } from "../interactions/WorkbenchQuestionnaireResponseController";
import type { WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import { SUBAGENT_IDENTITIES_KEY, subagentIdentity, type WorkbenchSubagentIdentity } from "workbench-shared/workbench/thread/subagent-identity";
import WorkbenchMessageWaitController, {
  type WorkbenchAgentMessageAdmission, type WorkbenchMessageWaitHandoff,
} from "../agent/WorkbenchMessageWaitController";
import type { RemoteCall, RemoteCaller, SiblingRosterEntry } from "workbench-shared/workbench/network/network-remote-calls";
import type { NetworkCaller } from "../network/WorkbenchNetworkAccessController";
import type WorkbenchThreadBackgroundQuestionnaireController from "./WorkbenchThreadBackgroundQuestionnaireController";

import { randomUUID } from "node:crypto";

const PARENT_AGENT_NAME = "parent agent";

function renderKeptQuestionNote(id: number) {
  return `Your question is now background questionnaire ${id}: the user may still answer it; cancel it with request_user_input_cancel once it's moot.`;
}

interface SubagentRelationshipList {
  subagents: WorkbenchSubagentRelationship[];
}

export interface WorkbenchThreadMessageControllerOptions {
  identities: Pick<WorkbenchThreadIdentityController, "resolve">;
  listSubagents(projectId: ProjectId): Promise<SubagentRelationshipList>;
  provider(harness: WorkbenchHarness): Pick<WorkbenchProvider, "threads" | "interactions">;
  /** Every message reaches its target thread as an agent turn. */
  inbox: Pick<WorkbenchThreadInbox, "agentTurn">;
  questionnaires: Pick<WorkbenchQuestionnaireController, "canDeliver" | "deliver">;
  recordQuestionnaire(entry: WorkbenchQuestionnaireHistoryEntryState): Promise<void>;
  resolveProjectFromCwd: AgentEndpointProjectResolver;
  threadState: {
    getEntry(projectId: ProjectId, threadId: WorkbenchThreadId): Promise<WorkbenchThreadSidebarEntry | null>;
    resolvePendingQuestionnaire: WorkbenchQuestionnaireResponseStatePort["resolvePendingQuestionnaire"];
  };
  /** Consume the commands a subagent's shell policy stopped that its parent has not heard about, as one note. */
  takeShellPolicyNote?(threadId: WorkbenchThreadId): string | null;
  /** A subagent running its parent's pending task slice for the user; no other agent may reach it. */
  sealedRun?(parentThreadId: WorkbenchThreadId, threadId: WorkbenchThreadId): Promise<boolean>;
  /** Keeps a forwarded child's interrupted question open for the user. */
  backgroundQuestionnaires?: Pick<WorkbenchThreadBackgroundQuestionnaireController, "adopt" | "remove">;
  /** Messages to threads on other daemons; absent where no relay exists. */
  network?: {
    self(): DaemonId | null;
    /** A message the target authorizes from its own family records; never prompts. */
    messageFamily(caller: { threadId: WorkbenchThreadId; title: string }, daemonId: DaemonId,
      message: Omit<Extract<RemoteCall, { kind: "message" }>, "kind">): Promise<void>;
    /** A message to a thread named by id; the target's refusal prompts the user once. */
    messageThread(caller: NetworkCaller, threadId: string, message: { message: string; userVisibleSimpleVersion: string; senderName: string },
      signal: AbortSignal): Promise<void>;
    roster(threadId: WorkbenchThreadId): Promise<SiblingRosterEntry[]>;
  };
}

/**
 * What the sender learns: `held` when its message waits for the target's user instead of compacting their thread or dropping its
 * questionnaire; `queued` when it waits behind the target's running compaction.
 */
type WorkbenchThreadMessageSendResult = { held?: true; queued?: true; [SUBAGENT_IDENTITIES_KEY]?: WorkbenchSubagentIdentity[] };

/** Names no workflow, so the child keeps the one it was created with. */
function buildSubagentPromptContext(name: string, workbenchOrigin: string | undefined): WorkbenchMessageContext {
  return { subagentName: name, workbenchOrigin: workbenchOrigin ?? null };
}

export default class WorkbenchThreadMessageController {
  private active = true;
  private readonly requests = new Set<Promise<unknown>>();
  private readonly waits: WorkbenchMessageWaitController;
  /** Cancels network prompts still awaiting the user when the runtime drains. */
  private readonly lifetime = new AbortController();

  constructor(private readonly options: WorkbenchThreadMessageControllerOptions, handoff?: WorkbenchMessageWaitHandoff) {
    this.waits = new WorkbenchMessageWaitController(handoff);
  }

  captureReloadState() { return this.waits.captureReloadState(); }

  isWaitingFor(callerThreadId: WorkbenchThreadId, senderThreadId: WorkbenchThreadId) {
    return this.waits.isWaitingFor(callerThreadId, senderThreadId);
  }

  subscribePending(listener: () => void) { return this.waits.subscribePending(listener); }

  receive(threadId: string, message: WorkbenchAgentMessage) { this.waits.receive(threadId, message); }

  admitting(threadId: string, message: WorkbenchAgentMessage) { return this.waits.admitting(threadId, message); }
  admitted(admission: WorkbenchAgentMessageAdmission, steered: boolean) { this.waits.admitted(admission, steered); }

  delivered(threadId: string, message: WorkbenchAgentMessage) { this.waits.delivered(threadId, message); }

  undeliveredSenders(threadId: string) { return this.waits.undeliveredSenders(threadId); }
  undeliveredThreadIds() { return this.waits.undeliveredThreadIds(); }

  async wait(value: object, signal: AbortSignal, invocationSignal = signal) {
    const request = WorkbenchMessageWaitRequestSchema.parse(value);
    signal.throwIfAborted();
    const requestedProject = await this.options.resolveProjectFromCwd(request.cwd, { endpointName: "Workbench message wait", ownerThreadId: request.callerThreadId });
    const caller = await this.resolveThread(request.callerThreadId, "Workbench message wait caller", requestedProject.project);
    let senderThreadIds: WorkbenchThreadId[] = [];
    if (!this.waits.hasWait(request.waitId)) {
      const relationships = (await this.options.listSubagents(caller.projectId)).subagents;
      // A thread on another daemon can only wake this wait by messaging it, which its own grant or family tie authorizes.
      const remoteSenders = this.options.network ? await Promise.all((request.threadIds ?? []).map(async (threadId: string) =>
        await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId) }) ? null : threadId)) : [];
      const remoteIds = remoteSenders.filter((threadId): threadId is string => threadId !== null);
      const targets = await Promise.all([
        ...remoteIds.map(threadId => ({ threadId: threadId as unknown as WorkbenchThreadId })),
        ...(request.threadIds ?? []).filter((threadId: string) => !remoteIds.includes(threadId))
          .map(threadId => this.resolveTarget({ threadId }, caller.threadId, relationships)),
        ...(request.names ?? []).map(name => this.resolveTarget({ name }, caller.threadId, relationships)),
      ]);
      senderThreadIds = [...new Set(targets.map(target => target.threadId))];
      if (senderThreadIds.includes(caller.threadId)) throw new Error("A thread cannot wait for a message from itself.");
    }
    if (!this.active) throw new Error("Thread message controller is draining for runtime reload.");
    return await this.waits.wait({ waitId: request.waitId, callerThreadId: caller.threadId, senderThreadIds }, signal, invocationSignal);
  }

  beginRuntimeDrain() {
    this.active = false;
    if (!this.lifetime.signal.aborted) this.lifetime.abort(new Error("Thread message controller is draining for runtime reload."));
  }

  async dispose() {
    this.beginRuntimeDrain();
    this.waits.dispose();
    await Promise.all(this.requests);
  }

  send(value: unknown) {
    const request = WorkbenchThreadMessageRequestSchema.parse(value);
    if (!this.active) return Promise.reject(new Error("Thread message controller is draining for runtime reload."));
    const operation = this.sendOwned(request);
    this.requests.add(operation);
    return operation.finally(() => this.requests.delete(operation));
  }

  /** Deliver a Workbench-originated notice (e.g. a subagent queue handoff) through the normal agent-message steer path. */
  sendNotice(input: {
    threadId: WorkbenchThreadId;
    senderThreadId: WorkbenchThreadId;
    senderName: string;
    message: string;
    userVisibleSimpleVersion: string;
  }) {
    if (!this.active) return Promise.reject(new Error("Thread message controller is draining for runtime reload."));
    const operation = (async () => {
      const target = await this.resolveThread(input.threadId, "Workbench notice target");
      const entry = await this.options.threadState.getEntry(target.projectId, target.threadId);
      await this.options.inbox.agentTurn(target.threadId, {
        cwd: target.thread.cwd,
        message: {
          message: input.message,
          senderName: input.senderName,
          senderThreadId: input.senderThreadId,
          userVisibleSimpleVersion: input.userVisibleSimpleVersion,
        },
      }, { holdFor: isWorkbenchFamilyRoot(entry) ? "user" : null });
    })();
    this.requests.add(operation);
    return operation.finally(() => this.requests.delete(operation));
  }

  /**
   * Deliver events a user's MCP server reported, attributed to that server and marked untrusted. Unlike agent messages they compact a
   * due sidebar thread instead of waiting for its user, since an unattended thread would otherwise never hear them; a questionnaire
   * awaiting its answer still holds them. On an attended-only provider they only steer a live turn and otherwise wait for the user.
   * Rejects when nothing admitted or held the message, so the caller keeps its receipts.
   */
  sendEvents(input: { threadId: WorkbenchThreadId; server: string; message: string; userVisibleSimpleVersion: string }) {
    if (!this.active) return Promise.reject(new Error("Thread message controller is draining for runtime reload."));
    const operation = (async () => {
      const target = await this.resolveThread(input.threadId, "MCP event target");
      const entry = await this.options.threadState.getEntry(target.projectId, target.threadId);
      await this.options.inbox.agentTurn(target.threadId, {
        cwd: target.thread.cwd,
        message: {
          message: input.message, senderName: input.server, senderThreadId: `mcp:${input.server}`, senderServer: input.server,
          userVisibleSimpleVersion: input.userVisibleSimpleVersion,
        },
      }, { holdFor: isWorkbenchFamilyRoot(entry) ? "questionnaire" : null, unattended: true });
    })();
    this.requests.add(operation);
    return operation.finally(() => this.requests.delete(operation));
  }

  /** Resolves any admitted thread; `requiredProject` fences it to one cwd project. */
  private async resolveThread(
    threadId: string,
    label: string,
    requiredProject?: AgentEndpointProjectResolution["project"],
  ) {
    const identity = await this.options.identities.resolve({
      ...(requiredProject ? { projectId: requiredProject.id } : {}),
      threadId: ThreadReferenceSchema.parse(threadId),
    });
    if (!identity) throw new Error(`${label} has no admitted identity${requiredProject ? " in this project" : ""}.`);
    const nativeHarness = identity.bindings[0]?.harness;
    if (!nativeHarness) throw new Error(`${label} has no native execution.`);
    const harness = WorkbenchHarnessSchema.parse(nativeHarness);
    const thread = await this.options.provider(harness).threads.read(identity.threadId);
    const { project } = await this.options.resolveProjectFromCwd(thread.cwd, { endpointName: label, ownerThreadId: identity.threadId });
    if (requiredProject && project.id !== requiredProject.id) throw new Error(`${label} does not belong to this cwd project.`);
    return { harness, projectId: project.id, thread, threadId: identity.threadId };
  }

  private async isUnsettled(record: WorkbenchSubagentRelationship) {
    const entry = await this.options.threadState.getEntry(record.projectId, record.threadId);
    return !entry || entry.entryKind !== "subagent" || !entry.lifecycle.settled;
  }

  private async resolveTarget(
    request: Pick<WorkbenchThreadMessageRequest, "name" | "parent" | "threadId">,
    callerThreadId: WorkbenchThreadId,
    relationships: readonly WorkbenchSubagentRelationship[],
  ) {
    if (request.parent) {
      const relationship = relationships.find(record => record.threadId === callerThreadId);
      if (!relationship) {
        throw new Error("The current thread is not a Workbench subagent with a direct parent in this project.");
      }
      return await this.resolveThread(relationship.parentThreadId, "Workbench message parent");
    }
    if (request.name) {
      // Subagents reach siblings only by a name their parent gave them; there is no peer lookup.
      const callerParentThreadId = relationships.find(record => record.threadId === callerThreadId)?.parentThreadId ?? null;
      const matches = relationships.filter(record => (
        (record.parentThreadId === callerThreadId
          || (callerParentThreadId !== null && record.parentThreadId === callerParentThreadId && record.threadId !== callerThreadId))
        && record.name.trim().toLocaleLowerCase() === request.name!.toLocaleLowerCase()
      ));
      const unsettled = (await Promise.all(matches.map(async record => ({
        record,
        unsettled: await this.isUnsettled(record),
      })))).filter(result => result.unsettled).map(({ record }) => record);
      if (unsettled.length !== 1) {
        throw new Error(unsettled.length ? "That subagent name is ambiguous." : "That unsettled subagent name was not found.");
      }
      const relationship = unsettled[0]!;
      return await this.resolveThread(relationship.threadId, "Workbench message target");
    }
    return await this.resolveThread(request.threadId!, "Workbench message target");
  }

  private async assertUnsealed(relationship: WorkbenchSubagentRelationship | null) {
    if (!relationship || !await this.options.sealedRun?.(relationship.parentThreadId, relationship.threadId)) return;
    throw new Error(`Subagent ${relationship.name} runs the user's task slice: no agent can reach it until the user resolves the slice.`);
  }

  private async sendOwned(request: WorkbenchThreadMessageRequest): Promise<WorkbenchThreadMessageSendResult> {
    const requestedProject = await this.options.resolveProjectFromCwd(request.cwd, { endpointName: "Workbench message", ownerThreadId: request.callerThreadId });
    const caller = await this.resolveThread(request.callerThreadId, "Workbench message caller", requestedProject.project);
    const relationships = (await this.options.listSubagents(caller.projectId)).subagents;
    const callerTitle = caller.thread.name?.trim() || caller.thread.agentNickname?.trim() || "agent";
    const callerEntry = await this.options.threadState.getEntry(caller.projectId, caller.threadId);
    const callerName = (callerEntry?.entryKind !== "draft" ? callerEntry?.name : undefined) ?? callerTitle;
    if (await this.sendAcrossDaemons(request, { ...caller, name: callerTitle, senderName: callerName }, relationships)) return {};
    const target = await this.resolveTarget(request, caller.threadId, relationships);
    if (target.threadId === caller.threadId) throw new Error("A thread cannot message itself.");

    const targetRelationships = target.projectId === caller.projectId
      ? relationships
      : (await this.options.listSubagents(target.projectId)).subagents;
    const targetRelationship = targetRelationships.find(record => record.threadId === target.threadId) ?? null;
    await this.assertUnsealed(targetRelationship);

    const directChild = !request.threadId && targetRelationship?.parentThreadId === caller.threadId
      ? targetRelationship
      : null;
    const callerRelationship = relationships.find(record => record.threadId === caller.threadId) ?? null;
    const directParent = callerRelationship?.parentThreadId === target.threadId ? callerRelationship : null;
    const senderName = directChild ? PARENT_AGENT_NAME : directParent?.name ?? callerName;
    const sent = await this.admit(target, { senderName, senderThreadId: caller.threadId }, directChild,
      directParent ? this.withShellPolicyNote(caller.threadId, request) : request);
    // A subagent recipient's identity rides along, so the sender's transcript keeps naming it after it settles.
    return targetRelationship ? { ...sent, [SUBAGENT_IDENTITIES_KEY]: [subagentIdentity(targetRelationship)] } : sent;
  }

  /** A child's message to its parent carries the shell policy stops its parent has not heard about. */
  private withShellPolicyNote<Message extends { message: string }>(childThreadId: WorkbenchThreadId, request: Message): Message {
    const note = this.options.takeShellPolicyNote?.(childThreadId);
    return note ? { ...request, message: `${request.message}\n\n${note}` } : request;
  }

  /**
   * Sends to a thread on another daemon when the target lives there: a parent, a child or sibling in another folder, or a
   * thread named by id that this daemon does not hold. Returns false for local targets.
   */
  private async sendAcrossDaemons(
    request: WorkbenchThreadMessageRequest,
    caller: { threadId: WorkbenchThreadId; projectId: ProjectId; name: string; senderName: string; thread: { cwd: string } },
    relationships: readonly WorkbenchSubagentRelationship[],
  ) {
    const network = this.options.network;
    if (!network) return false;
    /** Only the recipient's daemon knows its harness and model, and the remote call carries plain text. */
    const message = () => {
      if (request.template && hasRecipientSelectors(request.message)) {
        throw new Error("Template selectors resolve only for threads on this daemon; render them out of messages to other daemons.");
      }
      return { message: request.message, userVisibleSimpleVersion: request.userVisibleSimpleVersion };
    };
    const self = network.self();
    const callerRelationship = relationships.find(record => record.threadId === caller.threadId) ?? null;
    const family = async (daemonId: DaemonId, threadId: WorkbenchThreadId, senderName: string) => {
      await network.messageFamily({ threadId: caller.threadId, title: caller.name }, daemonId, { ...message(), threadId, senderName });
      return true;
    };
    if (request.parent) {
      if (!callerRelationship?.parent) return false;
      const noted = this.withShellPolicyNote(caller.threadId, message());
      await network.messageFamily({ threadId: caller.threadId, title: caller.name }, callerRelationship.parent.daemonId,
        { ...noted, threadId: callerRelationship.parentThreadId, senderName: callerRelationship.name });
      return true;
    }
    if (request.name) {
      const name = request.name.toLocaleLowerCase();
      const parentThreadId = callerRelationship?.parentThreadId ?? caller.threadId;
      const remoteRecord = relationships.find(record => record.location && record.location.daemonId !== self && record.location.settledAt === null
        && record.parentThreadId === parentThreadId && record.threadId !== caller.threadId && record.name.toLocaleLowerCase() === name);
      if (remoteRecord) return await family(remoteRecord.location!.daemonId, remoteRecord.threadId,
        remoteRecord.parentThreadId === caller.threadId ? PARENT_AGENT_NAME : callerRelationship?.name ?? caller.senderName);
      if (!callerRelationship?.parent) return false;
      const localSibling = relationships.some(record => record.parentThreadId === callerRelationship.parentThreadId
        && record.threadId !== caller.threadId && record.name.toLocaleLowerCase() === name);
      if (localSibling) return false;
      const sibling = (await network.roster(caller.threadId)).find(entry => entry.name.toLocaleLowerCase() === name && entry.daemonId !== self);
      if (!sibling) throw new Error("That sibling is not on your parent's latest roster; ask your parent to message it.");
      return await family(sibling.daemonId, sibling.threadId, callerRelationship.name);
    }
    if (!request.threadId) return false;
    if (await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(request.threadId) })) return false;
    await network.messageThread({ threadId: caller.threadId, cwd: caller.thread.cwd, title: caller.name, projectId: caller.projectId },
      request.threadId, { ...message(), senderName: callerRelationship?.name ?? caller.senderName }, this.lifetime.signal);
    return true;
  }

  /** Admits a message another daemon's thread relayed here; the remote-call owner already authorized it. */
  async admitRemote(caller: RemoteCaller, call: Extract<RemoteCall, { kind: "message" }>) {
    if (!this.active) throw new Error("Thread message controller is draining for runtime reload.");
    const target = await this.resolveThread(call.threadId, "Workbench message target");
    const relationship = (await this.options.listSubagents(target.projectId)).subagents
      .find(record => record.threadId === target.threadId) ?? null;
    await this.assertUnsealed(relationship);
    const directChild = relationship?.parent?.daemonId === caller.daemonId && relationship.parentThreadId === caller.threadId ? relationship : null;
    await this.admit(target, {
      senderName: directChild ? PARENT_AGENT_NAME : call.senderName, senderThreadId: caller.threadId, senderHost: caller.hostname,
    }, directChild, { message: call.message, userVisibleSimpleVersion: call.userVisibleSimpleVersion });
  }

  /**
   * Delivers one attributed message; a parent's message also settles its child's held questionnaire, unless it is a user decision
   * (approval or permission), which only the user answers. A user's sidebar
   * thread is never woken from a stop or compacted by an agent, nor its held questionnaire dropped: the message is held for the
   * user's next turn instead.
   */
  private async admit(
    target: Awaited<ReturnType<WorkbenchThreadMessageController["resolveThread"]>>,
    sender: { senderName: string; senderThreadId: WorkbenchThreadId; senderHost?: string },
    directChild: WorkbenchSubagentRelationship | null,
    request: { message: string; userVisibleSimpleVersion: string; workbenchOrigin?: string | undefined; template?: true | undefined },
  ): Promise<WorkbenchThreadMessageSendResult> {
    const provider = this.options.provider(target.harness);
    const input = {
      cwd: target.thread.cwd,
      threadId: target.threadId,
      message: {
        message: request.message, ...sender, userVisibleSimpleVersion: request.userVisibleSimpleVersion,
        ...(request.template ? { template: true as const } : {}),
      },
    };
    const active = isThreadStatusActive(target.thread.status);
    const entry = await this.options.threadState.getEntry(target.projectId, target.threadId);
    const stored = directChild && entry && entry.entryKind !== "draft" ? entry.pendingQuestionnaire : null;
    // Only the user may answer a user decision; its parent forwards or denies it through subagent approval.
    const userDecision = Boolean(stored && isWorkbenchUserDecisionRequest(stored.request));
    const question = stored && !userDecision && isWorkbenchMcpQuestionnaireRequestKey(stored.requestKey) ? stored : null;
    const nativeQuestion = directChild && active && !question && !userDecision
      ? (await provider.interactions?.pending({ background: true }) ?? [])
        .find(pending => pending.threadId === target.threadId && !isWorkbenchUserDecisionRequest(pending.request)) ?? null
      : null;
    // A forwarded child asked the user, so its parent's message moves the question to the background instead of ending it.
    // Its own key: answering the blocking question below must not answer the kept one.
    const keptKey = randomUUID();
    const kept = question && entry?.entryKind === "subagent" && entry.forwarded && this.options.backgroundQuestionnaires
      ? await this.options.backgroundQuestionnaires.adopt({
        threadId: target.threadId, requestKey: keptKey, questions: question.request.questions ?? [],
        askedAfterItemId: question.itemId,
      })
      : null;
    const admitted = await this.options.inbox.agentTurn(target.threadId, {
      cwd: input.cwd,
      message: kept ? { ...input.message, message: `${input.message.message}\n\n${renderKeptQuestionNote(kept.id)}` } : input.message,
      ...(directChild && !active && isManagedSubagent(entry) ? { context: buildSubagentPromptContext(directChild.name, request.workbenchOrigin) } : {}),
    }, { holdFor: entry?.entryKind === "thread" ? "user" : null });
    if (kept && (admitted.kind === "held" || admitted.kind === "queued")) await this.options.backgroundQuestionnaires!.remove(target.threadId, keptKey);
    if (admitted.kind === "held") return { held: true };
    if (admitted.kind === "queued") return { queued: true };
    if (question) {
      const response = createEmptySubagentQuestionnaireResponse(question.request);
      const replaced = new Error("The captured questionnaire was replaced.");
      const settled = await this.options.threadState.resolvePendingQuestionnaire({
        projectId: target.projectId,
        harness: target.harness,
        threadId: target.threadId,
        requestKey: question.requestKey,
        resolvedAt: Date.now(),
        response,
      }, async ({ questionnaire }) => {
        // Request keys can be reused while message admission is awaiting the provider.
        if (questionnaire.itemId !== question.itemId) throw replaced;
        if (this.options.questionnaires.canDeliver(target.threadId, question.requestKey)) {
          const delivered = await this.options.questionnaires.deliver({
            threadId: target.threadId,
            requestKey: question.requestKey,
            response,
          });
          if (!delivered) throw new Error("The questionnaire waiter detached before delivery.");
        }
        return {
          delivery: undefined,
          turnId: WorkbenchTurnIdSchema.parse(admitted.turnId),
          insertAfterItemId: null,
          insertAfterItemIndex: null,
        };
      }).catch(error => {
        if (error !== replaced) throw error;
        return null;
      });
      if (settled) {
        try {
          await this.options.recordQuestionnaire(settled.historyEntry);
        } catch {
          logProcess({ source: "THREAD", subject: "questionnaire answer transcript record", status: "failed", detail: "the message and answer were accepted" });
        }
      }
    } else if (nativeQuestion) {
      await provider.interactions!.respond({
        requestKey: nativeQuestion.requestKey,
        response: createEmptySubagentQuestionnaireResponse(nativeQuestion.request),
        threadId: target.threadId,
        turnId: nativeQuestion.turnId,
        insertAfterItemId: null,
        insertAfterItemIndex: null,
      });
    }
    return {};
  }
}
