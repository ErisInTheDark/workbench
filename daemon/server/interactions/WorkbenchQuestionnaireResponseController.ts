/*
 * Exports:
 * - WorkbenchQuestionnaireResponseStatePort: atomic durable questionnaire settlement boundary.
 * - WorkbenchQuestionnaireResponseControllerOptions: approval owner, questionnaire waiter, harness, virtual-steer, admission, durable-state,
 *   background questionnaire, answer, quiet answer steer and todo ports.
 * - default WorkbenchQuestionnaireResponseController: submit a background questionnaire's answer as the user's own steer naming its
 *   questionnaire and where it was asked, removing it once held (the steer is its transcript record); typed words wake the thread,
 *   reaction picks alone queue without starting a turn; set one aside unanswered (dismissed or as a thread todo) with a quiet notice; admit a durable questionnaire's answer as a hold before routing (or bounce a
 *   badge-less one on any compaction cause due on arrival), resend a failed one, and route one answer to its live approval, or once any running compaction settled, to
 *   live delivery or managed continuation (carrying virtual steers), recording skills it activates; a continuation bounced for due
 *   compaction leaves the questionnaire pending.
 */
import { logProcess } from "workbench-shared/process/process-log";
import type {
  WorkbenchQuestionnaireRespondRequest,
  WorkbenchQuestionnaireRespondResult,
} from "workbench-shared/workbench/daemon/workbench-daemon-requests";
import type { WorkbenchQuestionnaireSetAsideRequest } from "workbench-shared/workbench/daemon/requests/thread-requests";
import {
  ProjectIdSchema,
  WorkbenchTurnIdSchema,
  WorkbenchThreadIdSchema,
  type WorkbenchThreadId,
  type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";
import type {
  WorkbenchBackgroundQuestionnaire,
  WorkbenchDurableQuestionnaire,
  WorkbenchQuestionnaireHistoryEntryState,
  WorkbenchThreadLifecycle,
} from "workbench-shared/workbench/thread/thread-state";
import {
  createWorkbenchQuestionnaireResponseInput, isWorkbenchQuietAnswerInput,
} from "workbench-shared/workbench/thread/thread-recovery-message";
import { createDelegatedInputText, type ThreadDelegate } from "workbench-shared/workbench/thread/thread-delegation";
import {
  isWorkbenchMcpQuestionnaireRequestKey, questionnaireAttachmentsClientId,
} from "workbench-shared/workbench/thread/thread-questionnaire-identity";
import type { WorkbenchHarness, WorkbenchSkillSummary, WorkbenchUserInputRequest, WorkbenchUserInputResponse } from "workbench-shared/types";
import { collectActivatedSkillPaths } from "workbench-shared/workbench/thread/thread-skill-state";
import { assertWorkbenchSkillActivations } from "workbench-shared/workbench/thread/thread-skill-mentions";
import { joinUserInputs } from "workbench-shared/workbench/thread/user-input-join";
import type WorkbenchQuestionnaireSteerController from "./WorkbenchQuestionnaireSteerController";
import type WorkbenchApprovalController from "./WorkbenchApprovalController";
import type WorkbenchHarnessController from "../providers/WorkbenchHarnessController";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { AutoCompactDueError } from "../turn/WorkbenchThreadAutoCompactController";
import { heldSteerInput, type QueuedThreadMessage } from "../turn/WorkbenchThreadCompactionController";
import type WorkbenchThreadBackgroundQuestionnaireController from "../thread/WorkbenchThreadBackgroundQuestionnaireController";
import type WorkbenchInputAdmissionController from "../thread/WorkbenchInputAdmissionController";
import withSlowPhaseLog from "../lib/slow-phase-log";
import { randomUUID } from "node:crypto";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import { WorkbenchUserInputSchema, type WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import type { ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import {
  createQuestionnaireAnswerHoldInput, heldSteerEntryKey, readQuestionnaireAnswerHoldInput,
} from "workbench-shared/workbench/thread/thread-held-steer-owners";

export interface WorkbenchQuestionnaireResponseStatePort {
  resolvePendingQuestionnaire<TDelivery>(
    input: {
      harness: WorkbenchHarness;
      insertAfterItemId?: string | null;
      insertAfterItemIndex?: number | null;
      projectId: ReturnType<typeof ProjectIdSchema.parse>;
      requestKey: string;
      resolvedAt: number;
      response: WorkbenchUserInputResponse;
      threadId: ReturnType<typeof WorkbenchThreadIdSchema.parse>;
      delegate?: ThreadDelegate;
    },
    deliver: (context: {
      lifecycle: WorkbenchThreadLifecycle;
      questionnaire: WorkbenchDurableQuestionnaire;
    }) => Promise<{
      delivery: TDelivery;
      insertAfterItemId: string | null;
      insertAfterItemIndex: number | null;
      turnId: WorkbenchTurnId;
    }>,
    /** Called as each settlement step finishes, for slow-answer logs. */
    mark?: (phase: string) => void,
  ): Promise<{ delivery: TDelivery; historyEntry: WorkbenchQuestionnaireHistoryEntryState } | null>;
}

export interface WorkbenchQuestionnaireResponseControllerOptions {
  approvals: Pick<WorkbenchApprovalController, "owns" | "list" | "respond">;
  harnesses: Pick<WorkbenchHarnessController, "resolveThreadIdentity">;
  providers: Pick<WorkbenchProviderDispatcher, "get">;
  resolveLatestTurn(input: {
    projectId: ReturnType<typeof ProjectIdSchema.parse>;
    threadId: ReturnType<typeof WorkbenchThreadIdSchema.parse>;
  }): Promise<WorkbenchTurnId | null>;
  state: WorkbenchQuestionnaireResponseStatePort;
  /** Virtual steers ride along with a continuation and retire once it is accepted. */
  questionnaireSteers: Pick<WorkbenchQuestionnaireSteerController, "deliverWith">;
  /** Skills the thread can activate; claimed answer activations are checked against them. */
  readSkills(threadId: WorkbenchThreadId): Promise<readonly WorkbenchSkillSummary[]>;
  /** Record skills an accepted answer activated; failure never undoes the answer. */
  recordSkillActivations?(threadId: string, paths: readonly string[]): Promise<void>;
  /** Durable answers become admission holds before any routing. */
  admissions: Pick<WorkbenchInputAdmissionController, "admit">;
  readHeldSteers(threadId: WorkbenchThreadId): Promise<readonly WorkbenchSteerHistoryEntry[]>;
  readPendingQuestionnaire(threadId: WorkbenchThreadId): Promise<WorkbenchDurableQuestionnaire | null>;
  /** The compaction cause due now that bounces a badge-less answer, published so the thread shows it. */
  autoCompactBounceCause(threadId: WorkbenchThreadId): Promise<ThreadAutoCompactCause | null>;
  /** Resolves once the thread's running compaction, if any, has settled. */
  compactionSettled(threadId: WorkbenchThreadId): Promise<void>;
  /** Questionnaires the agent asked without waiting; a resolved waited-on one leaves the list with its answer. */
  backgroundQuestionnaires: Pick<WorkbenchThreadBackgroundQuestionnaireController, "find" | "remove">;
  /** Submits an answer as the user's own steer: held at once, then a steer into a live turn, otherwise a new one. */
  submitAnswer(threadId: WorkbenchThreadId, answer: Pick<QueuedThreadMessage, "clientMessageId" | "input" | "context">): Promise<unknown>;
  /** Submits a reaction-only answer as the user's own steer that only ever steers: with no running turn it waits for the next input. */
  queueQuietAnswer(threadId: WorkbenchThreadId, clientMessageId: string, input: WorkbenchUserInput[]): Promise<void>;
  /** The command recalling a thread around one of its items. */
  recallCommand(threadId: WorkbenchThreadId, itemId: string): string;
  /** Adds a thread todo, for a questionnaire the user keeps for later. */
  addTodo(threadId: WorkbenchThreadId, text: string): Promise<unknown>;
}

/** Answers the user typed: those that are not one of their question's option labels. */
function freeTextAnswers(request: WorkbenchUserInputRequest, response: WorkbenchUserInputResponse) {
  return Object.entries(response.answers).flatMap(([questionId, { answers }]) => {
    const labels = new Set(request.questions.find(question => question.id === questionId)?.options?.map(option => option.label));
    return answers.filter(answer => !labels.has(answer));
  });
}

type QuestionnaireDelivery =
  | { route: "admitted"; warning?: string }
  | { route: "live"; warning?: string };
type ResolvedQuestionnaireRequest = WorkbenchQuestionnaireRespondRequest & { harness: WorkbenchHarness };

export default class WorkbenchQuestionnaireResponseController {
  constructor(private readonly options: WorkbenchQuestionnaireResponseControllerOptions) {}

  private provider(harness: WorkbenchHarness) {
    const key = installedProviderKeys.find(candidate => candidate === harness);
    if (!key) throw new Error("The questionnaire provider is unavailable.");
    return this.options.providers.get(key);
  }

  private interactions(harness: WorkbenchHarness) {
    const interactions = this.provider(harness).interactions;
    if (!interactions) throw new Error("This provider does not support interactive requests.");
    return interactions;
  }

  /**
   * A durable questionnaire's answer is admitted as a hold, shown in the thread at once, and routed after; live approvals and
   * provider-native requests answer directly. Slow answers log which phase held the sender.
   */
  async respond(request: WorkbenchQuestionnaireRespondRequest): Promise<WorkbenchQuestionnaireRespondResult> {
    return await withSlowPhaseLog({ source: "THREAD", subject: `${request.threadId} questionnaire respond` },
      mark => this.admit(request, mark));
  }

  /** Deliver one answer to its live waiter, provider or managed continuation, settling durable state once accepted. */
  async route(request: WorkbenchQuestionnaireRespondRequest): Promise<WorkbenchQuestionnaireRespondResult> {
    return await withSlowPhaseLog({ source: "THREAD", subject: `${request.threadId} questionnaire route` },
      mark => this.routeMarked(request, mark));
  }

  /**
   * The user sets an open background questionnaire aside unanswered. Its todo comes first and the quiet notice before removal, so a
   * failure at any step leaves the questionnaire open to try again. One the agent waits on is the thread's pending question instead.
   */
  async setAside(request: WorkbenchQuestionnaireSetAsideRequest) {
    const threadId = WorkbenchThreadIdSchema.parse(request.threadId);
    const background = await this.options.backgroundQuestionnaires.find(threadId, request.requestKey);
    if (!background) throw new Error("That questionnaire is no longer open.");
    if (background.waiting) throw new Error("The agent is waiting on that questionnaire; dismiss it from its page instead.");
    if (request.outcome === "todo") await this.options.addTodo(threadId, request.todo);
    await this.options.queueQuietAnswer(threadId, request.requestKey, createWorkbenchQuestionnaireResponseInput({ answers: {} }, {
      questionnaire: background.id, questions: background.request.questions, askedAfterItemId: background.askedAfterItemId,
      context: background.askedAfterItemId ? this.options.recallCommand(threadId, background.askedAfterItemId) : null,
      setAside: request.outcome,
    }));
    await this.options.backgroundQuestionnaires.remove(threadId, request.requestKey);
    return { ok: true as const };
  }

  /** Answer again with what a failed or interrupted answer hold carried. */
  async resendAnswer(input: { projectId: string; threadId: WorkbenchThreadId; hold: WorkbenchSteerHistoryEntry }) {
    const answer = readQuestionnaireAnswerHoldInput(input.hold.input);
    const requestKey = input.hold.clientUserMessageId;
    if (!answer || !requestKey) throw new Error("This answer can no longer be read back.");
    return await this.respond({
      projectId: input.projectId, threadId: input.threadId, requestKey, response: answer.response,
      ...(answer.supplementalInput.length ? { supplementalInput: WorkbenchUserInputSchema.array().parse(answer.supplementalInput) } : {}),
    });
  }

  private async admit(request: WorkbenchQuestionnaireRespondRequest, mark: (phase: string) => void): Promise<WorkbenchQuestionnaireRespondResult> {
    const threadId = WorkbenchThreadIdSchema.parse(request.threadId);
    const projectId = ProjectIdSchema.parse(request.projectId);
    const questionnaire = this.options.approvals.owns(threadId, request.requestKey) ? null
      : await this.options.readPendingQuestionnaire(threadId);
    const background = questionnaire?.requestKey === request.requestKey ? null
      : await this.options.backgroundQuestionnaires.find(threadId, request.requestKey);
    if (questionnaire?.requestKey !== request.requestKey && !background) return await this.routeMarked(request, mark);
    mark("pending");
    if ((await this.options.readHeldSteers(threadId)).some(entry => entry.status === "pending"
      && entry.clientUserMessageId === request.requestKey)) {
      throw new Error("This answer is already on its way.");
    }
    if (background) return await this.admitBackground(request, threadId, background, mark);
    if (!questionnaire) throw new Error("That questionnaire is no longer pending.");
    if (!request.skipAutoCompact && request.expectAutoCompact === false
      && !await this.canDeliverLive(request) && await this.options.autoCompactBounceCause(threadId)) {
      return { ok: false, reason: "autoCompactDue" };
    }
    const turnId = await this.resolveLiveTurn(projectId, threadId);
    mark("turn");
    // Routing never bounces: a compaction found due only now runs, with the answer waiting in the thread meanwhile.
    const { expectAutoCompact: _expected, ...routed } = request;
    await this.options.admissions.admit({
      threadId, turnId, entryKey: heldSteerEntryKey("answer", `${request.requestKey}:${randomUUID()}`), clientId: request.requestKey,
      input: createQuestionnaireAnswerHoldInput(questionnaire.request, request.response, heldSteerInput(request.supplementalInput ?? [])),
    }, async () => {
      const result = await this.route(routed);
      if (!result.ok) throw new Error("The answer could not be delivered.");
      if (result.warning) logProcess({ source: "THREAD", subject: `${threadId} questionnaire route`, status: "warning", detail: result.warning });
    });
    mark("admitted");
    return { ok: true, route: "admitted" };
  }

  /**
   * Nothing waits on a background questionnaire, so its answer is the user's own steer whose text carries it, naming its questionnaire
   * and where it was asked. Typed words make it an ordinary steer that wakes the thread; only reaction picks queue it quietly. The
   * questionnaire leaves once the steer is held; a failed steer resends as any steer does.
   */
  private async admitBackground(
    request: WorkbenchQuestionnaireRespondRequest, threadId: WorkbenchThreadId, background: WorkbenchBackgroundQuestionnaire,
    mark: (phase: string) => void,
  ): Promise<WorkbenchQuestionnaireRespondResult> {
    if (request.activatedSkillPaths) {
      assertWorkbenchSkillActivations(request.activatedSkillPaths, freeTextAnswers(background.request, request.response),
        await this.options.readSkills(threadId));
    }
    const activatedSkillPaths = Array.from(new Set(request.activatedSkillPaths?.map(path => path.trim()).filter(Boolean) ?? []));
    const input = joinUserInputs([
      createWorkbenchQuestionnaireResponseInput(request.response, {
        questionnaire: background.id, questions: background.request.questions, askedAfterItemId: background.askedAfterItemId,
        context: background.askedAfterItemId ? this.options.recallCommand(threadId, background.askedAfterItemId) : null,
      }),
      request.supplementalInput ?? [],
      // A delegated answer names its agent in the steer that carries it.
      request.delegate ? [{
        type: "text", text: createDelegatedInputText(`Answered questionnaire #${background.id}.`, request.delegate, "answer"), text_elements: [],
      }] : [],
    ]);
    if (isWorkbenchQuietAnswerInput(input)) {
      await this.options.queueQuietAnswer(threadId, request.requestKey, input);
    } else {
      await this.options.submitAnswer(threadId, {
        clientMessageId: request.requestKey, input, ...(activatedSkillPaths.length ? { context: { activatedSkillPaths } } : {}),
      });
    }
    mark("admitted");
    await this.options.backgroundQuestionnaires.remove(threadId, request.requestKey);
    return { ok: true, route: "admitted" };
  }

  private async canDeliverLive(request: WorkbenchQuestionnaireRespondRequest) {
    const identity = await this.options.harnesses.resolveThreadIdentity({
      threadId: WorkbenchThreadIdSchema.parse(request.threadId),
      projectId: ProjectIdSchema.parse(request.projectId),
    });
    const harness = identity?.bindings[0]?.harness;
    return identity && harness ? await this.interactions(harness).canDeliver(identity.threadId, request.requestKey) : false;
  }

  private async routeMarked(request: WorkbenchQuestionnaireRespondRequest, mark: (phase: string) => void): Promise<WorkbenchQuestionnaireRespondResult> {
    const identity = await this.options.harnesses.resolveThreadIdentity({
      threadId: WorkbenchThreadIdSchema.parse(request.threadId),
      projectId: ProjectIdSchema.parse(request.projectId),
    });
    mark("identity");
    const binding = identity?.bindings[0];
    if (!identity || !binding) throw new Error("The questionnaire thread has no provider binding.");
    const input = { ...request, harness: binding.harness, threadId: identity.threadId, projectId: identity.projectId };
    const workbenchMcp = isWorkbenchMcpQuestionnaireRequestKey(input.requestKey);

    const projectId = ProjectIdSchema.parse(input.projectId);
    const threadId = WorkbenchThreadIdSchema.parse(input.threadId);
    if (this.options.approvals.owns(threadId, input.requestKey)) {
      await this.checkSkillActivations(input, this.options.approvals.list()
        .find(candidate => candidate.threadId === threadId && candidate.requestKey === input.requestKey)?.request);
      await this.sendSupplementalInput(input, input.turnId ?? null);
      await this.options.approvals.respond({ threadId, requestKey: input.requestKey, response: input.response });
      return { ok: true, route: "live" };
    }
    const interactions = this.interactions(input.harness);
    // Compaction outranks the answer: it routes after the fresh session took over, so it never reaches the turn being compacted.
    await this.options.compactionSettled(threadId);
    mark("compaction");
    // A bounced continuation throws before resolution commits, so the questionnaire stays pending for the retry.
    const resolved = await this.options.state.resolvePendingQuestionnaire<QuestionnaireDelivery>({
      harness: input.harness,
      projectId,
      requestKey: input.requestKey,
      resolvedAt: Date.now(),
      response: input.response,
      threadId,
      ...input.delegate ? { delegate: input.delegate } : {},
    }, async ({ lifecycle, questionnaire }) => {
      await this.checkSkillActivations(input, questionnaire.request);
      mark("skills");
      const pendingInput = lifecycle.kind === "needsAttention"
        && lifecycle.reason === "pendingInput"
        && lifecycle.requestKey === input.requestKey;
      const liveLifecycle = pendingInput
        || lifecycle.kind === "completed"
        || (lifecycle.kind === "needsAttention" && lifecycle.reason === "agentBlocked");
      const live = liveLifecycle && await interactions.canDeliver(threadId, input.requestKey);
      mark("waiter");
      const settle = <TDelivery>(delivery: TDelivery, acceptedTurnId: WorkbenchTurnId) => ({
        delivery,
        insertAfterItemId: null,
        insertAfterItemIndex: null,
        turnId: acceptedTurnId,
      });
      if (live && workbenchMcp) {
        const acceptedTurnId = await this.resolveLiveTurn(projectId, threadId);
        mark("turn");
        await this.sendSupplementalInput(input, acceptedTurnId);
        const delivered = await interactions.deliver({
          requestKey: input.requestKey,
          response: input.response,
          threadId,
        });
        mark("delivered");
        if (!delivered) throw new Error("The questionnaire waiter detached before delivery.");
        return settle({ route: "live" as const }, acceptedTurnId);
      }
      if (live) {
        const acceptedTurnId = await this.resolveLiveTurn(projectId, threadId);
        mark("turn");
        await this.sendSupplementalInput(input, acceptedTurnId);
        const response = await this.sendProviderResponse(input, acceptedTurnId);
        mark("delivered");
        const warning = response.warning;
        return settle({ route: "live" as const, ...(warning ? { warning } : {}) }, acceptedTurnId);
      }
      const accepted = await this.admitContinuation(input);
      mark("admitted");
      return settle({ route: "admitted" as const, ...(accepted.warning ? { warning: accepted.warning } : {}) }, accepted.turnId);
    }, mark).catch((error: unknown) => {
      if (error instanceof AutoCompactDueError) return "autoCompactDue" as const;
      throw error;
    });
    if (resolved === "autoCompactDue") return { ok: false, reason: "autoCompactDue" };
    if (!resolved) {
      if (workbenchMcp) throw new Error("That questionnaire is no longer pending.");
      return await this.respondToProvider(input);
    }

    let warning = "warning" in resolved.delivery ? resolved.delivery.warning : undefined;
    // A background questionnaire the agent waited on was this pending one; its answer settles it too.
    await this.options.backgroundQuestionnaires.remove(threadId, input.requestKey).catch((error: unknown) => {
      logProcess({ source: "THREAD", subject: `${threadId} waited background questionnaire removal`, status: "failed", error });
    });
    if (workbenchMcp) {
      try {
        const historyResponse = await interactions.record(resolved.historyEntry);
        mark("record");
        warning = historyResponse.warning ?? warning;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        warning = `Your response was delivered, but transcript history recording failed: ${message.slice(0, 400)}`;
      }
    }
    return {
      ok: true,
      route: resolved.delivery.route,
      ...(warning ? { warning } : {}),
    };
  }

  private async respondToProvider(input: ResolvedQuestionnaireRequest): Promise<WorkbenchQuestionnaireRespondResult> {
    const pending = await this.interactions(input.harness).pending();
    await this.checkSkillActivations(input, pending
      .find(candidate => candidate.threadId === input.threadId && candidate.requestKey === input.requestKey)?.request);
    await this.sendSupplementalInput(input, input.turnId ?? null);
    const response = await this.sendProviderResponse(input, input.turnId ?? null);
    const warning = response.warning;
    return { ok: true, route: "provider", ...(warning ? { warning } : {}) };
  }

  /** Claimed activations must match the skills the typed answers name; an unknown request leaves every answer typed. */
  private async checkSkillActivations(input: ResolvedQuestionnaireRequest, request: WorkbenchUserInputRequest | undefined) {
    if (!input.activatedSkillPaths) return;
    const texts = request
      ? freeTextAnswers(request, input.response)
      : Object.values(input.response.answers).flatMap(({ answers }) => answers);
    assertWorkbenchSkillActivations(input.activatedSkillPaths, texts,
      await this.options.readSkills(WorkbenchThreadIdSchema.parse(input.threadId)));
  }

  private async sendProviderResponse(input: ResolvedQuestionnaireRequest, turnId: string | null) {
    return await this.interactions(input.harness).respond({
        insertAfterItemId: input.insertAfterItemId ?? null,
        insertAfterItemIndex: input.insertAfterItemIndex ?? null,
        requestKey: input.requestKey,
        response: input.response,
        threadId: input.threadId,
        turnId,
    });
  }

  private async sendSupplementalInput(input: ResolvedQuestionnaireRequest, turnId: string | null) {
    const activatedSkillPaths = Array.from(new Set(input.activatedSkillPaths?.map(path => path.trim()).filter(Boolean) ?? []));
    const supplementalInput = input.supplementalInput ?? [];
    if (!supplementalInput.length && !activatedSkillPaths.length) return;
    if (!turnId) throw new Error("Questionnaire supplemental input requires an owning turn.");
    // Recorded first: the answer's input boundary delivers the skill bodies, with or without supplemental text.
    await this.recordSkillActivations(input.threadId, collectActivatedSkillPaths(supplementalInput, { activatedSkillPaths }));
    if (!supplementalInput.length) return;
    await this.interactions(input.harness).supplement({
      turnId, input: supplementalInput, threadId: input.threadId, clientMessageId: questionnaireAttachmentsClientId(input.requestKey),
    });
  }

  private async recordSkillActivations(threadId: string, paths: readonly string[]) {
    try {
      await this.options.recordSkillActivations?.(threadId, paths);
    } catch (error) {
      logProcess({ source: "THREAD", subject: `thread ${threadId.slice(0, 8)} questionnaire skill activations record`, status: "failed", error });
    }
  }

  private async resolveLiveTurn(
    projectId: ReturnType<typeof ProjectIdSchema.parse>,
    threadId: ReturnType<typeof WorkbenchThreadIdSchema.parse>,
  ) {
    const turnId = await this.options.resolveLatestTurn({ projectId, threadId });
    if (!turnId) throw new Error("The questionnaire thread has no history point for its response.");
    return turnId;
  }

  /**
   * The answer opens the new turn as one message: `<answer>\n\n<extra input>\n\n<steer 1>\n\n<steer 2>`.
   * Admission activates and records the skills it names; the answer's checked activations ride along as context.
   */
  private async admitContinuation(input: ResolvedQuestionnaireRequest) {
    const activatedSkillPaths = Array.from(new Set(
      input.activatedSkillPaths?.map(path => path.trim()).filter(Boolean) ?? [],
    ));
    const result = await this.options.questionnaireSteers.deliverWith(input.threadId, steers => (
      this.provider(input.harness).threads.submit({
        intent: "continue",
        clientMessageId: input.requestKey,
        threadId: input.threadId,
        input: joinUserInputs([createWorkbenchQuestionnaireResponseInput(input.response), input.supplementalInput ?? [], ...steers]),
        ...(activatedSkillPaths.length ? { context: { activatedSkillPaths } } : {}),
        ...(input.skipAutoCompact ? { skipAutoCompact: true } : {}),
        ...(input.expectAutoCompact !== undefined ? { expectAutoCompact: input.expectAutoCompact } : {}),
      })
    ));
    return {
      turnId: WorkbenchTurnIdSchema.parse(result.kind === "started" ? result.turn.id : result.turnId),
      ...(result.warning ? { warning: result.warning } : {}),
    };
  }
}
