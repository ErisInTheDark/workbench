/*
 * Exports:
 * - WorkbenchQuestionnaireResponseStatePort: atomic durable questionnaire settlement boundary.
 * - WorkbenchQuestionnaireResponseControllerOptions: approval owner, questionnaire waiter, harness, virtual-steer, inbox, durable-state,
 *   background questionnaire and todo ports.
 * - default WorkbenchQuestionnaireResponseController: hand a durable or background questionnaire's answer to the inbox as a user
 *   turn's hold answering it, resend a failed one, and route one answer to its live approval, a background one as the user's own
 *   steer naming its questionnaire and where it was asked (typed words as a message, reaction picks alone only steering a live turn),
 *   or once any running compaction settled, to live delivery or managed continuation (carrying virtual steers), recording skills it
 *   activates; every accepted Workbench answer settles into the transcript as its questionnaire item, a background one's carrying
 *   where it was asked, before the questionnaire leaves; set a background one aside unanswered (dismissed or as a thread todo) with a
 *   quiet notice, recorded set aside.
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
  type WorkbenchItemId,
  type WorkbenchThreadId,
  type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";
import type {
  WorkbenchBackgroundQuestionnaire,
  WorkbenchDurableQuestionnaire,
  WorkbenchQuestionnaireHistoryEntryState,
  WorkbenchQuestionnaireSetAside,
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
import { heldSteerInput } from "../turn/WorkbenchThreadCompactionController";
import type WorkbenchThreadBackgroundQuestionnaireController from "../thread/WorkbenchThreadBackgroundQuestionnaireController";
import type WorkbenchThreadInbox from "../thread/WorkbenchThreadInbox";
import { userCompactionFromWire } from "../thread/WorkbenchThreadInbox";
import withSlowPhaseLog from "../lib/slow-phase-log";
import type { WorkbenchSteerHistoryEntry } from "workbench-shared/types";
import { WorkbenchUserInputSchema } from "workbench-shared/workbench/provider/provider-input";
import {
  createQuestionnaireAnswerHoldInput, readQuestionnaireAnswerHoldInput,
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
  /**
   * Every answer is admitted as a user turn's hold. An answer no waiter takes continues in a turn the inbox admits; a background one
   * is delivered as the user's steer, reaction picks alone and set-aside notices only steering live turns.
   */
  inbox: Pick<WorkbenchThreadInbox, "userTurn" | "liveSteer" | "answerContinuation" | "deliverAnswer">;
  readHeldSteers(threadId: WorkbenchThreadId): Promise<readonly WorkbenchSteerHistoryEntry[]>;
  readPendingQuestionnaire(threadId: WorkbenchThreadId): Promise<WorkbenchDurableQuestionnaire | null>;
  /** Resolves once the thread's running compaction, if any, has settled. */
  compactionSettled(threadId: WorkbenchThreadId): Promise<void>;
  /** Questionnaires the agent asked without waiting; a resolved waited-on one leaves the list with its answer. */
  backgroundQuestionnaires: Pick<WorkbenchThreadBackgroundQuestionnaireController, "find" | "remove">;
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
type ResolvedQuestionnaireIdentity = {
  harness: WorkbenchHarness;
  threadId: WorkbenchThreadId;
  projectId: ReturnType<typeof ProjectIdSchema.parse>;
};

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

  /**
   * Deliver one answer to its live waiter, provider or managed continuation, or a background one as the user's steer, settling
   * durable state once accepted. `held` names the answer's hold, which a delivery that must wait adopts.
   */
  async route(request: WorkbenchQuestionnaireRespondRequest, held?: { heldItemId: WorkbenchItemId }): Promise<WorkbenchQuestionnaireRespondResult> {
    return await withSlowPhaseLog({ source: "THREAD", subject: `${request.threadId} questionnaire route` },
      mark => this.routeMarked(request, mark, held));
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
    const response = { answers: {} };
    await this.options.inbox.liveSteer(threadId, {
      clientMessageId: request.requestKey, input: this.backgroundAnswerInput(threadId, background, response, request.outcome),
    }, { otherwise: "hold" });
    await this.recordBackground(await this.resolveIdentity(request), background, response, { setAside: request.outcome });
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
    const questionnaire = this.options.approvals.owns(threadId, request.requestKey) ? null
      : await this.options.readPendingQuestionnaire(threadId);
    const background = questionnaire?.requestKey === request.requestKey ? null
      : await this.options.backgroundQuestionnaires.find(threadId, request.requestKey);
    if (questionnaire?.requestKey !== request.requestKey && !background) return await this.routeMarked(request, mark, undefined);
    mark("pending");
    if ((await this.options.readHeldSteers(threadId)).some(entry => entry.status === "pending"
      && entry.clientUserMessageId === request.requestKey)) {
      throw new Error("This answer is already on its way.");
    }
    if (background) return await this.admitBackground(request, threadId, background, mark);
    if (!questionnaire) throw new Error("That questionnaire is no longer pending.");
    const result = await this.options.inbox.userTurn(threadId, {
      clientMessageId: request.requestKey, intent: "continue", input: request.supplementalInput ?? [],
    }, {
      compaction: userCompactionFromWire(request),
      answering: {
        request,
        holdInput: createQuestionnaireAnswerHoldInput(questionnaire.request, request.response, heldSteerInput(request.supplementalInput ?? [])),
      },
    });
    mark("admitted");
    return result.kind === "autoCompactDue" ? { ok: false, reason: "autoCompactDue" } : { ok: true, route: "admitted" };
  }

  /**
   * A background questionnaire's answer is admitted as a hold like any durable answer; reaction picks alone start no turn, so a due
   * compaction never bounces them.
   */
  private async admitBackground(
    request: WorkbenchQuestionnaireRespondRequest, threadId: WorkbenchThreadId, background: WorkbenchBackgroundQuestionnaire,
    mark: (phase: string) => void,
  ): Promise<WorkbenchQuestionnaireRespondResult> {
    const quiet = isWorkbenchQuietAnswerInput(this.backgroundSteerInput(threadId, background, request));
    const result = await this.options.inbox.userTurn(threadId, {
      clientMessageId: request.requestKey, intent: "continue", input: request.supplementalInput ?? [],
    }, {
      compaction: quiet ? "skip" : userCompactionFromWire(request),
      answering: {
        request,
        holdInput: createQuestionnaireAnswerHoldInput(background.request, request.response, heldSteerInput(request.supplementalInput ?? [])),
      },
    });
    mark("admitted");
    return result.kind === "autoCompactDue" ? { ok: false, reason: "autoCompactDue" } : { ok: true, route: "admitted" };
  }

  /**
   * Nothing waits on a background questionnaire, so its routed answer is the user's own steer naming its questionnaire and where it
   * was asked: typed words go as a message would, reaction picks alone only ride a live turn. Once Workbench accepts the steer
   * (delivered, or kept for later delivery in the answer's hold), the answer is recorded and the questionnaire leaves.
   */
  private async routeBackground(
    input: ResolvedQuestionnaireRequest, identity: ResolvedQuestionnaireIdentity, background: WorkbenchBackgroundQuestionnaire,
    held: { heldItemId: WorkbenchItemId } | undefined,
  ): Promise<WorkbenchQuestionnaireRespondResult> {
    if (!held) throw new Error("A background answer routes only from its hold.");
    await this.checkSkillActivations(input, background.request);
    const activatedSkillPaths = Array.from(new Set(input.activatedSkillPaths?.map(path => path.trim()).filter(Boolean) ?? []));
    const steer = this.backgroundSteerInput(identity.threadId, background, input);
    await this.options.inbox.deliverAnswer(identity.threadId, {
      clientMessageId: input.requestKey, input: steer, ...(activatedSkillPaths.length ? { context: { activatedSkillPaths } } : {}),
    }, { quiet: isWorkbenchQuietAnswerInput(steer), skip: input.skipAutoCompact === true, heldItemId: held.heldItemId });
    const warning = await this.recordBackground(identity, background, input.response, input.delegate ? { delegate: input.delegate } : {});
    return { ok: true, route: "admitted", ...(warning ? { warning } : {}) };
  }

  /** What the agent reads of a background answer: the answer naming its questionnaire, the input sent beside it and who answered. */
  private backgroundSteerInput(
    threadId: WorkbenchThreadId, background: WorkbenchBackgroundQuestionnaire, request: WorkbenchQuestionnaireRespondRequest,
  ) {
    return joinUserInputs([
      this.backgroundAnswerInput(threadId, background, request.response),
      request.supplementalInput ?? [],
      // A delegated answer names its agent in the steer that carries it.
      request.delegate ? [{
        type: "text", text: createDelegatedInputText(`Answered questionnaire #${background.id}.`, request.delegate, "answer"), text_elements: [],
      }] : [],
    ]);
  }

  private backgroundAnswerInput(
    threadId: WorkbenchThreadId, background: WorkbenchBackgroundQuestionnaire, response: WorkbenchUserInputResponse,
    setAside?: WorkbenchQuestionnaireSetAside,
  ) {
    return createWorkbenchQuestionnaireResponseInput(response, {
      questionnaire: background.id, questions: background.request.questions,
      context: background.askedAfterItemId ? this.options.recallCommand(threadId, background.askedAfterItemId) : null,
      ...setAside ? { setAside } : {},
    });
  }

  /**
   * The background answer settles into the transcript like any questionnaire answer, at the thread's latest turn, then its
   * questionnaire leaves; a failed recording never undoes the delivered answer.
   */
  private async recordBackground(
    identity: ResolvedQuestionnaireIdentity, background: WorkbenchBackgroundQuestionnaire, response: WorkbenchUserInputResponse,
    facts: { delegate?: ThreadDelegate; setAside?: WorkbenchQuestionnaireSetAside },
  ) {
    const turnId = await this.resolveLiveTurn(identity.projectId, identity.threadId);
    const warning = await this.recordHistory(identity.harness, {
      itemId: null, request: background.request, requestKey: background.requestKey, turnId,
      insertAfterItemId: null, insertAfterItemIndex: null, resolvedAt: Date.now(), response, threadId: identity.threadId,
      ...facts.delegate ? { delegate: facts.delegate } : {},
      ...background.askedAfterItemId ? { askedAfterItemId: background.askedAfterItemId } : {},
      ...facts.setAside ? { setAside: facts.setAside } : {},
    });
    await this.options.backgroundQuestionnaires.remove(identity.threadId, background.requestKey);
    return warning;
  }

  private async recordHistory(harness: WorkbenchHarness, entry: WorkbenchQuestionnaireHistoryEntryState) {
    try {
      return (await this.interactions(harness).record(entry)).warning;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return `Your response was delivered, but transcript history recording failed: ${message.slice(0, 400)}`;
    }
  }

  private async resolveIdentity(request: { projectId: string; threadId: string }): Promise<ResolvedQuestionnaireIdentity> {
    const identity = await this.options.harnesses.resolveThreadIdentity({
      threadId: WorkbenchThreadIdSchema.parse(request.threadId),
      projectId: ProjectIdSchema.parse(request.projectId),
    });
    const harness = identity?.bindings[0]?.harness;
    if (!identity || !harness) throw new Error("The questionnaire thread has no provider binding.");
    return { harness, threadId: identity.threadId, projectId: ProjectIdSchema.parse(identity.projectId) };
  }

  private async routeMarked(
    request: WorkbenchQuestionnaireRespondRequest, mark: (phase: string) => void, held: { heldItemId: WorkbenchItemId } | undefined,
  ): Promise<WorkbenchQuestionnaireRespondResult> {
    const identity = await this.resolveIdentity(request);
    mark("identity");
    const { projectId, threadId } = identity;
    const input = { ...request, harness: identity.harness, threadId, projectId };
    const workbenchMcp = isWorkbenchMcpQuestionnaireRequestKey(input.requestKey);
    // Only a held answer to no pending questionnaire can be a background one.
    const background = workbenchMcp && held && (await this.options.readPendingQuestionnaire(threadId))?.requestKey !== input.requestKey
      ? await this.options.backgroundQuestionnaires.find(threadId, input.requestKey) : null;
    if (background && !background.waiting) return await this.routeBackground(input, identity, background, held);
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
    }, mark);
    if (!resolved) {
      if (workbenchMcp) throw new Error("That questionnaire is no longer pending.");
      return await this.respondToProvider(input);
    }

    let warning = "warning" in resolved.delivery ? resolved.delivery.warning : undefined;
    // A background questionnaire the agent waited on was this pending one; its answer settles it too, recorded where it was asked.
    const waited = await this.options.backgroundQuestionnaires.remove(threadId, input.requestKey).catch((error: unknown) => {
      logProcess({ source: "THREAD", subject: `${threadId} waited background questionnaire removal`, status: "failed", error });
      return null;
    });
    if (workbenchMcp) {
      warning = await this.recordHistory(input.harness, {
        ...resolved.historyEntry, ...waited?.askedAfterItemId ? { askedAfterItemId: waited.askedAfterItemId } : {},
      }) ?? warning;
      mark("record");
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
      this.options.inbox.answerContinuation(input.threadId, {
        clientMessageId: input.requestKey,
        input: joinUserInputs([createWorkbenchQuestionnaireResponseInput(input.response), input.supplementalInput ?? [], ...steers]),
        ...(activatedSkillPaths.length ? { context: { activatedSkillPaths } } : {}),
      }, { skip: input.skipAutoCompact === true })
    ));
    return {
      turnId: WorkbenchTurnIdSchema.parse(result.kind === "started" ? result.turn.id : result.turnId),
      ...(result.warning ? { warning: result.warning } : {}),
    };
  }
}
