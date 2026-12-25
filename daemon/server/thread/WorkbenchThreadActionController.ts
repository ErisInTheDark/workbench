/*
 * Exports:
 * - WorkbenchThreadActionOwners: shared identity, profile/state, project, virtual-steer and transcript owners.
 * - default WorkbenchThreadActionController: own WB actions, user messages held on receipt then routed (a badge-less one bouncing on any compaction cause due on arrival; background questionnaire answers route the same way, and messages while the selected provider waits out a stated usage-limit reset queue as usage-limit holds that open the next admitted input once it no longer does, a bare resume being refused meanwhile), full thread stop failing the thread's compaction and halting its subagents, user shell stops and queue skips, user wait cuts, user vis ends as transcript items, taking back a child this thread promoted, orphan repair, skills, goals, todos, addressed feedback, task slice runs, user compaction that opens before holding its questionnaire, virtual-steer routing, compaction-queue adoption, agent messages queued behind compaction or held for the user (including while a user stop leaves a sidebar thread or forwarded subagent unresumed) and opening the next admitted input, reaction-only answers admitted as user steers that steer a running turn or else become holds opening the next input without starting one, Browse screenshots that steer only their command's live turn, queued messages kept for a questionnaire's answer, and steer redelivery.
 */
import { randomUUID } from "node:crypto";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { ThreadPayload, WorkbenchHarness, WorkbenchPendingUserInputRequest, WorkbenchSkillSummary } from "workbench-shared/types";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { createWorkbenchTextInput, WorkbenchUserInputSchema, type WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import { isWorkbenchBareResumeInput, isWorkbenchQuietAnswerInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import { WorkbenchThreadCreationNotDispatchedError } from "workbench-shared/workbench/provider/provider-thread";
import type { WorkbenchScreenshotOutcome } from "workbench-shared/workbench/provider/provider-browse";
import {
  workbenchThreadActions, type WorkbenchThreadActionMap, type WorkbenchThreadCreate,
  type WorkbenchThreadMessage, type WorkbenchThreadMessageSubmitResult, type WorkbenchThreadPromotedChildTarget,
  type WorkbenchThreadRunningItemTarget, type WorkbenchThreadSteerTarget, type WorkbenchThreadStop, type WorkbenchThreadTarget,
} from "workbench-shared/workbench/thread/thread-actions";
import {
  ThreadReferenceSchema, WorkbenchItemIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema, type WorkbenchItemId, type WorkbenchThreadId,
} from "workbench-shared/workbench/identity";
import type { DaemonTranscriptRegistration } from "../daemon-runtime-objects";
import type { WorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";
import type WorkbenchTurnSettlementController from "../turn/WorkbenchTurnSettlementController";
import type WorkbenchTurnContinuationController from "../turn/WorkbenchTurnContinuationController";
import type WorkbenchThreadHandoffController from "../turn/WorkbenchThreadHandoffController";
import type { WorkbenchThreadLaunchLocation } from "workbench-shared/workbench/thread/thread-launch";
import { isManagedSubagent, isWorkbenchFamilyRoot } from "workbench-shared/workbench/thread/thread-state";
import type WorkbenchApprovalController from "../interactions/WorkbenchApprovalController";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchThreadIdentityController from "./WorkbenchThreadIdentityController";
import { defaultThreadInstructionSelection } from "./WorkbenchThreadInstructionSelectionController";
import type WorkbenchThreadStateFeature from "./WorkbenchThreadStateFeature";
import type WorkbenchThreadStateController from "./WorkbenchThreadStateController";
import type WorkbenchTranscriptReader from "../transcript/WorkbenchTranscriptReader";
import type WorkbenchTranscriptReconciliationController from "../transcript/WorkbenchTranscriptReconciliationController";
import type WorkbenchThreadSkillsController from "./WorkbenchThreadSkillsController";
import type WorkbenchThreadGoalController from "./WorkbenchThreadGoalController";
import type WorkbenchThreadTodoController from "./WorkbenchThreadTodoController";
import type WorkbenchThreadAddressedFeedbackController from "./WorkbenchThreadAddressedFeedbackController";
import type WorkbenchTaskSliceController from "./WorkbenchTaskSliceController";
import type WorkbenchThreadAutoCompactController from "../turn/WorkbenchThreadAutoCompactController";
import type { QueuedMessageDelivery } from "../turn/WorkbenchThreadAutoCompactController";
import type WorkbenchThreadCompactionController from "../turn/WorkbenchThreadCompactionController";
import { heldSteerInput, type CompactionQueueHandoff, type QueuedThreadMessage } from "../turn/WorkbenchThreadCompactionController";
import type WorkbenchQuestionnaireSteerController from "../interactions/WorkbenchQuestionnaireSteerController";
import { assertWorkbenchSkillActivations } from "workbench-shared/workbench/thread/thread-skill-mentions";
import {
  createWorkbenchAgentMessageText, readWorkbenchAgentMessageInput, type WorkbenchAgentMessage,
} from "workbench-shared/workbench/thread/thread-agent-message";
import { heldSteerEntryKey, heldSteerOwner, isQuestionnaireAnswerHold } from "workbench-shared/workbench/thread/thread-held-steer-owners";
import { findPromotedChild } from "workbench-shared/workbench/subagent/subagent-promotion";
import withSlowPhaseLog from "../lib/slow-phase-log";
import type WorkbenchInputAdmissionController from "./WorkbenchInputAdmissionController";
import type WorkbenchThreadAdmissionController from "./WorkbenchThreadAdmissionController";
import type { WorkbenchThreadAdmissionTicket } from "./WorkbenchThreadAdmissionController";
import type WorkbenchQuestionnaireResponseController from "../interactions/WorkbenchQuestionnaireResponseController";
import type { SubagentStopCause } from "../subagents/WorkbenchSubagentHalt";

export interface WorkbenchThreadActionOwners {
  components: Pick<import("../skills/WorkbenchComponentsController").default, "extensions" | "images" | "keep" | "kept" | "results">;
  /** Messages a held questionnaire keeps for its answer, released undelivered when stop dismisses it. */
  questionnaireSteers: Pick<WorkbenchQuestionnaireSteerController, "hold" | "keep" | "release" | "awaitsAnswer">;
  /** Received messages show as holds before any routing work. */
  admissions: Pick<WorkbenchInputAdmissionController, "admit">;
  /** The thread's admission lane: stranded agent messages are redelivered in it, as the input carrying them is admitted. */
  admission: Pick<WorkbenchThreadAdmissionController, "run">;
  /** Resends a failed admitted questionnaire answer. */
  questionnaireAnswers: Pick<WorkbenchQuestionnaireResponseController, "resendAnswer">;
  /** The provider the thread waits out a stated usage-limit reset on, independent of whether auto resume stays armed. */
  usageLimits: { limitedProvider(threadId: string): Promise<WorkbenchHarness | null> };
  autoCompact: Pick<WorkbenchThreadAutoCompactController, "observe" | "submit" | "adopt" | "queueBehindCompaction" | "bounceCause">;
  compaction: Pick<WorkbenchThreadCompactionController, "compact">;
  approvals: Pick<WorkbenchApprovalController, "list">;
  reconciliation: Pick<WorkbenchTranscriptReconciliationController, "reconcile">;
  transcripts: Pick<WorkbenchTranscriptReader, "readPage" | "history" | "heldSteers" | "readItem">;
  /** Canonical transcript writes for Workbench-owned steer decisions and vis ends; latest-turn reads for shell stops and vis ends. */
  transcript: Pick<DaemonTranscriptRegistration, "record" | "read" | "recordThreadStop">;
  /** Running wb shell calls the user can stop, and waits the user can end. */
  shells: Pick<WorkbenchAgentMcpRequestRegistry, "startShellNow" | "stopCall" | "interruptForSteer">;
  /** Settles a stopped turn whose runtime is already gone. */
  settlement: Pick<WorkbenchTurnSettlementController, "settleIfOrphaned">;
  /** Workbench-started hidden turns (refresh, unfinished continuation) that a stop must win against. */
  continuations: Pick<WorkbenchTurnContinuationController, "cancel">;
  /** A stop fails the thread's running compaction, so its queued messages are never delivered. */
  handoffs: Pick<WorkbenchThreadHandoffController, "stop">;
  providers: Pick<WorkbenchProviderDispatcher, "get" | "submitWithinAdmission">;
  projects: Pick<WorkbenchProjectCatalogController, "resolveProjectById">;
  identities: Pick<WorkbenchThreadIdentityController, "resolve" | "resolveTurn">;
  profiles: Pick<WorkbenchThreadStateFeature, "captureCreationProfile" | "captureCreationProfileForProject">;
  state: Pick<
    WorkbenchThreadStateController,
    | "getCanonicalThreadEntry" | "handleRequest" | "listPendingQuestionnaires" | "readGitCommitDetails" | "readGitCommitRefs"
    | "reportAgentMessageHeld"
  >;
  skills: Pick<WorkbenchThreadSkillsController, "read" | "deactivate">;
  goals: Pick<WorkbenchThreadGoalController, "set" | "clear">;
  todos: Pick<WorkbenchThreadTodoController, "add" | "remove" | "setRequired" | "setText">;
  addressedFeedback: Pick<WorkbenchThreadAddressedFeedbackController, "detach">;
  taskSlices: Pick<WorkbenchTaskSliceController, "start" | "stopRun" | "resolve">;
  vis: Pick<import("../vis/WorkbenchVisController").default, "setControl" | "endById">;
  /** Same-folder subagent relationships, for the user taking a promoted child back; a stop halts the stopped thread's subagents. */
  subagents: Pick<import("../subagents/WorkbenchSubagentFeature").default, "takeBack" | "haltChildren" | "promoteForUser">;
  /** Skills the thread's messages can activate; claimed activations are checked against them. */
  readSkills(threadId: string): Promise<readonly WorkbenchSkillSummary[]>;
  log: ProcessLogPort;
}

type ActionTarget = Awaited<ReturnType<WorkbenchThreadActionController["target"]>>;

function stateTarget({ identity, harness }: ActionTarget) {
  return { projectId: identity.projectId, identity: { harness, threadId: identity.threadId } };
}

/** Agent messages and reaction-only answers follow the thread into its next input; the user never has to resend them. */
function isAgentCarriedInput(input: Parameters<typeof readWorkbenchAgentMessageInput>[0]) {
  return Boolean(readWorkbenchAgentMessageInput(input)) || isWorkbenchQuietAnswerInput(input);
}

/** A history read reports its turns only when it covered just those turns. */
function historyScope({ scopedTurnIds }: { scopedTurnIds?: readonly string[] }) {
  return scopedTurnIds ? { turnIds: [...scopedTurnIds] } : {};
}

type Actions = {
  [Method in keyof WorkbenchThreadActionMap]: (
    input: WorkbenchThreadActionMap[Method]["params"],
    connectionId?: string,
  ) => Promise<WorkbenchThreadActionMap[Method]["result"]>;
};

export default class WorkbenchThreadActionController {
  constructor(private readonly owners: WorkbenchThreadActionOwners) {}

  async materialize(threadId: string, turnIds: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    for (const turnId of turnIds) {
      await this.owners.reconciliation.reconcile({
        threadId, target: { mode: "exact", turnId }, refresh: false,
      }, signal);
    }
  }

  private providerKey(harness: WorkbenchHarness) {
    const key = installedProviderKeys.find(candidate => candidate === harness);
    if (!key) throw new Error(`Provider ${harness} is not installed.`);
    return key;
  }

  private provider(harness: WorkbenchHarness) {
    return this.owners.providers.get(this.providerKey(harness));
  }

  private async target(reference: string) {
    const identity = await this.owners.identities.resolve({ threadId: ThreadReferenceSchema.parse(reference) });
    if (!identity) {
      const threadId = reference.replace(/\p{Cc}/gu, "?").slice(0, 160);
      throw new Error(`The requested thread has no durable Workbench identity. threadId=${threadId}`);
    }
    const binding = identity.bindings[0];
    if (!binding) throw new Error("The requested thread has no provider binding.");
    return { identity, harness: binding.harness, provider: this.provider(binding.harness) };
  }

  private readonly actions: Actions = {
    "questionnaires/pending/read": async () => {
      const providerPending = (await Promise.all(installedProviderKeys.map(
        key => this.owners.providers.get(key).interactions?.pending() ?? [],
      ))).flat();
      const data: WorkbenchPendingUserInputRequest[] = [...this.owners.state.listPendingQuestionnaires()];
      for (const request of [...this.owners.approvals.list(), ...providerPending]) {
        if (!data.some(candidate =>
          candidate.harness === request.harness
          && candidate.threadId === request.threadId
          && candidate.requestKey === request.requestKey)) {
          data.push(request);
        }
      }
      return { data };
    },
    "thread/questionnaires/read": async input => {
      const history = await this.owners.transcripts.history(input.threadId, input.turnIds);
      return { data: history.questionnaireEntries, ...historyScope(history) };
    },
    "thread/steers/read": async input => {
      const history = await this.owners.transcripts.history(input.threadId, input.turnIds);
      return { data: history.steerEntries, ...historyScope(history) };
    },
    "thread/browse/read": async input => {
      const history = await this.owners.transcripts.history(input.threadId, input.turnIds);
      return { data: history.browseResultEntries, ...historyScope(history) };
    },
    "thread/approvals/read": async input => {
      const history = await this.owners.transcripts.history(input.threadId, input.turnIds);
      return { data: history.approvalEntries, ...historyScope(history) };
    },
    "thread/git-commits/read": async input => ({
      data: await this.owners.state.readGitCommitDetails(WorkbenchThreadIdSchema.parse(input.threadId), input.commits),
    }),
    "thread/git-commit-refs/read": async input => ({
      data: await this.owners.state.readGitCommitRefs(WorkbenchThreadIdSchema.parse(input.threadId)),
    }),
    "thread/create": input => this.create(input),
    "thread/message/submit": input => this.message(input),
    "thread/metadata/read": async input => {
      const target = await this.target(input.threadId);
      return this.withAutoCompactStatus(await target.provider.threads.read(target.identity.threadId));
    },
    "thread/page/read": async input => {
      const page = await this.owners.transcripts.readPage(input);
      return { ...page, thread: await this.withAutoCompactStatus(page.thread) };
    },
    "thread/reconcile": async input => {
      return this.owners.reconciliation.reconcile(input);
    },
    "thread/title/set": async (input, connectionId) => {
      const target = await this.target(input.threadId);
      if (!connectionId) throw new Error("Thread title changes require the observing connection.");
      const response = await this.owners.state.handleRequest(connectionId, {
        method: "workbench/thread-state/title/set",
        projectId: target.identity.projectId,
        identity: { harness: target.harness, threadId: target.identity.threadId },
        title: input.title,
      });
      if (response.error) throw new Error(response.error.message);
      return { ok: true };
    },
    "thread/compact": async (input, connectionId) => {
      const target = await this.target(input.threadId);
      // Compaction opens before the questionnaire's turn is interrupted, so nothing sent from now on reaches that turn.
      await this.owners.compaction.compact(target.identity.threadId, target.provider, {
        prepare: () => this.holdWaitingQuestionnaire(target, connectionId ?? ""),
      });
      return { ok: true };
    },
    "thread/provider/delete": async input => {
      const target = await this.target(input.threadId);
      if (target.identity.bindings.some(binding => binding.harness !== target.harness)) {
        throw new Error("Provider deletion requires one unambiguous provider.");
      }
      if (!target.provider.threads.delete) throw new Error("This provider does not support deleting its threads.");
      await target.provider.threads.delete(target.identity.threadId);
      return { ok: true };
    },
    "thread/stop": (input, connectionId) => this.stop(input, connectionId),
    "thread/interrupt": async (input, connectionId) => {
      await this.holdQuestionnaire(await this.target(input.threadId), input.requestKey, connectionId ?? "");
      return { ok: true };
    },
    "thread/goal/set": async input => ({ goal: await this.owners.goals.set(input.threadId, input.objective) }),
    "thread/goal/clear": async input => {
      await this.owners.goals.clear(input.threadId);
      return { ok: true };
    },
    "thread/todo/add": async input => ({ todo: await this.owners.todos.add(input.threadId, input.text, input.required) }),
    "thread/todo/remove": async input => {
      await this.owners.todos.remove(input.threadId, [input.id]);
      return { ok: true };
    },
    "thread/todo/required/set": async input => {
      await this.owners.todos.setRequired(input.threadId, input.id, input.required);
      return { ok: true };
    },
    "thread/todo/text/set": async input => {
      await this.owners.todos.setText(input.threadId, input.id, input.text);
      return { ok: true };
    },
    "thread/feedback/addressed/detach": async input => {
      await this.owners.addressedFeedback.detach(input.threadId, input.reports);
      return { ok: true };
    },
    "thread/task-slice/start": async input => {
      await this.owners.taskSlices.start(input.threadId, input.sliceId, { profileId: input.profileId, brief: input.brief });
      return { ok: true };
    },
    "thread/task-slice/stop-run": async input => {
      await this.owners.taskSlices.stopRun(input.threadId, input.sliceId);
      return { ok: true };
    },
    "thread/task-slice/resolve": async input => {
      await this.owners.taskSlices.resolve(input.threadId, input.sliceId, input.outcome);
      return { ok: true };
    },
    "thread/vis/end": input => this.endVis(input.threadId, input.sessionId),
    "thread/vis/control": async input => {
      await this.owners.vis.setControl(input.threadId, input.sessionId, input.controlId, input.value);
      return { ok: true };
    },
    "thread/skills/extensions": input => this.owners.components.extensions(input.threadId),
    "thread/components/results": async input => ({ results: await this.owners.components.results(input.threadId, input.names) }),
    "thread/components/images": async input => ({ images: await this.owners.components.images(input.threadId, input.sources) }),
    "thread/components/keep": async input => {
      await this.owners.components.keep(input.threadId, input.target, input.tree);
      return { ok: true };
    },
    "thread/components/kept": async input => ({ tree: await this.owners.components.kept(input.threadId, input.target) }),
    "thread/skills/read": async input => ({ skills: await this.owners.skills.read(input.threadId) }),
    "thread/skills/deactivate": async input => ({ skills: await this.owners.skills.deactivate(input.threadId, input.path) }),
    "thread/steer/resend": input => this.resendSteer(input),
    "thread/steer/dismiss": input => this.dismissSteer(input),
    "thread/call/stop": input => this.stopCall(input),
    "thread/shell/start": input => this.startShellNow(input),
    "thread/waits/interrupt": input => this.interruptWaits(input),
    "thread/subagent/take-back": input => this.takeBackSubagent(input),
    "thread/subagent/promote": async ({ threadId }) => {
      const { identity } = await this.target(threadId);
      await this.owners.subagents.promoteForUser(identity.projectId, identity.threadId);
      return { ok: true as const };
    },
  };

  async handle<Method extends keyof WorkbenchThreadActionMap>(method: Method, params: object, connectionId?: string) {
    const input = workbenchThreadActions[method].params.parse(params) as WorkbenchThreadActionMap[Method]["params"];
    return this.actions[method](input, connectionId);
  }

  async createForLaunch(input: WorkbenchThreadCreate, launchId: string,
    location: WorkbenchThreadLaunchLocation) {
    return this.create(input, launchId, location);
  }

  private async create(input: WorkbenchThreadCreate, launchId?: string,
    location?: WorkbenchThreadLaunchLocation) {
    let prepared: {
      project: Awaited<ReturnType<WorkbenchProjectCatalogController["resolveProjectById"]>>;
      captured: Awaited<ReturnType<WorkbenchThreadStateFeature["captureCreationProfileForProject"]>>;
      provider: ReturnType<WorkbenchThreadActionController["provider"]>;
    };
    try {
      const project = await this.owners.projects.resolveProjectById(input.projectId);
      const captured = await this.owners.profiles.captureCreationProfileForProject(undefined, project, input.profile);
      if (location && (project.rootPath !== location.rootPath || captured.cwd !== location.rootPath
        || project.roots.length !== location.roots.length
        || project.roots.some((root, index) => root.rootPath !== location.roots[index]))) {
        throw new Error("Captured launch location changed before provider creation.");
      }
      prepared = { project, captured, provider: this.provider(captured.selection.settings.harness) };
    } catch (error) {
      if (!launchId) throw error;
      throw new WorkbenchThreadCreationNotDispatchedError(
        error instanceof Error ? error.message : "Thread creation could not be prepared.", { cause: error });
    }
    const { project, captured, provider } = prepared;
    // The prefix builds from creation's workflows, so a sender that names none gets its kind's default here, not at first message.
    const workflowIds = input.context?.workflowIds
      ?? defaultThreadInstructionSelection(project.kind === "daemon" ? "daemon" : "thread").workflowIds;
    return provider.threads.create({
      cwd: location?.rootPath ?? captured.cwd, profile: captured.selection,
      context: { ...input.context, workflowIds },
      projectLocation: { id: project.id, rootPath: project.rootPath, ...(launchId ? { launchId } : {}) },
      projectRoots: location?.roots ?? project.roots.map(root => root.rootPath),
      additionalWritableRoots: input.additionalWritableRoots,
    });
  }

  private async message(input: WorkbenchThreadMessage): Promise<WorkbenchThreadMessageSubmitResult> {
    return await withSlowPhaseLog({ source: "THREAD", subject: `${input.threadId} message submit`, log: this.owners.log },
      mark => this.submitMessage(input, mark));
  }

  /**
   * A thread with history holds the message the moment it arrives, answers its sender, and routes it after every earlier
   * admission; a thread's first message (a launch) has nowhere to hold it, so it routes before answering.
   */
  private async submitMessage(input: WorkbenchThreadMessage, mark: (phase: string) => void): Promise<WorkbenchThreadMessageSubmitResult> {
    const { identity } = await this.target(input.threadId);
    mark("identity");
    const threadId = identity.threadId;
    const message: QueuedThreadMessage = {
      clientMessageId: input.clientMessageId,
      input: input.input,
      intent: input.intent === "newTurn" ? "newTurn" : "continue",
      ...(input.context ? { context: input.context } : {}),
      heldForAnswer: "steer",
    };
    const route = (routed: QueuedThreadMessage, expectAutoCompact?: boolean) => this.routeMessage(threadId, routed, {
      ...(input.skipAutoCompact ? { skipAutoCompact: true } : {}),
      ...(expectAutoCompact !== undefined ? { expectAutoCompact } : {}),
      mark,
    });
    const turn = (await this.owners.transcript.read({ threadId, turnLimit: 1 }))?.turns.at(-1);
    mark("turn");
    if (!turn) return await route(message, input.expectAutoCompact);
    if (isWorkbenchBareResumeInput(input.input) && await this.selectedProviderUsageLimited(identity)) {
      throw new Error("This thread's provider is still usage limited. Switch provider to resume now, or wait for its reset.");
    }
    // Decided on arrival, since the held message routes without asking; a cause found only later compacts with it waiting.
    if (!input.skipAutoCompact && input.expectAutoCompact === false
      && !await this.owners.questionnaireSteers.awaitsAnswer(threadId) && await this.owners.autoCompact.bounceCause(threadId)) {
      return { kind: "autoCompactDue" };
    }
    await this.owners.admissions.admit({
      threadId, turnId: WorkbenchTurnIdSchema.parse(turn.id), entryKey: heldSteerEntryKey("admission", input.clientMessageId),
      clientId: input.clientMessageId, input: heldSteerInput(input.input),
    }, async heldItemId => {
      const result = await route({ ...message, heldItemId });
      if ("warning" in result && result.warning) this.owners.log({ source: "THREAD", subject: `${threadId} message route`, status: "warning", detail: result.warning });
    });
    mark("admitted");
    return { kind: "queued" };
  }

  /**
   * Senders that track skills claim them; the claim must match what this daemon would activate. A held questionnaire whose
   * turn ended keeps the message as a virtual steer for the answer's continuation; otherwise the provider decides whether
   * it steers, and admission activates and records the skills the input names.
   */
  private async routeMessage(
    threadId: WorkbenchThreadId,
    message: QueuedThreadMessage,
    options: { skipAutoCompact?: boolean; expectAutoCompact?: boolean; mark: (phase: string) => void },
  ): Promise<WorkbenchThreadMessageSubmitResult> {
    const claimed = message.context?.activatedSkillPaths;
    if (claimed) {
      assertWorkbenchSkillActivations(claimed, message.input.flatMap(part => part.type === "text" ? [part.text] : []),
        await this.owners.readSkills(threadId));
      options.mark("skills");
    }
    if (await this.owners.questionnaireSteers.hold(threadId, message)) return { kind: "queued" };
    options.mark("questionnaire-hold");
    const result = await this.owners.autoCompact.submit(threadId, this.runningProvider(threadId), message, this.delivery(threadId), {
      ...options,
      beforeAdmission: async () => {
        const target = await this.target(threadId);
        if (!await this.selectedProviderUsageLimited(target.identity)) return null;
        await this.recordUsageLimitHold(target, message);
        return { kind: "queued" };
      },
    });
    options.mark("delivered");
    return result;
  }

  /** A background questionnaire's answer is a user steer whose text carries it: held, routed and delivered exactly as one. */
  async submitAnswer(threadId: WorkbenchThreadId, answer: Pick<QueuedThreadMessage, "clientMessageId" | "input" | "context">) {
    return await this.message({ threadId, intent: "continue", ...answer });
  }

  /** The current generation delivers a compaction queue a retiring generation could not. */
  async adoptCompactionQueue(threadId: WorkbenchThreadId, handoff: CompactionQueueHandoff) {
    const { identity } = await this.target(threadId);
    await this.owners.autoCompact.adopt(identity.threadId, this.runningProvider(identity.threadId), handoff, this.delivery(identity.threadId));
  }

  /**
   * An agent message to a compacting thread waits in its compaction queue, encoded as held agent messages are; false when nothing
   * compacts. A holding sender's message stays an agent hold if the compaction ends with a questionnaire awaiting its answer.
   */
  async queueAgentMessage(threadId: string, message: WorkbenchAgentMessage, holds: boolean) {
    const { identity } = await this.target(threadId);
    return await this.owners.autoCompact.queueBehindCompaction(identity.threadId, {
      clientMessageId: randomUUID(), intent: "continue", input: [createWorkbenchTextInput(createWorkbenchAgentMessageText(message))],
      ...(holds ? { heldForAnswer: "agentHold" as const } : {}),
    }, this.delivery(identity.threadId));
  }

  /**
   * Inside a finished compaction's admission: keep its marked messages for a questionnaire still awaiting its answer, user
   * messages as virtual steers and agent messages as agent holds; false when no questionnaire waits.
   */
  async holdForAnswer(threadId: WorkbenchThreadId, messages: readonly QueuedThreadMessage[]) {
    const target = await this.target(threadId);
    const entry = await this.owners.state.getCanonicalThreadEntry(target.identity.projectId, target.identity.threadId);
    if (!entry || entry.entryKind === "draft" || !entry.pendingQuestionnaire) return false;
    for (const message of messages) {
      if (message.heldForAnswer === "agentHold") await this.recordAgentHold(target, message.input);
      else await this.owners.questionnaireSteers.keep(target.identity.threadId, message);
    }
    return true;
  }

  /**
   * The provider running the thread at each call: a compaction inside the admission can move the thread to another provider, and
   * everything after it must reach the new one.
   */
  private runningProvider(threadId: string): { threads: Pick<ActionTarget["provider"]["threads"], "read" | "latestTurn" | "isTurnLive"> } {
    const threads = async () => (await this.target(threadId)).provider.threads;
    return {
      threads: {
        read: async (...args) => await (await threads()).read(...args),
        latestTurn: async (...args) => await (await threads()).latestTurn(...args),
        isTurnLive: async (...args) => await (await threads()).isTurnLive(...args),
      },
    };
  }

  /** Direct sends go through the running provider's own admission; queued deliveries reuse the admission their compaction holds. */
  private delivery(threadId: string): QueuedMessageDelivery {
    return async ({ heldItemId: _held, heldForAnswer: _kept, ...message }, options) => {
      const key = this.providerKey((await this.target(threadId)).harness);
      return options.admission
        ? await this.owners.providers.submitWithinAdmission(key, { ...message, threadId }, options.admission)
        : await this.owners.providers.get(key).threads.submit({
          ...message, threadId, ...(options.skipAutoCompact ? { skipAutoCompact: true } : {}),
        });
    };
  }

  private async withAutoCompactStatus<Thread extends ThreadPayload>(thread: Thread): Promise<Thread> {
    if (thread.isDraft) return thread;
    const autoCompactCause = await this.owners.autoCompact.observe({
      harness: thread.harness,
      threadId: thread.id,
    });
    return { ...thread, autoCompactCause };
  }

  /**
   * Stop on another's behalf (a parent agent, an ancestor's halt or the user recalling a task slice run): interrupt the live turn,
   * then mark stopped, dismissing the questionnaire that interruption retains, and halt the thread's subagents.
   */
  async stopThread(threadId: WorkbenchThreadId, cause: SubagentStopCause = "parentStopped") {
    const target = await this.target(threadId);
    await this.owners.continuations.cancel(target.identity.threadId);
    await this.owners.handoffs.stop(target.identity.threadId);
    const turn = await target.provider.threads.latestTurn(target.identity.threadId);
    if (turn?.status === "inProgress") await this.interruptThread(target);
    const entry = await this.owners.state.getCanonicalThreadEntry(target.identity.projectId, target.identity.threadId);
    const requestKey = entry && entry.entryKind !== "draft" ? entry.pendingQuestionnaire?.requestKey : undefined;
    await this.markStopped(target, requestKey, "", turn);
    await this.owners.questionnaireSteers.release(target.identity.threadId);
    await this.owners.subagents.haltChildren(target.identity.threadId, cause);
  }

  private async stop(input: WorkbenchThreadStop, connectionId?: string): Promise<{ ok: true }> {
    const target = await this.target(input.threadId);
    await this.owners.continuations.cancel(target.identity.threadId);
    await this.owners.handoffs.stop(target.identity.threadId);
    // Only names the turn a stop moment marks; the stop itself never waits on it.
    const turn = await target.provider.threads.latestTurn(target.identity.threadId).catch(() => null);
    await this.interruptThread(target);
    await this.markStopped(target, input.requestKey, connectionId ?? "", turn);
    // Stop dismissed the questionnaire, so steers waiting on its answer become undelivered.
    await this.owners.questionnaireSteers.release(target.identity.threadId);
    await this.owners.subagents.haltChildren(target.identity.threadId, "userStopped");
    return { ok: true };
  }

  private async interruptThread({ identity, provider }: ActionTarget) {
    await provider.threads.interrupt(identity.threadId);
    // A turn whose runtime died with an earlier daemon has nobody left to settle it.
    const turn = await provider.threads.latestTurn(identity.threadId);
    if (turn?.status === "inProgress") await this.owners.settlement.settleIfOrphaned(identity.threadId, turn.id);
  }

  /**
   * Mark stopped, dismissing the questionnaire the caller saw (or none); rejects if it changed. The turn the stop cut
   * short takes its ending as one of the thread's moments.
   */
  private async markStopped(
    target: ActionTarget, requestKey: string | undefined, connectionId: string, running: { id: string; status: string } | null | undefined,
  ) {
    await this.mutateState(connectionId, "dismissed", {
      method: "workbench/thread-state/stop", ...stateTarget(target), ...(requestKey ? { requestKey } : {}),
    });
    if (running?.status === "inProgress") await this.owners.transcript.recordThreadStop?.(target.identity.threadId, running.id);
  }

  /** A user-facing thread's waiting questionnaire is held before compacting; a managed subagent's stays its parent's to settle. */
  private async holdWaitingQuestionnaire(target: ActionTarget, connectionId: string) {
    const entry = await this.owners.state.getCanonicalThreadEntry(target.identity.projectId, target.identity.threadId);
    const requestKey = isWorkbenchFamilyRoot(entry) ? entry.pendingQuestionnaire?.requestKey : undefined;
    if (requestKey) await this.holdQuestionnaire(target, requestKey, connectionId);
  }

  /** Interrupt the questionnaire's turn, keeping the questionnaire waiting, for a snooze or a compaction. */
  private async holdQuestionnaire(target: ActionTarget, requestKey: string, connectionId: string) {
    await this.mutateState(connectionId, "held", {
      method: "workbench/thread-state/questionnaire/hold", ...stateTarget(target), requestKey,
    });
  }

  private async mutateState(connectionId: string, outcome: string, request: Parameters<WorkbenchThreadActionOwners["state"]["handleRequest"]>[1]) {
    const response = await this.owners.state.handleRequest(connectionId, request);
    if (response.error) throw new Error(response.error.message);
    if (typeof response.result === "object" && response.result !== null && "accepted" in response.result && !response.result.accepted) {
      throw new Error(`The pending questionnaire changed before it could be ${outcome}.`);
    }
  }

  /** Only an undelivered steer can be resent or dismissed; a pending one is still held for delivery. */
  private async undeliveredSteer({ threadId, itemId }: WorkbenchThreadSteerTarget, options: { includePendingUsageLimit?: boolean } = {}) {
    const { identity } = await this.target(threadId);
    const entry = (await this.owners.transcripts.heldSteers(identity.threadId))
      .find(candidate => candidate.itemId === itemId);
    if (!entry) throw new Error("The steer is no longer in this thread's history.");
    const pendingUsageLimit = options.includePendingUsageLimit && entry.status === "pending" && heldSteerOwner(entry) === "usageLimit";
    if (entry.status !== "failed" && entry.status !== "interrupted" && !pendingUsageLimit) {
      throw new Error("Only an undelivered steer can be resent or dismissed.");
    }
    return { identity, entry, itemId: WorkbenchItemIdSchema.parse(itemId) };
  }

  private async recordDismissed(steer: Awaited<ReturnType<WorkbenchThreadActionController["undeliveredSteer"]>>) {
    const now = Date.now();
    await this.owners.transcript.record([{
      kind: "steer",
      entry: {
        ...steer.entry, threadId: WorkbenchThreadIdSchema.parse(steer.entry.threadId),
        turnId: WorkbenchTurnIdSchema.parse(steer.entry.turnId), status: "dismissed", resolvedAt: now, error: null,
      },
      publicItemId: steer.itemId,
      observedAt: now,
    }], { source: "workbench" });
  }

  private async dismissSteer(input: WorkbenchThreadSteerTarget) {
    await this.recordDismissed(await this.undeliveredSteer(input));
    return { ok: true as const };
  }

  /** The user's force-end from a vis card becomes a Workbench item at that moment of the latest turn; the agent is not told. */
  private async endVis(threadId: string, sessionId: string) {
    const ended = await this.owners.vis.endById(threadId, sessionId);
    const { identity } = await this.target(threadId);
    const turn = (await this.owners.transcript.read({ threadId: identity.threadId, turnLimit: 1 }))?.turns.at(-1);
    if (!turn) throw new Error("The vis session ended, but its thread has no turn to show that in.");
    await this.owners.transcript.record([{
      kind: "item",
      threadId: identity.threadId,
      turnId: WorkbenchTurnIdSchema.parse(turn.id),
      item: { type: "visEnd", id: randomUUID(), sessionId: ended.sessionId, path: ended.path },
      lifecycle: "completed",
      observedAt: Date.now(),
    }], { source: "workbench" });
    return { ok: true as const };
  }

  /** A running shell or call sits in the latest turn; Codex names its own items, reached only through their source aliases. */
  private async runningItemReferences({ threadId, itemId }: WorkbenchThreadRunningItemTarget) {
    const { identity } = await this.target(threadId);
    const snapshot = await this.owners.transcript.read({ threadId: identity.threadId, turnLimit: 1 });
    const references = [itemId, ...(snapshot?.rows.itemSourceAliases ?? [])
      .filter(alias => alias.item_identity_id === itemId)
      .map(alias => alias.reference)];
    return { threadId: identity.threadId, references };
  }

  private async stopCall(target: WorkbenchThreadRunningItemTarget) {
    const { threadId, references } = await this.runningItemReferences(target);
    if (!this.owners.shells.stopCall(threadId, references)) throw new Error("This is no longer running.");
    return { ok: true as const };
  }

  private async startShellNow(target: WorkbenchThreadRunningItemTarget) {
    const { threadId, references } = await this.runningItemReferences(target);
    if (!this.owners.shells.startShellNow(threadId, references)) throw new Error("This command is no longer queued.");
    return { ok: true as const };
  }

  /** A user steer's wait cut; a running shell can defer it, so nothing interrupted yet is no failure. */
  private async interruptWaits({ threadId }: WorkbenchThreadTarget) {
    const { identity } = await this.target(threadId);
    this.owners.shells.interruptForSteer(identity.threadId);
    return { ok: true as const };
  }

  /** Only a child this thread's own completed promote item names may be taken back, so the item is the proof. */
  private async takeBackSubagent({ threadId, turnId, itemId, childThreadId }: WorkbenchThreadPromotedChildTarget) {
    const { identity } = await this.target(threadId);
    const item = await this.owners.transcripts.readItem(identity.threadId, turnId, itemId);
    if (!item) throw new Error("This promotion is no longer in stored history.");
    const child = findPromotedChild(item, childThreadId);
    if (!child) throw new Error("This card didn't promote that thread.");
    const project = await this.owners.projects.resolveProjectById(identity.projectId);
    await this.owners.subagents.takeBack({
      cwd: project.rootPath, name: child.name, parentThreadId: identity.threadId,
      childThreadId: WorkbenchThreadIdSchema.parse(childThreadId), projectId: identity.projectId,
    });
    return { ok: true as const };
  }

  /** Submit the held input afresh (an answer as an answer), then retire the undelivered copy it replaces. */
  private async resendSteer(input: WorkbenchThreadSteerTarget): Promise<WorkbenchThreadMessageSubmitResult> {
    const steer = await this.undeliveredSteer(input);
    if (isQuestionnaireAnswerHold(steer.entry)) {
      const answered = await this.owners.questionnaireAnswers.resendAnswer({
        projectId: steer.identity.projectId, threadId: steer.identity.threadId, hold: steer.entry,
      });
      if (!answered.ok) return { kind: "autoCompactDue" };
      await this.recordDismissed(steer);
      return { kind: "queued" };
    }
    const result = await this.message({
      threadId: steer.identity.threadId, clientMessageId: randomUUID(), intent: "continue",
      input: WorkbenchUserInputSchema.array().parse(steer.entry.input),
    });
    await this.recordDismissed(steer);
    return result;
  }

  /** What the user sent that this turn never delivered, oldest first: auto resume sends it instead of leaving it behind. */
  async undeliveredUserSteers(threadId: string, turnId: string) {
    const { identity } = await this.target(threadId);
    return (await this.owners.transcripts.heldSteers(identity.threadId))
      .filter(entry => entry.itemId && !isAgentCarriedInput(entry.input) && !isQuestionnaireAnswerHold(entry)
        && (((entry.status === "failed" || entry.status === "interrupted") && entry.turnId === turnId)
          || (entry.status === "pending" && heldSteerOwner(entry) === "usageLimit")))
      .sort((left, right) => left.attemptedAt - right.attemptedAt || (left.dispatchSequence ?? 0) - (right.dispatchSequence ?? 0))
      .map(entry => ({ itemId: entry.itemId!, input: WorkbenchUserInputSchema.array().parse(entry.input) }));
  }

  /** The resume carrying these steers was accepted, so their resend and dismiss controls go. */
  async retireUserSteers(threadId: string, itemIds: readonly string[]) {
    for (const itemId of itemIds) {
      await this.recordDismissed(await this.undeliveredSteer({ threadId, itemId }, { includePendingUsageLimit: true }));
    }
  }

  /**
   * Agents cannot press resend, so their undelivered and held messages follow the thread into its next input, oldest first.
   * Input Workbench admits carries them through `withHeldAgentMessages`; a turn started otherwise, such as by another agent's
   * message, receives them here as steers. They steer only a turn that is still running; one that already ended leaves them
   * waiting for the next turn, so a thread waiting on its user is not woken. User steers keep their resend/dismiss controls.
   * Delivery runs in the thread's admission, like the input that carries them, so each message is sent once.
   */
  async resendUndeliveredAgentMessages(threadId: string, turnId: string) {
    const target = await this.target(threadId);
    await this.owners.admission.run(target.identity.threadId, ticket => this.redeliverAgentMessages(target, turnId, ticket));
  }

  /**
   * Inside the thread's admission: the input opens with its stranded agent messages, so the agent reads them before acting on it,
   * and a bare resume gives way to them. Their copies retire once `admit` reports the input delivered; otherwise they stay held.
   */
  async withHeldAgentMessages<T>(
    threadId: string,
    input: WorkbenchUserInput[],
    admit: (input: WorkbenchUserInput[]) => Promise<{ result: T; delivered: boolean }>,
  ): Promise<T> {
    const { identity } = await this.target(threadId);
    const stranded = await this.strandedAgentMessages(identity.threadId);
    if (!stranded.length) return (await admit(input)).result;
    const held = stranded.flatMap(entry => WorkbenchUserInputSchema.array().parse(entry.input));
    const { result, delivered } = await admit(isWorkbenchBareResumeInput(input) ? held : [...held, ...input]);
    if (delivered) {
      for (const entry of stranded) await this.recordDismissed({ identity, entry, itemId: WorkbenchItemIdSchema.parse(entry.itemId) });
    }
    return result;
  }

  /**
   * Whether the user stopped this sidebar thread or forwarded subagent and nothing resumed it yet. A live turn means it resumed even
   * if the stopped lifecycle has not caught up, so a message admitted right behind a resume still steers it. Managed subagents wake
   * when messaged.
   */
  async awaitsResume(threadId: string) {
    const { identity, provider } = await this.target(threadId);
    const entry = await this.owners.state.getCanonicalThreadEntry(identity.projectId, identity.threadId);
    if (!entry || entry.entryKind === "draft" || isManagedSubagent(entry) || entry.lifecycle.kind !== "stopped") return false;
    const turn = await provider.threads.latestTurn(identity.threadId);
    return !turn || !await provider.threads.isTurnLive(identity.threadId, turn.id);
  }

  /** Whether the provider the thread's selection names waits out a stated usage-limit reset; selecting another provider escapes it. */
  async usageLimited(threadId: string) {
    const { identity } = await this.target(threadId);
    return await this.selectedProviderUsageLimited(identity);
  }

  private async selectedProviderUsageLimited({ projectId, threadId }: ActionTarget["identity"]) {
    const limited = await this.owners.usageLimits.limitedProvider(threadId);
    if (limited === null) return false;
    const entry = await this.owners.state.getCanonicalThreadEntry(projectId, threadId);
    return entry !== null && entry.entryKind !== "draft" && (entry.profile?.settings.harness ?? entry.provider) === limited;
  }

  /**
   * Once the selected provider is no longer limited, the next admitted input opens with pending usage-limit holds oldest first,
   * a bare resume giving way to them; they retire only after `admit` accepts the input.
   */
  async withHeldUsageLimitSteers<T>(
    threadId: string,
    input: WorkbenchUserInput[],
    admit: (input: WorkbenchUserInput[]) => Promise<T>,
  ): Promise<T> {
    const { identity } = await this.target(threadId);
    if (await this.selectedProviderUsageLimited(identity)) return await admit(input);
    const held = (await this.owners.transcripts.heldSteers(identity.threadId))
      .filter(entry => entry.status === "pending" && heldSteerOwner(entry) === "usageLimit" && entry.itemId
        && !isAgentCarriedInput(entry.input) && !isQuestionnaireAnswerHold(entry))
      .sort((left, right) => left.attemptedAt - right.attemptedAt || (left.dispatchSequence ?? 0) - (right.dispatchSequence ?? 0));
    if (!held.length) return await admit(input);
    const carried = held.flatMap(entry => WorkbenchUserInputSchema.array().parse(entry.input));
    const result = await admit(isWorkbenchBareResumeInput(input) ? carried : [...carried, ...input]);
    for (const entry of held) {
      await this.recordDismissed({ identity, entry, itemId: WorkbenchItemIdSchema.parse(entry.itemId) });
    }
    return result;
  }

  /**
   * Keep an agent message for the user's next running turn instead of compacting their thread: it shows pending at the
   * thread's tail, and finished work asks for the user's attention. Runs inside the thread's admission, so a turn the
   * user starts next always finds it.
   */
  async holdAgentMessage(threadId: string, message: WorkbenchAgentMessage) {
    await this.recordAgentHold(await this.target(threadId), [createWorkbenchTextInput(createWorkbenchAgentMessageText(message))]);
  }

  /**
   * A reaction-only answer is a user steer whose text carries it, admitted and held exactly as one, that leaves the agent's waits
   * alone. It only ever steers: with no running turn its hold becomes a reaction hold opening the thread's next input, never starting
   * a turn or asking for the user's attention; the composer offers resume meanwhile.
   */
  async queueQuietAnswer(threadId: WorkbenchThreadId, clientMessageId: string, input: WorkbenchUserInput[]) {
    const { identity } = await this.target(threadId);
    const turn = (await this.owners.transcript.read({ threadId: identity.threadId, turnLimit: 1 }))?.turns.at(-1);
    if (!turn) throw new Error("The thread has no turn to hold this reaction on.");
    await this.owners.admissions.admit({
      threadId: identity.threadId, turnId: WorkbenchTurnIdSchema.parse(turn.id), entryKey: heldSteerEntryKey("admission", clientMessageId),
      clientId: clientMessageId, input: heldSteerInput(input),
    }, async heldItemId => {
      const target = await this.target(identity.threadId);
      await this.owners.admission.run(identity.threadId, async ticket => {
        const latest = await target.provider.threads.latestTurn(identity.threadId);
        if (latest && await target.provider.threads.isTurnLive(identity.threadId, latest.id)) {
          await this.owners.providers.submitWithinAdmission(this.providerKey(target.harness), {
            threadId: identity.threadId, clientMessageId, intent: "steer", expectedTurnId: latest.id, input,
          }, ticket);
        } else {
          await this.recordHold(target, "reactionHold", input, { publicItemId: heldItemId });
        }
      });
    });
  }

  /**
   * A Browse screenshot only steers the turn its command ran in, through the thread's running provider inside its admission. A
   * turn that ended or was superseded meanwhile gets nothing: the screenshot never starts a turn or holds for a later one.
   */
  async deliverScreenshot(threadId: string, screenshot: { turnId: string; imageUrl: string; hidden?: boolean }): Promise<WorkbenchScreenshotOutcome> {
    const { identity, harness, provider } = await this.target(threadId);
    return await this.owners.admission.run(identity.threadId, async () => {
      const latest = await provider.threads.latestTurn(identity.threadId);
      if (latest?.id !== screenshot.turnId || !await provider.threads.isTurnLive(identity.threadId, latest.id)) return { kind: "turnEnded" };
      if (!provider.browse) throw new Error(`Provider ${harness} cannot deliver Browse screenshots.`);
      return await provider.browse.screenshot({ ...screenshot, threadId: identity.threadId });
    });
  }

  private async recordAgentHold(target: ActionTarget, input: QueuedThreadMessage["input"]) {
    await this.recordHold(target, "agentHold", input);
    await this.owners.state.reportAgentMessageHeld(target.identity.projectId, target.identity.threadId);
  }

  /** A reaction or usage-limit hold adopts the admission hold it was received as, so one bubble stays pending. */
  private async recordHold(
    { identity }: ActionTarget, owner: "agentHold" | "reactionHold" | "usageLimit", input: QueuedThreadMessage["input"],
    options: { publicItemId?: WorkbenchItemId; clientUserMessageId?: string | null; dispatchSequence?: number | null } = {},
  ) {
    const turn = (await this.owners.transcript.read({ threadId: identity.threadId, turnLimit: 1 }))?.turns.at(-1);
    if (!turn) throw new Error("The thread has no turn to hold this message on.");
    const turnId = WorkbenchTurnIdSchema.parse(turn.id);
    const now = Date.now();
    await this.owners.transcript.record([{
      kind: "steer",
      entry: {
        threadId: identity.threadId, turnId,
        entryKey: heldSteerEntryKey(owner, options.clientUserMessageId ?? randomUUID()), input: heldSteerInput(input),
        status: "pending", attemptedAt: now, resolvedAt: null, requestId: null, canonicalItemId: null,
        clientUserMessageId: options.clientUserMessageId ?? null, dispatchSequence: options.dispatchSequence ?? null, error: null,
      },
      ...(options.publicItemId ? { publicItemId: options.publicItemId } : {}),
      observedAt: now,
    }], { source: "workbench" });
    return turnId;
  }

  private async recordUsageLimitHold(target: ActionTarget, message: QueuedThreadMessage) {
    const pending = (await this.owners.transcripts.heldSteers(target.identity.threadId))
      .filter(entry => entry.status === "pending" && heldSteerOwner(entry) === "usageLimit").length;
    await this.recordHold(target, "usageLimit", message.input, {
      ...(message.heldItemId ? { publicItemId: message.heldItemId } : {}),
      clientUserMessageId: message.clientMessageId,
      dispatchSequence: pending,
    });
  }

  /** Undelivered agent messages and reactions, and their holds, oldest first. */
  private async strandedAgentMessages(threadId: WorkbenchThreadId) {
    return (await this.owners.transcripts.heldSteers(threadId))
      .filter(entry => (entry.status === "failed" || entry.status === "interrupted"
          || (entry.status === "pending" && (heldSteerOwner(entry) === "agentHold" || heldSteerOwner(entry) === "reactionHold")))
        && entry.itemId && isAgentCarriedInput(entry.input))
      .sort((left, right) => left.attemptedAt - right.attemptedAt);
  }

  private async redeliverAgentMessages({ identity, harness, provider }: ActionTarget, turnId: string, ticket: WorkbenchThreadAdmissionTicket) {
    const stranded = await this.strandedAgentMessages(identity.threadId);
    if (!stranded.length || !await provider.threads.isTurnLive(identity.threadId, turnId)) return;
    for (const entry of stranded) {
      await this.owners.providers.submitWithinAdmission(this.providerKey(harness), {
        threadId: identity.threadId, clientMessageId: randomUUID(), intent: "steer", expectedTurnId: turnId,
        input: WorkbenchUserInputSchema.array().parse(entry.input),
      }, ticket);
      await this.recordDismissed({ identity, entry, itemId: WorkbenchItemIdSchema.parse(entry.itemId) });
    }
  }
}
