/*
 * Exports:
 * - findApprovalModeThread: the thread whose approval mode governs a thread's asks (managed subagents follow their tree's user-facing thread).
 * - default WorkbenchInteractionsFeature: build questionnaires, approval review (with its context from history, project root and the
 *   requesting thread's instructions), live approvals (daemon-thread patches inside
 *   approved machine claims auto-allow; both gate a sidebar thread's asks on connected apps' user availability), the admission holds user messages and answers wait in, questionnaire-held steers and
 *   questionnaire responses (answers handed to the inbox as user turns, reactions as live steers), and read a
 *   thread's shown approval prompt.
 */
import path from "node:path";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import { ProjectIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import { threadRecallAroundCommand } from "../lib/workbench/thread/thread-context-recall-markdown";
import type WorkbenchThreadInbox from "../thread/WorkbenchThreadInbox";
import type WorkbenchGitArcFeature from "../git/WorkbenchGitArcFeature";
import { DEFAULT_APPROVAL_MODE, resolveApprovalMode } from "workbench-shared/workbench/approval-review/approval-mode";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { isManagedSubagent, type ThreadRuntime } from "workbench-shared/workbench/thread/thread-state";
import { readOpenCodeGoKey } from "../approval-review/opencode-auth-credential";
import ApprovalReviewContext from "../approval-review/ApprovalReviewContext";
import WorkbenchApprovalReviewController from "../approval-review/WorkbenchApprovalReviewController";
import type WorkbenchThreadInstructionBuilder from "../thread/WorkbenchThreadInstructionBuilder";
import type { DaemonProcessContext } from "../daemon-process-context";
import type { DaemonDatabaseRegistration, DaemonRuntimeObjects } from "../daemon-runtime-objects";
import { readDeviceIdentity } from "../store/device-identity";
import { createWorkbenchQuestionnaireStatePorts } from "../thread/thread-identity-workbench-mapping";
import type WorkbenchAgentContextController from "../agent/WorkbenchAgentContextController";
import WorkbenchApprovalController, { type WorkbenchApprovalHandoff } from "../interactions/WorkbenchApprovalController";
import type WorkbenchHarnessController from "../providers/WorkbenchHarnessController";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import WorkbenchQuestionnaireController from "../interactions/WorkbenchQuestionnaireController";
import WorkbenchQuestionnaireResponseController from "../interactions/WorkbenchQuestionnaireResponseController";
import WorkbenchQuestionnaireSteerController from "../interactions/WorkbenchQuestionnaireSteerController";
import WorkbenchInputAdmissionController from "../thread/WorkbenchInputAdmissionController";
import { getProcessNetworkRelay } from "../network/WorkbenchNetworkRelayController";
import type WorkbenchThreadStateFeature from "../thread/WorkbenchThreadStateFeature";
import type WorkbenchThreadTurnLiveness from "../turn/WorkbenchThreadTurnLiveness";
import type WorkbenchTranscriptReader from "../transcript/WorkbenchTranscriptReader";
import type WorkbenchCoreThreadLookup from "./WorkbenchCoreThreadLookup";
import type WorkbenchThreadFactsFeature from "./WorkbenchThreadFactsFeature";
import type { WorkbenchCoreTranscript } from "./WorkbenchTurnRuntimeFeature";

/**
 * The thread whose approval mode governs `entry`'s asks: a managed subagent follows its tree's first thread the user works with
 * directly (the top-level thread, or a forwarded subagent); null when that thread is missing or a draft.
 */
export async function findApprovalModeThread<Entry extends { entryKind: string; forwarded?: boolean }>(
  entry: Entry | null,
  readParent: (child: Extract<Entry, { entryKind: "subagent" }>) => Promise<Entry | null>,
): Promise<Exclude<Entry, { entryKind: "draft" }> | null> {
  let current = entry;
  for (let depth = 0; isManagedSubagent(current) && depth < 64; depth += 1) current = await readParent(current);
  if (!current || current.entryKind === "draft" || isManagedSubagent(current)) return null;
  return current as Exclude<Entry, { entryKind: "draft" }>;
}

export default class WorkbenchInteractionsFeature {
  readonly questionnaires: WorkbenchQuestionnaireController;
  readonly approvalReview: WorkbenchApprovalReviewController;
  readonly approvals: WorkbenchApprovalController;
  readonly questionnaireSteers: WorkbenchQuestionnaireSteerController;
  readonly questionnaireResponses: WorkbenchQuestionnaireResponseController;
  readonly admissions: WorkbenchInputAdmissionController;

  constructor(ports: {
    context: Pick<DaemonProcessContext, "broadcastProviderNotification">;
    database: DaemonDatabaseRegistration;
    transcript: Pick<WorkbenchCoreTranscript, "acceptApprovalOutcome" | "read" | "record">;
    identities: DaemonRuntimeObjects["threadIdentity"];
    transcriptIdentity: DaemonRuntimeObjects["transcriptIdentity"];
    commandApprovals: DaemonRuntimeObjects["commandApprovals"];
    approvalHandoff?: WorkbenchApprovalHandoff;
    lookup: WorkbenchCoreThreadLookup;
    projectCatalog: WorkbenchProjectCatalogController;
    threadState: WorkbenchThreadStateFeature;
    agentContext: Pick<WorkbenchAgentContextController, "collect">;
    facts: Pick<WorkbenchThreadFactsFeature, "readThreadSkills" | "recordUserSkillActivations" | "backgroundQuestionnaires" | "todos">;
    /** The inbox is built after this feature; read at call time. */
    inbox(): Pick<WorkbenchThreadInbox, "userTurn" | "liveSteer" | "answerContinuation" | "deliverAnswer">;
    harnesses: WorkbenchHarnessController;
    providers: WorkbenchProviderDispatcher;
    turnLiveness: Pick<WorkbenchThreadTurnLiveness, "read">;
    transcriptReader: Pick<WorkbenchTranscriptReader, "heldSteers">;
    publishRuntime(threadId: string, change: Partial<ThreadRuntime>): void;
    gitArc: Pick<WorkbenchGitArcFeature, "checkActiveClaimPaths">;
    threadInstructions: Pick<WorkbenchThreadInstructionBuilder, "delivered" | "activatedSkills">;
    /** Resolves once the thread's running compaction, if any, has settled. */
    compactionSettled(threadId: string): Promise<void>;
    log: ProcessLogPort;
  }) {
    const { identities, lookup, projectCatalog, threadState, agentContext, transcript } = ports;
    // Managed subagents never wait on the user's presence: their parent manages them. Forwarded ones work with the user.
    const userAway = async (threadId: WorkbenchThreadId) => {
      if (getProcessNetworkRelay().userAvailable()) return false;
      const identity = await identities.resolve({ threadId });
      const entry = identity ? await threadState.controller.getCanonicalThreadEntry(identity.projectId, identity.threadId) : null;
      return !isManagedSubagent(entry);
    };
    this.questionnaires = new WorkbenchQuestionnaireController({
      beforeAnswer: async (threadId, signal) => {
        const harness = await lookup.harness(threadId);
        if (harness) await agentContext.collect({ harness, threadId }, "answer", signal);
      },
      ...createWorkbenchQuestionnaireStatePorts({ threads: identities, items: ports.transcriptIdentity }, threadState.controller, async (cwd, threadId) => {
        const resolved = await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Questionnaire", ownerThreadId: threadId });
        return ProjectIdSchema.parse(resolved.project.id);
      }),
      log: ports.log,
      userAway,
    });
    const approvalReview = this.approvalReview = new WorkbenchApprovalReviewController({
      database: ports.database,
      readDeviceIdentity,
      readOpenCodeGoKey: () => readOpenCodeGoKey(),
      context: new ApprovalReviewContext({
        queryHistory: query => ports.database.queryHistory(query),
        readProjectRoot: async threadId => (await identities.resolve({ threadId: WorkbenchThreadIdSchema.parse(threadId) }))?.projectRoot ?? null,
        readInstructions: async threadId => {
          const [delivered, skills] = await Promise.all([
            ports.threadInstructions.delivered(threadId), ports.threadInstructions.activatedSkills(threadId),
          ]);
          return delivered || skills
            ? { base: delivered?.rebuilt.baseInstructions ?? null, developer: delivered?.rebuilt.developerInstructions ?? null, skills }
            : null;
        },
        log: ports.log,
      }),
      codexReviewer: () => installedProviderKeys.includes("codex") ? lookup.provider("codex").approvalReview ?? null : null,
    });
    const approvals = this.approvals = new WorkbenchApprovalController({
      broadcast: (harness, notification) => ports.context.broadcastProviderNotification(harness, notification),
      collectAnswerContext: async (harness, threadId, signal) => {
        const key = installedProviderKeys.find(candidate => candidate === harness);
        if (key) await agentContext.collect({ harness: key, threadId }, "answer", signal);
      },
      commandApprovals: ports.commandApprovals,
      deliver: async (harness, input) => await lookup.provider(harness).interactions?.deliverApproval?.(input) ?? false,
      log: ports.log,
      observeLifecycle: async (_harness, threadId, event) => {
        await threadState.controller.observeLifecycle(WorkbenchThreadIdSchema.parse(threadId), event);
      },
      pendingChanged: threadId => ports.publishRuntime(threadId, { pendingApproval: this.readPendingApproval(threadId) }),
      recordOutcome: async entry => {
        await ports.database.recordApprovalOutcome(entry);
        transcript.acceptApprovalOutcome(entry);
      },
      resolveProject: async threadId => (await identities.resolve({ threadId }))?.projectId ?? null,
      userAway,
      resolveApprovalMode: async threadId => {
        const identity = await identities.resolve({ threadId });
        // Approval modes only exist in daemon projects; normal projects always ask.
        if (!identity || (await projectCatalog.resolveProjectById(identity.projectId)).kind !== "daemon") return DEFAULT_APPROVAL_MODE;
        const states = threadState.controller;
        const entry = await findApprovalModeThread(
          await states.getCanonicalThreadEntry(identity.projectId, identity.threadId),
          child => states.getCanonicalThreadEntry(identity.projectId, child.parentThreadId),
        );
        if (!entry) return DEFAULT_APPROVAL_MODE;
        return resolveApprovalMode(await states.readComposerProfileSnapshot({
          kind: "thread", projectId: identity.projectId, threadId: entry.threadId,
        }));
      },
      review: (input, signal) => approvalReview.review(input, signal),
      // Machine claims are approved write permission only in daemon projects; normal projects keep asking.
      coveredByClaims: async (threadId, paths) => {
        const identity = await identities.resolve({ threadId });
        if (!identity || (await projectCatalog.resolveProjectById(identity.projectId)).kind !== "daemon") return false;
        const absolute = paths.map(candidate => path.resolve(identity.projectRoot, candidate));
        return (await ports.gitArc.checkActiveClaimPaths(identity.projectRoot, identity.threadId, absolute)).allowed;
      },
    }, ports.approvalHandoff);
    this.admissions = new WorkbenchInputAdmissionController({
      record: transcript.record.bind(transcript),
      readHeldSteers: threadId => ports.transcriptReader.heldSteers(threadId),
      now: Date.now,
      log: ports.log,
    });
    const questionnaireSteers = this.questionnaireSteers = new WorkbenchQuestionnaireSteerController({
      hasPendingQuestionnaire: async threadId => {
        const entry = await lookup.entry(threadId);
        return Boolean(entry && "pendingQuestionnaire" in entry && entry.pendingQuestionnaire);
      },
      latestTurn: async threadId => {
        const harness = (await lookup.identity(threadId))?.bindings[0]?.harness;
        if (!harness) return null;
        const turn = await lookup.provider(harness).threads.latestTurn(threadId);
        return turn ? { id: turn.id, live: await ports.turnLiveness.read(threadId, harness) } : null;
      },
      readSteers: threadId => ports.transcriptReader.heldSteers(threadId),
      record: transcript.record.bind(transcript),
      now: Date.now,
      log: ports.log,
    });
    this.questionnaireResponses = new WorkbenchQuestionnaireResponseController({
      approvals,
      harnesses: ports.harnesses,
      providers: ports.providers,
      questionnaireSteers,
      readSkills: threadId => ports.facts.readThreadSkills(threadId),
      recordSkillActivations: (threadId, paths) => ports.facts.recordUserSkillActivations(threadId, paths),
      resolveLatestTurn: async ({ projectId, threadId }) => {
        const snapshot = await transcript.read({ threadId, turnLimit: 1 });
        if (!snapshot) return null;
        if (snapshot.thread.project_id !== projectId) {
          throw new Error(`Questionnaire thread ${threadId} does not belong to project ${projectId}.`);
        }
        const turnId = snapshot.turns.at(-1)?.id;
        return turnId ? WorkbenchTurnIdSchema.parse(turnId) : null;
      },
      state: threadState.controller,
      readHeldSteers: threadId => ports.transcriptReader.heldSteers(threadId),
      readPendingQuestionnaire: async threadId => {
        const entry = await lookup.entry(threadId);
        return entry && "pendingQuestionnaire" in entry ? entry.pendingQuestionnaire ?? null : null;
      },
      compactionSettled: threadId => ports.compactionSettled(threadId),
      backgroundQuestionnaires: ports.facts.backgroundQuestionnaires,
      inbox: {
        userTurn: (threadId, message, options) => ports.inbox().userTurn(threadId, message, options),
        liveSteer: (threadId, message, options) => ports.inbox().liveSteer(threadId, message, options),
        answerContinuation: (threadId, message, options) => ports.inbox().answerContinuation(threadId, message, options),
        deliverAnswer: (threadId, message, options) => ports.inbox().deliverAnswer(threadId, message, options),
      },
      recallCommand: threadRecallAroundCommand,
      addTodo: (threadId, text) => ports.facts.todos.add(threadId, text, false),
    });
  }

  /** The thread's shown approval prompt; approvals are live provider facts, never durable thread state. */
  readPendingApproval(threadId: string): ThreadRuntime["pendingApproval"] {
    const request = this.approvals.list().find(candidate => candidate.threadId === threadId);
    return request ? { itemId: request.itemId, request: request.request, requestKey: request.requestKey, turnId: request.turnId } : null;
  }
}
