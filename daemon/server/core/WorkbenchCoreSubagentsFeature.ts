/*
 * Exports:
 * - default WorkbenchCoreSubagentsFeature: build subagent relationships and settle/handover, promotion, approval forwarding, agent messages and their waits, subagent turn queues, the live facts an unsettled list shows, and the shell policy stops children owe their parents.
 */
import { ThreadReferenceSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";
import { renderSubagentShellPolicyStops } from "../lib/workbench/subagent/subagent-shell-policy";
import { logProcess } from "workbench-shared/process/process-log";
import type { WorkbenchThreadSidebarEntry, WorkbenchThreadStateRequest } from "workbench-shared/workbench/thread/thread-state";
import type { DaemonDatabaseRegistration, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import type WorkbenchApprovalController from "../interactions/WorkbenchApprovalController";
import type WorkbenchComposerProfileStore from "../store/WorkbenchComposerProfileStore";
import type WorkbenchGitArcFeature from "../git/WorkbenchGitArcFeature";
import type { WorkbenchMessageWaitHandoff } from "../agent/WorkbenchMessageWaitController";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchQuestionnaireController from "../interactions/WorkbenchQuestionnaireController";
import WorkbenchSubagentFeature from "../subagents/WorkbenchSubagentFeature";
import WorkbenchSubagentQueueController, { type WorkbenchSubagentQueueHandoff } from "../subagents/WorkbenchSubagentQueueController";
import type WorkbenchThreadActionController from "../thread/WorkbenchThreadActionController";
import WorkbenchThreadMessageController from "../thread/WorkbenchThreadMessageController";
import type WorkbenchThreadStateFeature from "../thread/WorkbenchThreadStateFeature";
import type WorkbenchCoreThreadLookup from "./WorkbenchCoreThreadLookup";
import type WorkbenchCoreNetworkFeature from "./WorkbenchCoreNetworkFeature";
import type WorkbenchThreadFactsFeature from "./WorkbenchThreadFactsFeature";
import type WorkbenchThreadWorkflowReader from "../thread/WorkbenchThreadWorkflowReader";
import type { WorkbenchCoreTranscript } from "./WorkbenchTurnRuntimeFeature";

/** A family message is one quick admission on the target; no prompt can extend it. */
const FAMILY_MESSAGE_TIMEOUT_MS = 120_000;

export default class WorkbenchCoreSubagentsFeature {
  readonly subagents: WorkbenchSubagentFeature;
  readonly messages: WorkbenchThreadMessageController;
  readonly queues: WorkbenchSubagentQueueController;

  constructor(ports: {
    database: DaemonDatabaseRegistration;
    transcript: Pick<WorkbenchCoreTranscript, "record">;
    identities: DaemonRuntimeObjects["threadIdentity"];
    lookup: WorkbenchCoreThreadLookup;
    projectCatalog: WorkbenchProjectCatalogController;
    profileStore: WorkbenchComposerProfileStore;
    threadState: WorkbenchThreadStateFeature;
    /** One thread's workflow mode and process documents, joined into the live facts its parent's list shows. */
    threadWorkflow: Pick<WorkbenchThreadWorkflowReader, "read">;
    facts: Pick<WorkbenchThreadFactsFeature, "settlementHold" | "todos" | "networkHistory" | "instructionSelection">;
    gitArc: Pick<WorkbenchGitArcFeature, "executeRequest" | "waits">;
    /** Built after this feature, read at call time. */
    approvals: () => Pick<WorkbenchApprovalController, "list" | "pendingFor" | "decide" | "request">;
    questionnaires: () => Pick<WorkbenchQuestionnaireController, "canDeliver" | "deliver">;
    threadActions: () => Pick<WorkbenchThreadActionController, "stopThread">;
    network: WorkbenchCoreNetworkFeature;
    workbenchOrigin: string;
    messageWaitHandoff?: WorkbenchMessageWaitHandoff;
    subagentQueueHandoff?: WorkbenchSubagentQueueHandoff;
  }) {
    const { identities, lookup, projectCatalog, threadState, facts } = ports;
    const shells = getProcessWorkbenchAgentMcpRequestRegistry();
    const takeShellPolicyNote = (threadId: WorkbenchThreadId) => renderSubagentShellPolicyStops(shells.takeShellPolicyStops(threadId));
    const subagents = this.subagents = new WorkbenchSubagentFeature({
      network: ports.network.subagents,
      workbenchOrigin: ports.workbenchOrigin,
      resolveProject: async projectId => {
        const project = await projectCatalog.resolveProjectById(projectId);
        return { id: project.id, rootPath: project.rootPath, daemonProject: project.kind === "daemon" };
      },
      messageWaits: {
        isWaitingFor: (caller, sender) => this.messages.isWaitingFor(caller, sender),
        subscribePending: listener => this.messages.subscribePending(listener),
      },
      gitWaits: ports.gitArc.waits,
      identities,
      // Queues are built last in this feature; a note asked for before then has nothing to report.
      queueReleaseNote: threadId => (this.queues as WorkbenchSubagentQueueController | undefined)?.takeReleaseNote(threadId) ?? null,
      takeShellPolicyNote,
      auditCommands: (threadIds, query) => ports.database.readCommandAudit({ threadIds }, query),
      readChildActivity: async threadId => ({
        ...await ports.database.readThreadActivity(threadId),
        mode: (await ports.threadWorkflow.read(threadId)).mode,
      }),
      settlementHold: threadId => facts.settlementHold(threadId),
      // Handover adopts through the ordinary Git arc ingress so it keeps every ownership gate and rejection.
      adoptChildGitWork: async ({ cwd, harness, name, parentThreadId, transferStash }) => {
        const response = await ports.gitArc.executeRequest({
          action: "arcAdoptSource", cwd, harness, threadId: parentThreadId,
          source: { kind: "subagent", name }, ...(transferStash ? { transferStash } : {}),
        });
        if (response.ok) return;
        const failure = await response.json().catch(() => null) as { error?: unknown } | null;
        throw new Error(typeof failure?.error === "string" ? failure.error : "Git arc adoption failed.");
      },
      moveTodos: (fromThreadId, toThreadId) => facts.todos.moveAll(fromThreadId, toThreadId),
      provider: harness => lookup.provider(harness),
      approvals: {
        list: () => ports.approvals().list(),
        pendingFor: threadId => ports.approvals().pendingFor(threadId),
        decide: input => ports.approvals().decide(input),
        ask: async (parent, subject, signal, invocation) => {
          const turn = await lookup.provider(parent.harness).threads.latestTurn(parent.threadId);
          return await ports.approvals().request({
            harness: parent.harness, threadId: parent.threadId, itemId: null, subject,
            turnId: turn?.status === "inProgress" ? WorkbenchTurnIdSchema.parse(turn.id) : null,
          }, signal, invocation);
        },
      },
      promoteThread: async (threadId, formerParent) => {
        const identity = await identities.resolve({ threadId });
        const harness = identity?.bindings[0]?.harness;
        if (!identity || !harness) throw new Error("the subagent is not on this daemon.");
        const { accepted } = await threadState.controller.promoteSubagent(identity.projectId, { harness, threadId });
        if (!accepted) throw new Error("only an unsettled subagent can be promoted.");
        // A proper thread runs the default workflow; its next message launches with it.
        await facts.instructionSelection.record(threadId, { workflowIds: ["default"] });
        if (formerParent) await facts.networkHistory.record(threadId, formerParent);
        else await facts.networkHistory.refresh(threadId);
      },
      networkHistory: { read: threadId => facts.networkHistory.read(threadId) },
      onRelationshipCommitted: async (record) => {
        await threadState.installSubagentRelationship(record);
        // A parent on another daemon networks the child from its first moment, so apps reaching only this daemon see its summary alone.
        if (record.parent) await facts.networkHistory.refresh(record.threadId);
      },
      resolveProjectFromCwd: async (cwd, options) => await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, options),
      profileStore: ports.profileStore,
      persistence: ports.database,
      stopThread: threadId => ports.threadActions().stopThread(threadId),
      threadState: {
        getEntry: async (projectId, harness, threadId) => threadState.controller.getThreadEntry(projectId, harness, threadId),
        mutate: async (request: WorkbenchThreadStateRequest) => {
          const response = await threadState.controller.handleRequest("subagent-controller", request);
          if (response.error) throw new Error(response.error.message);
          if (!response.result || !("accepted" in response.result)) throw new Error("The subagent settle mutation returned no acceptance decision.");
          return { accepted: response.result.accepted };
        },
        subscribe: (listener: (projectId: string, entry: WorkbenchThreadSidebarEntry) => void) => threadState.controller.subscribe(listener),
      },
    });
    const network = ports.network;
    this.messages = new WorkbenchThreadMessageController({
      network: {
        self: () => network.relay.self()?.daemonId ?? null,
        messageFamily: async (caller, daemonId, message) => {
          await network.family(caller, daemonId, { kind: "message", ...message }, AbortSignal.timeout(FAMILY_MESSAGE_TIMEOUT_MS));
        },
        messageThread: async (caller, threadId, message, signal) => {
          const target = await network.access.resolveOne({ kind: "thread", threadId }, signal);
          if (target.kind !== "thread") throw new Error(`${threadId} is not a thread.`);
          await network.access.call(caller, {
            daemonId: target.daemonId, target: async () => target,
            reason: `"${caller.title}" wants to message, wait on and read "${target.title}" (${target.projectName}) on ${target.hostname}.`,
            call: { kind: "message", threadId: target.threadId, ...message },
          }, signal);
        },
        roster: threadId => subagents.readRoster(threadId),
      },
      identities,
      listSubagents: projectId => subagents.listRelationships(projectId),
      provider: harness => lookup.provider(harness),
      questionnaires: {
        canDeliver: (threadId, requestKey) => ports.questionnaires().canDeliver(threadId, requestKey),
        deliver: input => ports.questionnaires().deliver(input),
      },
      recordQuestionnaire: async entry => {
        await ports.transcript.record([{
          kind: "questionnaire",
          entry: {
            ...entry,
            itemId: entry.itemId ?? null,
            insertAfterItemId: entry.insertAfterItemId ?? null,
            insertAfterItemIndex: entry.insertAfterItemIndex ?? null,
            threadId: WorkbenchThreadIdSchema.parse(entry.threadId),
          },
          observedAt: entry.resolvedAt,
        }], { source: "workbench" });
      },
      resolveProjectFromCwd: async (cwd, options) => await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, options),
      threadState: {
        getEntry: async (projectId, harness, threadId) => await threadState.controller.getThreadEntry(projectId, harness, threadId),
        resolvePendingQuestionnaire: (input, deliver) => threadState.controller.resolvePendingQuestionnaire(input, deliver),
      },
      takeShellPolicyNote,
    }, ports.messageWaitHandoff);
    // Its lifecycle listener registers here, after thread state and before any subagent wait subscribes at request time.
    this.queues = new WorkbenchSubagentQueueController({
      resolveProjectFromCwd: async (cwd, callerThreadId) => (
        await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Workbench subagent queue", ownerThreadId: callerThreadId })
      ).project.id,
      resolveThreadId: async (threadId, projectId) => {
        const identity = await identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), projectId });
        if (!identity) throw new Error("The queue caller has no admitted identity in this project.");
        return identity.threadId;
      },
      listRelationships: async projectId => (await subagents.listRelationships(projectId)).subagents,
      readLifecycle: async (projectId, threadId) => {
        const entry = await threadState.controller.getCanonicalThreadEntry(projectId, threadId);
        return entry && entry.entryKind !== "draft" ? entry.lifecycle : null;
      },
      subscribeLifecycle: listener => threadState.controller.subscribe(listener),
      sendNotice: input => this.messages.sendNotice(input),
      log: logProcess,
    }, ports.subagentQueueHandoff);
  }
}
