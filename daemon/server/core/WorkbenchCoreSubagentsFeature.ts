/*
 * Exports:
 * - default WorkbenchCoreSubagentsFeature: build subagent relationships and settle/handover, forwarding (its workflow switch and notice) and the user's promotion, user decision forwarding (approvals and permission questionnaires), parent notices of waiting children, agent messages and their waits (never ending while a child compacts), subagent turn queues, the live facts an unsettled list shows, the account limits profile listings show, and the shell policy stops children owe their parents.
 */
import { ThreadReferenceSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { getProcessWorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";
import { renderSubagentShellPolicyStops } from "../lib/workbench/subagent/subagent-shell-policy";
import { logProcess } from "workbench-shared/process/process-log";
import type { WorkbenchThreadSidebarEntry, WorkbenchThreadStateRequest } from "workbench-shared/workbench/thread/thread-state";
import type { DaemonDatabaseRegistration, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import type WorkbenchApprovalController from "../interactions/WorkbenchApprovalController";
import type WorkbenchComposerProfileStore from "../store/WorkbenchComposerProfileStore";
import type WorkbenchAccountLimitsController from "../providers/WorkbenchAccountLimitsController";
import type WorkbenchGitArcFeature from "../git/WorkbenchGitArcFeature";
import type { WorkbenchMessageWaitHandoff } from "../agent/WorkbenchMessageWaitController";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchQuestionnaireController from "../interactions/WorkbenchQuestionnaireController";
import type WorkbenchQuestionnaireResponseController from "../interactions/WorkbenchQuestionnaireResponseController";
import type { ChildUserDecision } from "../subagents/subagent-approvals";
import { WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX } from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import WorkbenchSubagentFeature, { type WorkbenchSubagentFeatureContext } from "../subagents/WorkbenchSubagentFeature";
import WorkbenchSubagentForwarding from "../subagents/WorkbenchSubagentForwarding";
import type WorkbenchThreadInstructionBuilder from "../thread/WorkbenchThreadInstructionBuilder";
import type { WorkbenchSubagentCompaction } from "../subagents/WorkbenchSubagentController";
import WorkbenchSubagentQueueController, { type WorkbenchSubagentQueueHandoff } from "../subagents/WorkbenchSubagentQueueController";
import type WorkbenchThreadActionController from "../thread/WorkbenchThreadActionController";
import type WorkbenchThreadInbox from "../thread/WorkbenchThreadInbox";
import type WorkbenchTaskSliceController from "../thread/WorkbenchTaskSliceController";
import WorkbenchThreadMessageController from "../thread/WorkbenchThreadMessageController";
import type WorkbenchThreadStateFeature from "../thread/WorkbenchThreadStateFeature";
import type WorkbenchCoreThreadLookup from "./WorkbenchCoreThreadLookup";
import type WorkbenchCoreNetworkFeature from "./WorkbenchCoreNetworkFeature";
import type WorkbenchThreadFactsFeature from "./WorkbenchThreadFactsFeature";
import type { WorkbenchCoreTranscript } from "./WorkbenchTurnRuntimeFeature";

/** A family message is one quick admission on the target; no prompt can extend it. */
const FAMILY_MESSAGE_TIMEOUT_MS = 120_000;

/** Derived from the child's request, so a reload's replay of the forward re-attaches to the question the parent's user sees. */
function forwardedPermissionRequestKey(childRequestKey: string) {
  const unprefixed = childRequestKey.startsWith(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX)
    ? childRequestKey.slice(WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX.length) : childRequestKey;
  return `${WORKBENCH_MCP_QUESTIONNAIRE_REQUEST_KEY_PREFIX}forward:${unprefixed}`;
}

export default class WorkbenchCoreSubagentsFeature {
  readonly subagents: WorkbenchSubagentFeature;
  readonly messages: WorkbenchThreadMessageController;
  readonly queues: WorkbenchSubagentQueueController;
  readonly forwarding: WorkbenchSubagentForwarding;

  constructor(ports: {
    database: DaemonDatabaseRegistration;
    transcript: Pick<WorkbenchCoreTranscript, "record">;
    identities: DaemonRuntimeObjects["threadIdentity"];
    lookup: WorkbenchCoreThreadLookup;
    projectCatalog: WorkbenchProjectCatalogController;
    profileStore: WorkbenchComposerProfileStore;
    accountLimits: Pick<WorkbenchAccountLimitsController, "fresh">;
    threadState: WorkbenchThreadStateFeature;
    facts: Pick<WorkbenchThreadFactsFeature, "settlementHold" | "todos" | "networkHistory" | "instructionSelection" | "agentContext" | "backgroundQuestionnaires">;
    gitArc: Pick<WorkbenchGitArcFeature, "executeRequest" | "waits">;
    compaction: WorkbenchSubagentCompaction;
    /** Built after this feature, read at call time. */
    approvals: () => Pick<WorkbenchApprovalController, "list" | "pendingFor" | "decide" | "request">;
    questionnaires: () => Pick<WorkbenchQuestionnaireController, "canDeliver" | "deliver" | "request">;
    /** Built after this feature, read at call time. */
    questionnaireResponses: () => Pick<WorkbenchQuestionnaireResponseController, "route">;
    threadActions: () => Pick<WorkbenchThreadActionController, "stopThread">;
    /** Agent messages enter threads through it; built after this feature, read at call time. */
    inbox: () => Pick<WorkbenchThreadInbox, "agentTurn">;
    network: WorkbenchCoreNetworkFeature;
    workbenchOrigin: string;
    messageWaitHandoff?: WorkbenchMessageWaitHandoff;
    subagentQueueHandoff?: WorkbenchSubagentQueueHandoff;
    /** Built after this feature, read at call time. */
    taskSlices?: () => Pick<WorkbenchTaskSliceController, "wait" | "sealedRun"> | null;
    threadInstructions: Pick<WorkbenchThreadInstructionBuilder, "switchWorkflow">;
    setSummaryFacts: WorkbenchSubagentFeatureContext["setSummaryFacts"];
  }) {
    const { identities, lookup, projectCatalog, threadState, facts } = ports;
    const inbox: Pick<WorkbenchThreadInbox, "agentTurn"> = {
      agentTurn: async (threadId, sent, options) => await ports.inbox().agentTurn(threadId, sent, options),
    };
    const shells = getProcessWorkbenchAgentMcpRequestRegistry();
    const takeShellPolicyNote = (threadId: WorkbenchThreadId) => renderSubagentShellPolicyStops(shells.takeShellPolicyStops(threadId));
    const subagents = this.subagents = new WorkbenchSubagentFeature({
      setSummaryFacts: ports.setSummaryFacts,
      network: ports.network.subagents,
      workbenchOrigin: ports.workbenchOrigin,
      taskSlices: ports.taskSlices,
      resolveProject: async projectId => {
        const project = await projectCatalog.resolveProjectById(projectId);
        return { id: project.id, rootPath: project.rootPath, daemonProject: project.kind === "daemon" };
      },
      messageWaits: {
        isWaitingFor: (caller, sender) => this.messages.isWaitingFor(caller, sender),
        subscribePending: listener => this.messages.subscribePending(listener),
      },
      gitWaits: ports.gitArc.waits,
      compaction: ports.compaction,
      identities,
      // Queues are built last in this feature; a note asked for before then has nothing to report.
      queueReleaseNote: threadId => (this.queues as WorkbenchSubagentQueueController | undefined)?.takeReleaseNote(threadId) ?? null,
      takeShellPolicyNote,
      auditCommands: (threadIds, query) => ports.database.readCommandAudit({ threadIds }, query),
      readChildActivity: threadId => ports.database.readThreadActivity(threadId),
      settlementHold: threadId => facts.settlementHold(threadId),
      // Handover adopts through the ordinary Git arc ingress so it keeps every ownership gate and rejection.
      adoptChildGitWork: async ({ cwd, name, parentThreadId, transferStash }) => {
        const response = await ports.gitArc.executeRequest({
          action: "arcAdoptSource", cwd, threadId: parentThreadId,
          source: { kind: "subagent", name }, ...(transferStash ? { transferStash } : {}), parkSourceDirtStashes: true,
        });
        if (response.ok) return;
        const failure = await response.json().catch(() => null) as { error?: unknown } | null;
        throw new Error(typeof failure?.error === "string" ? failure.error : "Git arc adoption failed.");
      },
      moveTodos: (fromThreadId, toThreadId) => facts.todos.moveAll(fromThreadId, toThreadId),
      provider: harness => lookup.provider(harness),
      inbox,
      liveApprovals: () => ports.approvals().list(),
      decisions: {
        pendingFor: async threadId => {
          const approvals = ports.approvals().pendingFor(threadId)
            .map(({ requestKey, subject }): ChildUserDecision => ({ kind: "approval", requestKey, subject }));
          const identity = await identities.resolve({ threadId });
          const entry = identity ? await threadState.controller.getThreadEntry(identity.projectId, threadId) : null;
          const question = entry && entry.entryKind !== "draft" ? entry.pendingQuestionnaire : null;
          return question?.request.permission
            ? [...approvals, { kind: "permission", requestKey: question.requestKey, request: question.request }]
            : approvals;
        },
        decide: async ({ threadId, requestKey, answer }) => {
          if (answer.kind === "approval") return await ports.approvals().decide({ threadId, requestKey, decision: answer.decision });
          const identity = await identities.resolve({ threadId });
          if (!identity) throw new Error("The subagent is not on this daemon.");
          // The answer routes the way the user's own would, so the child's waiting call takes it and its transcript records it;
          // the parent waits for delivery instead of an admission hold, so a refusal reaches it.
          const result = await ports.questionnaireResponses().route({
            threadId, projectId: identity.projectId, requestKey, response: answer.response, skipAutoCompact: true,
          });
          if (!result.ok) throw new Error("The subagent must compact before it can take the answer; try again.");
          return result;
        },
        ask: async (parent, decision, signal, invocation, asking = {}) => {
          if (decision.kind === "permission") {
            const { questions, permission } = decision.request;
            const response = await ports.questionnaires().request({
              callerThreadId: parent.threadId, cwd: parent.cwd, requestKey: forwardedPermissionRequestKey(decision.requestKey), permission,
              questions: questions.map(({ id, header, question, options }) => ({ id, header, question, options })),
              confirmBlockUntilUserAvailability: asking.confirmBlockUntilUserAvailability,
            }, signal);
            return { kind: "permission", response };
          }
          const turn = await lookup.provider(parent.harness).threads.latestTurn(parent.threadId);
          const answered = await ports.approvals().request({
            harness: parent.harness, threadId: parent.threadId, itemId: null, subject: decision.subject,
            turnId: turn?.status === "inProgress" ? WorkbenchTurnIdSchema.parse(turn.id) : null,
            confirmBlockUntilUserAvailability: asking.confirmBlockUntilUserAvailability,
          }, signal, invocation);
          return { kind: "approval", decision: answered };
        },
        tell: (parent, childName, message) => this.messages.send({
          callerThreadId: parent.threadId, cwd: parent.cwd, name: childName, message,
          userVisibleSimpleVersion: "Why the parent denied the request.",
        }),
      },
      tellParent: async ({ childThreadId, message, userVisibleSimpleVersion }) => {
        const harness = identities.provider(childThreadId);
        if (!harness) throw new Error(`Subagent ${childThreadId} has no provider.`);
        const { cwd } = await lookup.provider(harness).threads.read(childThreadId, { background: true });
        await this.messages.send({ callerThreadId: childThreadId, cwd, parent: true, message, userVisibleSimpleVersion });
      },
      promoteThread: async (threadId, formerParent) => {
        const identity = await identities.resolve({ threadId });
        if (!identity) throw new Error("the subagent is not on this daemon.");
        const { accepted } = await threadState.controller.promoteSubagent(identity.projectId, identity.threadId);
        if (!accepted) throw new Error("only an unsettled subagent can be promoted.");
        await facts.instructionSelection.resetToKindDefault(WorkbenchThreadIdSchema.parse(identity.threadId));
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
      // A stale last good read still says roughly what is left; a failed or unreported one says nothing.
      readLimits: async harness => {
        const fact = await ports.accountLimits.fresh(harness);
        return fact?.limits && (fact.phase === "current" || fact.phase === "stale")
          ? { limits: fact.limits, stale: fact.phase === "stale" }
          : null;
      },
      persistence: ports.database,
      stopThread: (threadId, cause) => ports.threadActions().stopThread(threadId, cause),
      listening: threadId => threadState.controller.isThreadListening(threadId),
      notify: async (threadId, text) => {
        const harness = identities.provider(threadId);
        if (harness) await facts.agentContext.publish({ harness, threadId }, text);
      },
      threadState: {
        getEntry: async (projectId, threadId) => threadState.controller.getThreadEntry(projectId, threadId),
        entries: async projectId => (await threadState.controller.getSnapshot(projectId)).entries,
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
      sealedRun: (parentThreadId, threadId) => subagents.sealedRun(parentThreadId, threadId),
      backgroundQuestionnaires: facts.backgroundQuestionnaires,
      provider: harness => lookup.provider(harness),
      inbox,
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
        getEntry: async (projectId, threadId) => await threadState.controller.getThreadEntry(projectId, threadId),
        resolvePendingQuestionnaire: (input, deliver, mark) => threadState.controller.resolvePendingQuestionnaire(input, deliver, mark),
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
    this.forwarding = new WorkbenchSubagentForwarding({
      subscribe: listener => threadState.controller.subscribe(listener),
      readWorkflowIds: async threadId => (await facts.instructionSelection.readSelection(threadId)).workflowIds,
      resetWorkflow: threadId => facts.instructionSelection.resetToKindDefault(threadId),
      switchWorkflow: (threadId, workflowId, subagentName) => ports.threadInstructions.switchWorkflow(threadId, workflowId, subagentName),
      notify: async (threadId, text) => {
        const harness = identities.provider(threadId);
        if (harness) await facts.agentContext.publish({ harness, threadId }, text);
      },
      log: logProcess,
    });
  }
}
