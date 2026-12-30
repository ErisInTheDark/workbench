/*
 * Exports:
 * - UserCompaction: what a user send chose about a due compaction: confirmed (compact first), unconfirmed (shown nothing, so bounce)
 *   or skip (send without compacting, a provider switch still compacting).
 * - userCompactionFromWire: the choice a request's skip/expect flags carry; stating nothing is unconfirmed.
 * - UserTurnMessage: one user send's content.
 * - WorkbenchThreadInboxOwners: identity, provider, transcript, admission, questionnaire, compaction, hold and settlement ports.
 * - default WorkbenchThreadInbox: every input a thread receives, by bucket: userTurn (held on arrival, bouncing an unconfirmed send
 *   while compaction is due, then routed as a message or a questionnaire answer), agentTurn (held while stopped, usage limited or
 *   by its sender's hold choice or, unattended on an attended-only provider, unless steering a live turn, else queued behind or heading a compaction, else delivered), liveSteer (steers the live turn, else a
 *   reaction hold opening the next input), workbenchTurn (hidden turns, compacting by their own choice, on an attended-only provider only carrying its user's input); plus the answer continuation a
 *   questionnaire's settlement admits, a held background answer's steer (routed as a message, or quietly as a live steer) and
 *   compaction-queue adoption. Only the inbox chooses a lane's compaction policy.
 */
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { WorkbenchSkillSummary } from "workbench-shared/types";
import type { WorkbenchQuestionnaireRespondRequest, WorkbenchQuestionnaireRespondResult } from "workbench-shared/workbench/daemon/workbench-daemon-requests";
import { attendedOnlyProviderKeys, installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import type { WorkbenchUserInput } from "workbench-shared/workbench/provider/provider-input";
import { createWorkbenchTextInput } from "workbench-shared/workbench/provider/provider-input";
import { isWorkbenchBareResumeInput } from "workbench-shared/workbench/thread/thread-recovery-message";
import type { WorkbenchThreadMessageResult, WorkbenchThreadMessageSubmitResult } from "workbench-shared/workbench/thread/thread-actions";
import { createWorkbenchAgentMessageText, type WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import { heldSteerEntryKey } from "workbench-shared/workbench/thread/thread-held-steer-owners";
import { assertWorkbenchSkillActivations } from "workbench-shared/workbench/thread/thread-skill-mentions";
import {
  ThreadReferenceSchema, WorkbenchTurnIdSchema, type WorkbenchItemId, type WorkbenchThreadId,
} from "workbench-shared/workbench/identity";
import { randomUUID } from "node:crypto";
import type { DaemonTranscriptRegistration } from "../daemon-runtime-objects";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import type { WorkbenchProviderHiddenTurn } from "../providers/WorkbenchProviderHandle";
import type { WorkbenchAgentMessageInput, WorkbenchAgentMessageResult } from "workbench-shared/workbench/provider/provider-thread";
import type { ThreadAutoCompactAction, ThreadAutoCompactCause } from "workbench-shared/workbench/settings/thread-auto-compact";
import type WorkbenchThreadAutoCompactController from "../turn/WorkbenchThreadAutoCompactController";
import type { QueuedMessageDelivery } from "../turn/WorkbenchThreadAutoCompactController";
import { heldSteerInput, type CompactionQueueHandoff, type QueuedThreadMessage } from "../turn/WorkbenchThreadCompactionController";
import type WorkbenchQuestionnaireSteerController from "../interactions/WorkbenchQuestionnaireSteerController";
import type WorkbenchInputAdmissionController from "./WorkbenchInputAdmissionController";
import type WorkbenchThreadAdmissionController from "./WorkbenchThreadAdmissionController";
import type WorkbenchThreadIdentityController from "./WorkbenchThreadIdentityController";
import withSlowPhaseLog from "../lib/slow-phase-log";

export type UserCompaction = "confirmed" | "unconfirmed" | "skip";

export function userCompactionFromWire(flags: { skipAutoCompact?: boolean; expectAutoCompact?: boolean }): UserCompaction {
  if (flags.skipAutoCompact) return "skip";
  return flags.expectAutoCompact === true ? "confirmed" : "unconfirmed";
}

export type UserTurnMessage = Pick<QueuedThreadMessage, "clientMessageId" | "input" | "intent" | "context">;

export interface WorkbenchThreadInboxOwners {
  identities: Pick<WorkbenchThreadIdentityController, "resolve">;
  providers: Pick<WorkbenchProviderDispatcher,
    "get" | "submitWithinAdmission" | "renderAgentMessage" | "messageAgentWithinAdmission" | "hiddenTurnWithinAdmission">;
  transcript: Pick<DaemonTranscriptRegistration, "read">;
  /** Every user input shows as a pending hold the moment it arrives, then routes in receipt order. */
  admissions: Pick<WorkbenchInputAdmissionController, "admit">;
  /** The thread's admission lane. */
  admission: Pick<WorkbenchThreadAdmissionController, "run">;
  questionnaireSteers: Pick<WorkbenchQuestionnaireSteerController, "hold" | "awaitsAnswer">;
  autoCompact: Pick<WorkbenchThreadAutoCompactController, "run" | "submit" | "adopt" | "queueBehindCompaction" | "bounceCause">;
  /** Holds kept on the thread's transcript until a later input or turn carries them. */
  holds: {
    usageLimited(threadId: string): Promise<boolean>;
    /** Its user stopped it and nothing resumed it yet, so agent messages must not wake it. */
    awaitsResume(threadId: string): Promise<boolean>;
    holdAgentMessage(threadId: string, message: WorkbenchAgentMessage): Promise<void>;
    recordUsageLimitHold(threadId: WorkbenchThreadId, message: QueuedThreadMessage): Promise<void>;
    recordReactionHold(threadId: WorkbenchThreadId, input: WorkbenchUserInput[], heldItemId: WorkbenchItemId): Promise<void>;
  };
  /**
   * Settles a held questionnaire answer: to its live waiter, its provider or the continuation turn, or a background one as the user's
   * steer; its hold's item lets a delivery that must wait adopt it.
   */
  questionnaires: {
    route(request: WorkbenchQuestionnaireRespondRequest, held?: { heldItemId: WorkbenchItemId }): Promise<WorkbenchQuestionnaireRespondResult>;
  };
  /** Skills the thread's messages can activate; claimed activations are checked against them. */
  readSkills(threadId: string): Promise<readonly WorkbenchSkillSummary[]>;
  log: ProcessLogPort;
}

export default class WorkbenchThreadInbox {
  constructor(private readonly owners: WorkbenchThreadInboxOwners) {}

  /**
   * User input that may start a turn. A thread with history holds it the moment it arrives and answers the sender, routing it after
   * every earlier admission; a thread's first message has nowhere to hold it, so it routes before answering. An unconfirmed send to a
   * thread due to compact bounces unheld and the thread starts showing the badge; once held, a cause found only later compacts with
   * the input waiting, unless the sender skipped compaction. `answering` routes it to that questionnaire instead of as a message.
   */
  async userTurn(
    threadId: string,
    message: UserTurnMessage,
    options: { compaction: UserCompaction; answering?: { request: WorkbenchQuestionnaireRespondRequest; holdInput: WorkbenchUserInput[] } },
  ): Promise<WorkbenchThreadMessageSubmitResult> {
    return await withSlowPhaseLog({ source: "THREAD", subject: `${threadId} user turn`, log: this.owners.log },
      mark => this.admitUserTurn(threadId, message, options, mark));
  }

  private async admitUserTurn(
    reference: string,
    message: UserTurnMessage,
    { compaction, answering }: Parameters<WorkbenchThreadInbox["userTurn"]>[2],
    mark: (phase: string) => void,
  ): Promise<WorkbenchThreadMessageSubmitResult> {
    const threadId = await this.threadId(reference);
    mark("identity");
    const skip = compaction === "skip";
    const route = (heldItemId?: WorkbenchItemId) => answering
      ? this.routeAnswer(answering.request, skip, heldItemId)
      : this.routeMessage(threadId, { ...message, heldForAnswer: "steer", ...(heldItemId ? { heldItemId } : {}) }, skip, mark);
    const turn = (await this.owners.transcript.read({ threadId, turnLimit: 1 }))?.turns.at(-1);
    mark("turn");
    if (!turn) {
      if (answering) throw new Error("The questionnaire thread has no history point for its response.");
      return await route();
    }
    if (isWorkbenchBareResumeInput(message.input) && await this.owners.holds.usageLimited(threadId)) {
      throw new Error("This thread's provider is still usage limited. Switch provider to resume now, or wait for its reset.");
    }
    // A message kept as a virtual steer starts no turn, so only one that would start a turn bounces.
    if (compaction === "unconfirmed" && (answering || !await this.owners.questionnaireSteers.awaitsAnswer(threadId))
      && await this.owners.autoCompact.bounceCause(threadId)) {
      return { kind: "autoCompactDue" };
    }
    const entryKey = answering
      ? heldSteerEntryKey("answer", `${answering.request.requestKey}:${randomUUID()}`)
      : heldSteerEntryKey("admission", message.clientMessageId);
    await this.owners.admissions.admit({
      threadId, turnId: WorkbenchTurnIdSchema.parse(turn.id), entryKey,
      clientId: answering ? answering.request.requestKey : message.clientMessageId,
      input: answering ? answering.holdInput : heldSteerInput(message.input),
    }, async heldItemId => {
      const result = await route(heldItemId);
      if ("warning" in result && result.warning) {
        this.owners.log({ source: "THREAD", subject: `${threadId} user turn route`, status: "warning", detail: result.warning });
      }
    });
    mark("admitted");
    return { kind: "queued" };
  }

  private async routeAnswer(request: WorkbenchQuestionnaireRespondRequest, skip: boolean, heldItemId: WorkbenchItemId | undefined) {
    const { skipAutoCompact: _skip, expectAutoCompact: _expect, ...routed } = request;
    const result = await this.owners.questionnaires.route({ ...routed, ...(skip ? { skipAutoCompact: true } : {}) },
      heldItemId ? { heldItemId } : undefined);
    if (!result.ok) throw new Error("The answer could not be delivered.");
    return { kind: "queued" as const, ...(result.warning ? { warning: result.warning } : {}) };
  }

  /**
   * A background answer's steer, once its answer hold routes: nothing waits on it, so it goes as a message would (quiet picks
   * as a live steer would), adopting the answer's hold where it must wait for later delivery.
   */
  async deliverAnswer(
    reference: string,
    message: Pick<UserTurnMessage, "clientMessageId" | "input" | "context">,
    { quiet, skip, heldItemId }: { quiet: boolean; skip: boolean; heldItemId: WorkbenchItemId },
  ) {
    const threadId = await this.threadId(reference);
    if (quiet) {
      await this.steerLiveOrHold(threadId, message, heldItemId);
      return;
    }
    const result = await this.routeMessage(threadId, { ...message, intent: "continue", heldForAnswer: "steer", heldItemId }, skip, () => undefined);
    if (result.kind === "autoCompactDue") throw new Error("The answer could not be delivered while the thread is due to compact.");
  }

  /**
   * Senders that track skills claim them; the claim must match what this daemon would activate. A held questionnaire whose turn
   * ended keeps the message as a virtual steer for the answer's continuation; a provider waiting out a usage limit keeps it as a
   * usage-limit hold; otherwise it joins a running compaction's queue, heads a due one's, or is delivered.
   */
  private async routeMessage(threadId: WorkbenchThreadId, message: QueuedThreadMessage, skip: boolean, mark: (phase: string) => void) {
    const claimed = message.context?.activatedSkillPaths;
    if (claimed) {
      assertWorkbenchSkillActivations(claimed, message.input.flatMap(part => part.type === "text" ? [part.text] : []),
        await this.owners.readSkills(threadId));
      mark("skills");
    }
    if (await this.owners.questionnaireSteers.hold(threadId, message)) return { kind: "queued" } as const;
    mark("questionnaire-hold");
    const result = await this.owners.autoCompact.submit(threadId, this.runningProvider(threadId), message, this.delivery(threadId), skip ? "skip" : "compact", {
      mark,
      beforeAdmission: async () => {
        if (!await this.owners.holds.usageLimited(threadId)) return null;
        await this.owners.holds.recordUsageLimitHold(threadId, message);
        return { kind: "queued" };
      },
    });
    mark("delivered");
    return result;
  }

  /**
   * Input that only rides a live turn: it steers one running now, leaving the agent's waits alone, and otherwise becomes a reaction
   * hold opening the thread's next input. It never starts a turn or compacts.
   */
  async liveSteer(reference: string, message: Pick<UserTurnMessage, "clientMessageId" | "input">, _options: { otherwise: "hold" }) {
    const threadId = await this.threadId(reference);
    const turn = (await this.owners.transcript.read({ threadId, turnLimit: 1 }))?.turns.at(-1);
    if (!turn) throw new Error("The thread has no turn to hold this reaction on.");
    await this.owners.admissions.admit({
      threadId, turnId: WorkbenchTurnIdSchema.parse(turn.id), entryKey: heldSteerEntryKey("admission", message.clientMessageId),
      clientId: message.clientMessageId, input: heldSteerInput(message.input),
    }, async heldItemId => await this.steerLiveOrHold(threadId, message, heldItemId));
  }

  private async steerLiveOrHold(
    threadId: WorkbenchThreadId, message: Pick<UserTurnMessage, "clientMessageId" | "input">, heldItemId: WorkbenchItemId,
  ) {
    const { key, provider } = await this.running(threadId);
    await this.owners.admission.run(threadId, async ticket => {
      const latest = await provider.threads.latestTurn(threadId);
      if (latest && await provider.threads.isTurnLive(threadId, latest.id)) {
        await this.owners.providers.submitWithinAdmission(key, {
          threadId, clientMessageId: message.clientMessageId, intent: "steer", expectedTurnId: latest.id, input: message.input,
        }, ticket);
      } else {
        await this.owners.holds.recordReactionHold(threadId, message.input, heldItemId);
      }
    });
  }

  /**
   * An agent's or Workbench's message, which may start a turn. It is held for the thread's next input while its user stopped the
   * thread or its provider waits out a usage limit, and otherwise joins a running compaction's queue. `holdFor: "user"` also holds
   * it instead of compacting a due thread or dropping a questionnaire awaiting its answer; `"questionnaire"` holds it only for that
   * questionnaire, compacting first; null never holds for either. A compaction it finds due starts with it at the head of the queue.
   * An `unattended` one on an attended-only provider only steers a live turn: idle, compacting or due, it is held for the user.
   */
  async agentTurn(
    reference: string,
    sent: Pick<WorkbenchAgentMessageInput, "cwd" | "message" | "context">,
    { holdFor, unattended = false }: { holdFor: "user" | "questionnaire" | null; unattended?: boolean },
  ): Promise<WorkbenchAgentMessageResult> {
    const threadId = await this.threadId(reference);
    const attendedOnly = unattended && attendedOnlyProviderKeys.has(await this.runningKey(threadId));
    const message = await this.owners.providers.renderAgentMessage(await this.runningKey(threadId), threadId, sent.message, sent.context);
    const input = { ...sent, threadId, message };
    const holds = this.owners.holds;
    const held = async (): Promise<WorkbenchAgentMessageResult> => {
      await holds.holdAgentMessage(threadId, message);
      return { kind: "held" };
    };
    const awaitsAnswer = () => this.owners.questionnaireSteers.awaitsAnswer(threadId);
    // A compaction queue would deliver it as a turn once compaction ends, so a stopped thread leaves it to admission to hold, and
    // a questionnaire it holds for keeps it out of the queue too.
    if (!attendedOnly && !await holds.awaitsResume(threadId) && (!holdFor || !await awaitsAnswer())
      && await this.owners.autoCompact.queueBehindCompaction(threadId, {
        clientMessageId: randomUUID(), intent: "continue", input: [createWorkbenchTextInput(createWorkbenchAgentMessageText(message))],
        ...(holdFor ? { heldForAnswer: "agentHold" as const } : {}),
      }, this.delivery(threadId))) {
      return { kind: "queued" };
    }
    const beforeAdmission = async () => await holds.awaitsResume(threadId) || await holds.usageLimited(threadId) ? await held() : null;
    return await this.owners.autoCompact.run<WorkbenchAgentMessageResult>(threadId, this.runningProvider(threadId), async ticket => (
      holdFor && await awaitsAnswer() || attendedOnly && !await this.isLive(threadId)
        ? await held()
        : await this.owners.providers.messageAgentWithinAdmission(await this.runningKey(threadId), input, ticket)
    ), holdFor === "user" || attendedOnly
      ? { kind: "hold", hold: held }
      : {
          kind: "compact",
          queued: {
            message: {
              clientMessageId: randomUUID(), intent: "continue", ...(input.context ? { context: input.context } : {}),
              input: [createWorkbenchTextInput(createWorkbenchAgentMessageText(message))],
            },
            deliver: this.delivery(threadId),
            result: { kind: "queued" },
            ...(holdFor ? { heldInstead: awaitsAnswer } : {}),
          },
        }, { beforeAdmission });
  }

  /**
   * A Workbench-started hidden turn (auto resume, unfinished-turn nudge, refresh resume, compaction continuation), run in admission
   * order unless `isCurrent` finds newer work superseded it. `whenDue` chooses what a due compaction does to it; absent, only a
   * provider switch compacts it. On an attended-only provider only one carrying its user's own held input (`userInput`) starts;
   * any other is held, leaving the thread for its user.
   */
  async workbenchTurn(
    reference: string,
    turn: Omit<WorkbenchProviderHiddenTurn, "threadId">,
    { whenDue, userInput }: { whenDue?: (cause: ThreadAutoCompactCause) => ThreadAutoCompactAction; userInput?: true },
  ): Promise<"started" | "superseded" | "held"> {
    const threadId = await this.threadId(reference);
    if (!userInput && attendedOnlyProviderKeys.has(await this.runningKey(threadId))) return "held";
    return await this.owners.autoCompact.run<"started" | "superseded" | "held">(threadId, this.runningProvider(threadId), async ticket => (
      await this.owners.providers.hiddenTurnWithinAdmission(await this.runningKey(threadId), { ...turn, threadId }, ticket)
    ), whenDue ? { kind: "byCause", whenDue, hold: async () => "held" } : { kind: "skip" });
  }

  /**
   * The continuation turn a questionnaire answer starts once no waiter takes it, admitted for its settlement: compacting first when
   * due, unless its sender skipped compaction. The user turn that carried the answer already passed arrival.
   */
  async answerContinuation(
    reference: string,
    message: Pick<UserTurnMessage, "clientMessageId" | "input" | "context">,
    { skip }: { skip: boolean },
  ): Promise<WorkbenchThreadMessageResult> {
    const threadId = await this.threadId(reference);
    return await this.owners.autoCompact.run(threadId, this.runningProvider(threadId), async ticket => (
      await this.owners.providers.submitWithinAdmission(await this.runningKey(threadId), { ...message, intent: "continue", threadId }, ticket)
    ), { kind: skip ? "skip" : "compact" });
  }

  /** The current generation delivers a compaction queue a retiring generation could not. */
  async adoptCompactionQueue(reference: string, handoff: CompactionQueueHandoff) {
    const threadId = await this.threadId(reference);
    await this.owners.autoCompact.adopt(threadId, this.runningProvider(threadId), handoff, this.delivery(threadId));
  }

  private async threadId(reference: string) {
    const identity = await this.owners.identities.resolve({ threadId: ThreadReferenceSchema.parse(reference) });
    if (!identity) {
      const threadId = reference.replace(/\p{Cc}/gu, "?").slice(0, 160);
      throw new Error(`The requested thread has no durable Workbench identity. threadId=${threadId}`);
    }
    return identity.threadId;
  }

  private async runningKey(threadId: WorkbenchThreadId) {
    const identity = await this.owners.identities.resolve({ threadId });
    const harness = identity?.bindings[0]?.harness;
    const key = installedProviderKeys.find(candidate => candidate === harness);
    if (!key) throw new Error("The thread has no installed provider.");
    return key;
  }

  private async isLive(threadId: WorkbenchThreadId) {
    const { provider } = await this.running(threadId);
    const latest = await provider.threads.latestTurn(threadId);
    return latest !== null && await provider.threads.isTurnLive(threadId, latest.id);
  }

  private async running(threadId: WorkbenchThreadId) {
    const key = await this.runningKey(threadId);
    return { key, provider: this.owners.providers.get(key) };
  }

  /**
   * The provider running the thread at each call: a compaction inside the admission can move the thread to another provider, and
   * everything after it must reach the new one.
   */
  private runningProvider(threadId: WorkbenchThreadId) {
    const threads = async () => (await this.running(threadId)).provider.threads;
    return {
      threads: {
        read: async (id: string) => await (await threads()).read(id),
        latestTurn: async (id: string) => await (await threads()).latestTurn(id),
        isTurnLive: async (id: string, turnId: string) => await (await threads()).isTurnLive(id, turnId),
      },
    };
  }

  /** Every delivery reuses the admission its lane or compaction already holds. */
  private delivery(threadId: WorkbenchThreadId): QueuedMessageDelivery {
    return async ({ heldItemId: _held, heldForAnswer: _kept, ...message }, { admission }) =>
      await this.owners.providers.submitWithinAdmission(await this.runningKey(threadId), { ...message, threadId }, admission);
  }
}
