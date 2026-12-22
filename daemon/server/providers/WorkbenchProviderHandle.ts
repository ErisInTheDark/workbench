/*
 * Exports:
 * - WorkbenchProviderMessageAdmission: one provider-chosen message outcome published after acceptance.
 * - WorkbenchAgentMessageTracking: an agent message tracked across provider admission, settled with whether it steered.
 * - WorkbenchProviderHiddenTurn: a Workbench-started hidden turn and its in-lane supersession check.
 * - WorkbenchProviderNativeLocations: pending native session moves after project merges, and their settlement.
 * - WorkbenchProviderHandleOptions: post-admission hooks, agent-message tracking, rendering, holds and their delivery, instruction selection, native relocation and shared message admission policy.
 * - default WorkbenchProviderHandle: forward operations through the current definition lease, move a merged thread's native session
 *   before its next turn, supply thread instruction selections, admit compaction-queue deliveries and the hidden compaction turn inside
 *   their compaction's admission, hold agent messages for the user instead of compacting (MCP events compact instead) or dropping their
 *   held questionnaire, open admitted user and hidden-turn input with those held messages, hold agent messages while a user stop
 *   leaves the thread unresumed or during a known usage-limit wait, open admitted user input with queued usage-limit steers, queue
 *   other agent messages that find
 *   compaction due at the head of its queue, wake waits after accepted steers other than reaction-only answers (approval and
 *   answer supplemental input included),
 *   and probe whether the provider's service is reachable.
 */
import { randomUUID } from "node:crypto";
import { logProcess } from "workbench-shared/process/process-log";
import type WorkbenchProvider from "./WorkbenchProvider";
import type { WorkbenchProviderOperation } from "./WorkbenchProvider";
import providerRegistrations, { type WorkbenchProviderKey } from "workbench-shared/workbench/provider/provider-registrations";
import type { WorkbenchThreadMessage, WorkbenchThreadMessageResult } from "workbench-shared/workbench/thread/thread-actions";
import type { WorkbenchThreadAdmissionTicket } from "../thread/WorkbenchThreadAdmissionController";
import type WorkbenchThreadAutoCompactController from "../turn/WorkbenchThreadAutoCompactController";
import type { AutoCompactRunOptions } from "../turn/WorkbenchThreadAutoCompactController";
import type WorkbenchThreadInstructionSelectionController from "../thread/WorkbenchThreadInstructionSelectionController";
import { createWorkbenchAgentMessageText, type WorkbenchAgentMessage } from "workbench-shared/workbench/thread/thread-agent-message";
import type { WorkbenchAgentMessageResult } from "workbench-shared/workbench/provider/provider-thread";
import {
  createWorkbenchTextInput, type WorkbenchMessageContext, type WorkbenchUserInput,
} from "workbench-shared/workbench/provider/provider-input";
import { WorkbenchThreadIdSchema } from "workbench-shared/workbench/identity";
import { isWorkbenchQuietAnswerInput } from "workbench-shared/workbench/thread/thread-recovery-message";

export interface WorkbenchProviderMessageAdmission {
  firstMessagePreview?: string;
  harness: WorkbenchProviderKey;
  kind: "started" | "steered";
  threadId: string;
  turnId: string;
}

/** An agent message tracked from before provider admission; settle once admission returns or fails. */
export interface WorkbenchAgentMessageTracking {
  settle(steered: boolean): Promise<void>;
}

export interface WorkbenchProviderHiddenTurn {
  threadId: string;
  clientMessageId: string;
  input: WorkbenchUserInput[];
  /** What a due compaction does to this turn; absent, the turn never compacts. */
  whenCompactionDue?: AutoCompactRunOptions<never>["whenDue"];
  /** Runs inside the thread's admission lane, after every earlier admission; false skips the turn. */
  isCurrent(threads: Pick<WorkbenchProvider["threads"], "latestTurn" | "isTurnLive">): Promise<boolean>;
}

/** Native sessions a project merge left behind: where one must move, and recording that it did. */
export interface WorkbenchProviderNativeLocations {
  pending(threadId: string): string | null;
  settle(threadId: string, location: string): Promise<void>;
}

export interface WorkbenchProviderHandleOptions {
  /** No sender marks a user steer. */
  interruptSteerWaits: (threadId: string, sender?: Pick<WorkbenchAgentMessage, "senderThreadId" | "senderServer">) => void;
  nativeLocations?: WorkbenchProviderNativeLocations;
  instructionSelection?: Pick<WorkbenchThreadInstructionSelectionController, "resolve" | "activateSkills" | "record">;
  messageAdmission?: WorkbenchThreadAutoCompactController["run"];
  /** Before provider admission: track the message until admission settles, saying whether it steered a live turn. */
  trackAgentMessage?: (threadId: string, message: WorkbenchAgentMessage) => Promise<WorkbenchAgentMessageTracking>;
  /** Before any delivery or hold: the message as its recipient reads it, with tool markup in that harness's own calls. */
  renderAgentMessage?: (
    harness: WorkbenchProviderKey, threadId: string, message: WorkbenchAgentMessage, context: WorkbenchMessageContext | undefined,
  ) => Promise<WorkbenchAgentMessage>;
  /** Inside the thread's admission: keep a held agent message for its user's next running turn. */
  holdAgentMessage?: (threadId: string, message: WorkbenchAgentMessage) => Promise<void>;
  /** Inside the thread's admission: open `input` with the thread's held agent messages, retiring them once `admit` delivered it. */
  withHeldAgentMessages?: <T>(
    threadId: string,
    input: WorkbenchUserInput[],
    admit: (input: WorkbenchUserInput[]) => Promise<{ result: T; delivered: boolean }>,
  ) => Promise<T>;
  /** Whether the thread waits out a known usage-limit window, so wakes hold instead of reaching its provider. */
  usageLimitedWaiting?: (threadId: string) => Promise<boolean>;
  /** Inside the thread's admission: open `input` with pending usage-limit queue holds once the wait is over, retiring them after delivery. */
  withHeldUsageLimitSteers?: <T>(
    threadId: string,
    input: WorkbenchUserInput[],
    admit: (input: WorkbenchUserInput[]) => Promise<T>,
  ) => Promise<T>;
  /** Inside the thread's admission: its user stopped it and nothing resumed it yet, so agent messages must not wake it. */
  awaitsResume?: (threadId: string) => Promise<boolean>;
  /** Inside the thread's admission: a started turn would drop a questionnaire that only an answer can continue. */
  awaitsQuestionnaireAnswer?: (threadId: string) => Promise<boolean>;
  /**
   * Before admission, which a running compaction holds: queue the message behind it instead; false when nothing compacts, or when
   * `holds` and the thread awaits a questionnaire answer, so admission holds it there.
   */
  queueAgentMessage?: (threadId: string, message: WorkbenchAgentMessage, policy: { holds: boolean }) => Promise<boolean>;
  onMessageAdmitted?: (admission: WorkbenchProviderMessageAdmission) => Promise<void> | void;
}

/** Every capability the provider declares, optional ones included, so the handle cannot leave one unforwarded. */
type ForwardedWorkbenchProvider = { readonly [Key in keyof WorkbenchProvider]-?: NonNullable<WorkbenchProvider[Key]> } & {
  readonly configuration: Required<WorkbenchProvider["configuration"]>;
  readonly threads: Required<WorkbenchProvider["threads"]>;
};

export default class WorkbenchProviderHandle implements ForwardedWorkbenchProvider {
  constructor(
    private readonly key: WorkbenchProviderKey,
    private readonly run: WorkbenchProviderOperation,
    private readonly options: WorkbenchProviderHandleOptions,
  ) {}

  /** An accepted steer ends the agent's waits, except a reaction-only answer: it arrives whenever the agent next reads input. */
  private admitted<T extends { kind: "started" | "steered" }>(
    threadId: string, result: T, steer?: { message: WorkbenchAgentMessage } | { input: readonly WorkbenchUserInput[] },
  ): T {
    if (result.kind !== "steered" || (steer && "input" in steer && isWorkbenchQuietAnswerInput(steer.input))) return result;
    this.options.interruptSteerWaits(threadId, steer && "message" in steer ? steer.message : undefined);
    return result;
  }

  private admitMessage<T>(
    threadId: string,
    provider: WorkbenchProvider,
    admit: () => Promise<T>,
    options?: AutoCompactRunOptions<T>,
  ): Promise<T> {
    const relocated = async () => {
      await this.relocatePending(threadId, provider);
      return await admit();
    };
    return this.options.messageAdmission ? this.options.messageAdmission(threadId, provider, relocated, options) : relocated();
  }

  /** A merge moved this thread's folder: its native session follows before the turn that would run there. */
  private async relocatePending(threadId: string, provider: WorkbenchProvider) {
    const location = this.options.nativeLocations?.pending(threadId);
    if (!location) return;
    const native = await provider.threads.relocate(threadId, location);
    await this.options.nativeLocations!.settle(threadId, native);
  }

  /**
   * Inside the admission lane, so a selection recorded by an earlier message is the one this message sees. Named skills
   * activate before the provider admits, so the message's own input boundary delivers their bodies; agent messages pass no input.
   */
  private async withSelection<T>(
    threadId: string, context: WorkbenchMessageContext | undefined,
    admit: (context: WorkbenchMessageContext | undefined) => Promise<T>,
    input?: readonly WorkbenchUserInput[],
  ) {
    const selection = this.options.instructionSelection;
    if (!selection) return await admit(context);
    const id = WorkbenchThreadIdSchema.parse(threadId);
    const resolved = await selection.resolve(id, context, input);
    await selection.activateSkills(id, resolved.activatedSkillPaths ?? []);
    const result = await admit(resolved);
    await selection.record(id, context);
    return result;
  }

  /**
   * Hidden compaction turns never come through here, so held agent messages always reach a session that keeps them. Explicit steers
   * are Workbench redelivering those messages itself.
   */
  private withHeldAgentMessages<T>(
    message: Pick<WorkbenchThreadMessage, "threadId" | "input" | "intent">,
    admit: (input: WorkbenchUserInput[]) => Promise<{ result: T; delivered: boolean }>,
  ) {
    const carry = message.intent === "steer" ? undefined : this.options.withHeldAgentMessages;
    return carry ? carry(message.threadId, message.input, admit) : admit(message.input).then(({ result }) => result);
  }

  private withHeldUsageLimitSteers<T>(
    threadId: string,
    input: WorkbenchUserInput[],
    admit: (input: WorkbenchUserInput[]) => Promise<T>,
  ) {
    const carry = this.options.withHeldUsageLimitSteers;
    return carry ? carry(threadId, input, admit) : admit(input);
  }

  private publishMessageAdmission(
    threadId: string,
    admission: { kind: "started" | "steered"; turnId: string },
    firstMessagePreview?: string,
  ) {
    return this.options.onMessageAdmitted?.({
      harness: this.key,
      kind: admission.kind,
      threadId,
      turnId: admission.turnId,
      ...(firstMessagePreview ? { firstMessagePreview } : {}),
    });
  }

  private async publishAcceptedUserMessage<
    Result extends ({ kind: "started"; turn: { id: string }; warning?: string } | { kind: "steered"; turnId: string; warning?: string }),
  >(input: Parameters<WorkbenchProvider["threads"]["submit"]>[0], result: Result): Promise<Result> {
    const firstMessagePreview = input.intent === "newTurn"
      ? input.input.flatMap(part => part.type === "text" && part.text.trim() ? [part.text] : []).at(0)
      : undefined;
    try {
      await this.publishMessageAdmission(input.threadId, {
        kind: result.kind,
        turnId: result.kind === "started" ? result.turn.id : result.turnId,
      }, firstMessagePreview);
      return result;
    } catch {
      const warning = "Your message was accepted, but Workbench could not update its thread state. Do not resend it.";
      logProcess({ source: "THREAD", subject: "thread state", status: "warning", detail: warning });
      return {
        ...result,
        warning: [result.warning?.slice(0, 500), warning].filter(Boolean).join(" "),
      };
    }
  }

  readonly context: NonNullable<WorkbenchProvider["context"]> = {
    inject: (input, signal) => this.run(providerRegistrations[this.key], provider => (
      provider.context?.inject(input, signal) ?? Promise.resolve("unsupported" as const)
    ), `${this.key}: context.inject`),
  };

  readonly configuration: ForwardedWorkbenchProvider["configuration"] = {
    sandboxNetwork: {
      read: projectId => this.run(providerRegistrations[this.key], provider => (
        provider.configuration.sandboxNetwork?.read(projectId) ?? null
      ), `${this.key}: configuration.sandboxNetwork.read`),
      update: input => this.run(providerRegistrations[this.key], provider => {
        if (!provider.configuration.sandboxNetwork) throw new Error(`Provider ${this.key} does not support sandbox network settings.`);
        return provider.configuration.sandboxNetwork.update(input);
      }, `${this.key}: configuration.sandboxNetwork.update`),
    },
    customModels: {
      read: () => this.run(providerRegistrations[this.key], provider => (
        provider.configuration.customModels?.read() ?? null
      ), `${this.key}: configuration.customModels.read`),
      update: edits => this.run(providerRegistrations[this.key], provider => {
        if (!provider.configuration.customModels) throw new Error(`Provider ${this.key} has no configurable models.`);
        return provider.configuration.customModels.update(edits);
      }, `${this.key}: configuration.customModels.update`),
    },
    modelContext: {
      read: () => this.run(
        providerRegistrations[this.key],
        (provider) => provider.configuration.modelContext.read(),
        `${this.key}: configuration.modelContext.read`,
      ),
    },
    models: {
      read: options => this.run(providerRegistrations[this.key], provider => provider.configuration.models.read(options), `${this.key}: configuration.models.read`),
    },
    guidance: {
      contains: sections => this.run(providerRegistrations[this.key], provider => provider.configuration.guidance.contains(sections), `${this.key}: configuration.guidance.contains`),
    },
  };

  readonly threads: ForwardedWorkbenchProvider["threads"] = {
    reconcile: (input, signal) => this.run(providerRegistrations[this.key], provider => {
      if (!provider.threads.reconcile) throw new Error("Provider reconciliation is unavailable until its bridge is reloaded.");
      return provider.threads.reconcile(input, signal);
    }, `${this.key}: threads.reconcile`),
    sentPrompt: (threadId, signal) => this.run(providerRegistrations[this.key], provider => {
      if (!provider.threads.sentPrompt) throw new Error(`${this.key} does not report what it sent yet.`);
      return provider.threads.sentPrompt(threadId, signal);
    }, `${this.key}: threads.sentPrompt`),
    history: {
      materialize: (threadId, turnId, signal) => this.run(providerRegistrations[this.key], provider => provider.threads.history.materialize(threadId, turnId, signal), `${this.key}: threads.history.materialize`),
    },
    create: input => this.run(providerRegistrations[this.key], provider => provider.threads.create(input), `${this.key}: threads.create`),
    list: input => this.run(providerRegistrations[this.key], provider => provider.threads.list(input), `${this.key}: threads.list`),
    read: (threadId, options) => this.run(providerRegistrations[this.key], provider => provider.threads.read(threadId, options), `${this.key}: threads.read`),
    readLatest: threadId => this.run(providerRegistrations[this.key], provider => provider.threads.readLatest(threadId), `${this.key}: threads.readLatest`),
    latestTurn: threadId => this.run(providerRegistrations[this.key], provider => provider.threads.latestTurn(threadId), `${this.key}: threads.latestTurn`),
    latestStop: (threadId, signal) => this.run(providerRegistrations[this.key], async provider => await provider.threads.latestStop?.(threadId, signal) ?? null, `${this.key}: threads.latestStop`),
    admitTurn: (threadId, turnReference) => this.run(providerRegistrations[this.key], provider => provider.threads.admitTurn(threadId, turnReference), `${this.key}: threads.admitTurn`),
    submit: input => this.submitUserMessage(input, { skipAutoCompact: input.skipAutoCompact, expectAutoCompact: input.expectAutoCompact }),
    messageAgent: async ({ hold: policy, ...sent }) => {
      const message = await this.options.renderAgentMessage?.(this.key, sent.threadId, sent.message, sent.context) ?? sent.message;
      const input = { ...sent, message };
      const record = this.options.holdAgentMessage;
      const held = record
        ? async (): Promise<WorkbenchAgentMessageResult> => { await record(input.threadId, input.message); return { kind: "held" }; }
        : undefined;
      const holdMessage = policy ? held : undefined;
      // Holds every policy shares, checked inside the lane before compaction is decided.
      const conditions = [this.options.awaitsResume, this.options.usageLimitedWaiting]
        .filter((condition): condition is (threadId: string) => Promise<boolean> => condition !== undefined);
      const beforeAdmission = held && conditions.length
        ? async (): Promise<WorkbenchAgentMessageResult | null> => {
            for (const condition of conditions) if (await condition(input.threadId)) return await held();
            return null;
          }
        : undefined;
      // A compaction queue would deliver it as a turn once compaction ends, so a stopped thread leaves it to admission to hold.
      const awaitsResume = held && await this.options.awaitsResume?.(input.threadId);
      if (!awaitsResume && await this.options.queueAgentMessage?.(input.threadId, input.message, { holds: holdMessage !== undefined })) {
        return { kind: "queued" };
      }
      const tracking = await this.options.trackAgentMessage?.(input.threadId, input.message);
      let steered = false;
      let result: WorkbenchAgentMessageResult;
      try {
        const compactOptions: AutoCompactRunOptions<WorkbenchAgentMessageResult> = holdMessage && policy === "user"
          ? { hold: holdMessage, ...(beforeAdmission ? { beforeAdmission } : {}) }
          : {
              queueWhenDue: {
                message: {
                  clientMessageId: randomUUID(), intent: "continue", ...(input.context ? { context: input.context } : {}),
                  input: [createWorkbenchTextInput(createWorkbenchAgentMessageText(input.message))],
                },
                deliver: (merged, options) => this.submitUserMessage({ ...merged, threadId: input.threadId }, options),
                queued: { kind: "queued" },
                ...(holdMessage ? { heldInstead: async () => await this.options.awaitsQuestionnaireAnswer?.(input.threadId) ?? false } : {}),
              },
              ...(beforeAdmission ? { beforeAdmission } : {}),
            };
        result = await this.run(providerRegistrations[this.key], provider => this.admitMessage<WorkbenchAgentMessageResult>(
          input.threadId, provider,
          async () => holdMessage && await this.options.awaitsQuestionnaireAnswer?.(input.threadId)
            ? await holdMessage()
            : await this.withSelection(input.threadId, input.context, context => provider.threads.messageAgent({ ...input, ...(context ? { context } : {}) })),
          compactOptions,
        ), `${this.key}: threads.messageAgent`);
        steered = result.kind === "steered";
      } finally {
        await tracking?.settle(steered);
      }
      if (result.kind === "held" || result.kind === "queued") return result;
      const admitted = this.admitted(input.threadId, result, { message: input.message });
      await this.publishMessageAdmission(input.threadId, admitted);
      return admitted;
    },
    rename: (threadId, title) => this.run(providerRegistrations[this.key], provider => provider.threads.rename(threadId, title), `${this.key}: threads.rename`),
    replaceSession: threadId => this.run(providerRegistrations[this.key], provider => provider.threads.replaceSession(threadId), `${this.key}: threads.replaceSession`),
    relocate: (threadId, location) => this.run(providerRegistrations[this.key], provider => provider.threads.relocate(threadId, location), `${this.key}: threads.relocate`),
    delete: threadId => this.run(providerRegistrations[this.key], provider => {
      if (!provider.threads.delete) throw new Error(`Provider ${this.key} does not support deleting its threads.`);
      return provider.threads.delete(threadId);
    }, `${this.key}: threads.delete`),
    interrupt: threadId => this.run(providerRegistrations[this.key], provider => provider.threads.interrupt(threadId), `${this.key}: threads.interrupt`),
    isTurnLive: (threadId, turnId) => this.run(providerRegistrations[this.key], provider => provider.threads.isTurnLive(threadId, turnId), `${this.key}: threads.isTurnLive`),
    materialize: (threadId, turnIds, signal) => this.run(providerRegistrations[this.key], provider => provider.threads.materialize(threadId, turnIds, signal), `${this.key}: threads.materialize`),
  };

  /** Admit a compaction queue's merged delivery inside the admission its compaction already holds. */
  submitWithinAdmission(input: WorkbenchThreadMessage, admission: WorkbenchThreadAdmissionTicket) {
    return this.submitUserMessage(input, { skipAutoCompact: true, admission });
  }

  private async submitUserMessage(input: WorkbenchThreadMessage, options: Omit<AutoCompactRunOptions<never>, "hold">) {
    const { skipAutoCompact: _policy, expectAutoCompact: _expected, ...providerInput } = input;
    const result = this.admitted(input.threadId, await this.run(providerRegistrations[this.key], provider => (
      this.admitMessage(input.threadId, provider, () => this.withHeldAgentMessages(input, async carried => ({
        result: await this.withHeldUsageLimitSteers(input.threadId, carried, queued => (
          this.withSelection(input.threadId, input.context, context => (
            provider.threads.submit({ ...providerInput, input: queued, ...(context ? { context } : {}) })
          ), providerInput.input)
        )),
        delivered: true,
      })), options)
    ), `${this.key}: threads.submit`), { input: input.input });
    return await this.publishAcceptedUserMessage(input, result);
  }

  /**
   * Start the agent's hidden compaction turn inside the admission its compaction holds, on the thread's current native session.
   * It is never published as an admission, so thread lifecycle stays where it was.
   */
  async startCompactionTurn(threadId: string, input: WorkbenchUserInput[], admission: WorkbenchThreadAdmissionTicket) {
    const result = await this.run(providerRegistrations[this.key], provider => this.admitMessage(threadId, provider, () => (
      this.withSelection(threadId, undefined, context => provider.threads.submit({
        threadId, clientMessageId: randomUUID(), input, intent: "newTurn", ...(context ? { context } : {}),
      }))
    ), { admission }), `${this.key}: threads.startCompactionTurn`);
    if (result.kind !== "started") throw new Error("The compaction turn was admitted as a steer.");
    return result.turn.id;
  }

  /** Start a Workbench-owned hidden turn with the thread's selection, unless newer work superseded it in the lane. */
  async admitHiddenTurn(turn: WorkbenchProviderHiddenTurn): Promise<"started" | "superseded" | "held"> {
    const result = await this.run(providerRegistrations[this.key], provider => this.admitMessage<WorkbenchThreadMessageResult | null | "held">(turn.threadId, provider, () => (
      this.withHeldAgentMessages({ threadId: turn.threadId, input: turn.input, intent: "newTurn" }, async input => {
        if (!await turn.isCurrent(provider.threads)) return { result: null, delivered: false };
        return {
          result: await this.withSelection(turn.threadId, undefined, context => provider.threads.submit({
            threadId: turn.threadId, clientMessageId: turn.clientMessageId, input, intent: "newTurn",
            ...(context ? { context } : {}),
          })),
          delivered: true,
        };
      })
    ), turn.whenCompactionDue
      ? { whenDue: turn.whenCompactionDue, hold: async () => "held" }
      : { skipAutoCompact: true }), `${this.key}: threads.admitHiddenTurn`);
    if (!result) return "superseded";
    if (result === "held") return "held";
    this.admitted(turn.threadId, result);
    try {
      await this.publishMessageAdmission(turn.threadId, {
        kind: result.kind, turnId: result.kind === "started" ? result.turn.id : result.turnId,
      });
    } catch (error) {
      // The provider already runs the turn; its own lifecycle observations still reach thread state.
      logProcess({ source: "THREAD", subject: "hidden turn admission publication", status: "failed", error });
    }
    return "started";
  }

  private singleFileOperation<T>(operation: (owner: NonNullable<WorkbenchProvider["singleFile"]>) => Promise<T>) {
    return this.run(providerRegistrations[this.key], provider => {
      if (!provider.singleFile) throw new Error(`Provider ${this.key} does not support single-file editing.`);
      return operation(provider.singleFile);
    }, `${this.key}: singleFile`);
  }

  readonly singleFile: NonNullable<WorkbenchProvider["singleFile"]> = {
    prepare: () => this.singleFileOperation(owner => owner.prepare()),
    start: input => this.singleFileOperation(owner => owner.start(input)),
    input: (sessionId, input) => this.singleFileOperation(owner => owner.input(sessionId, input)),
    finish: sessionId => this.singleFileOperation(owner => owner.finish(sessionId)),
    cancel: sessionId => this.singleFileOperation(owner => owner.cancel(sessionId)),
  };

  readonly approvalReview: NonNullable<WorkbenchProvider["approvalReview"]> = {
    availability: () => this.run(providerRegistrations[this.key], provider => {
      if (!provider.approvalReview) throw new Error(`Provider ${this.key} cannot review approvals.`);
      return provider.approvalReview.availability();
    }, `${this.key}: approvalReview.availability`),
    review: (state, signal) => this.run(providerRegistrations[this.key], provider => {
      if (!provider.approvalReview) throw new Error(`Provider ${this.key} cannot review approvals.`);
      return provider.approvalReview.review(state, signal);
    }, `${this.key}: approvalReview.review`),
  };

  private interaction<T>(operation: (interactions: NonNullable<WorkbenchProvider["interactions"]>) => Promise<T>, label: string) {
    return this.run(providerRegistrations[this.key], provider => {
      if (!provider.interactions) throw new Error(`Provider ${this.key} does not support interactive requests.`);
      return operation(provider.interactions);
    }, `${this.key}: interactions.${label}`);
  }

  readonly interactions: NonNullable<WorkbenchProvider["interactions"]> = {
    interruptRetaining: (input, isCurrent) => this.interaction(owner => owner.interruptRetaining(input, isCurrent), "interruptRetaining"),
    pending: options => this.run(providerRegistrations[this.key], provider => provider.interactions?.pending(options) ?? Promise.resolve([]), `${this.key}: interactions.pending`),
    canDeliver: (threadId, requestKey) => this.interaction(owner => owner.canDeliver(threadId, requestKey), "canDeliver"),
    deliver: input => this.interaction(owner => owner.deliver(input), "deliver"),
    respond: input => this.interaction(owner => owner.respond(input), "respond"),
    supplement: async input => {
      await this.interaction(owner => owner.supplement(input), "supplement");
      this.options.interruptSteerWaits(input.threadId);
    },
    record: entry => this.interaction(owner => owner.record(entry), "record"),
    deliverApproval: input => this.interaction(async owner => await owner.deliverApproval?.(input) ?? false, "deliverApproval"),
  };

  private accountSignIn<T>(
    operation: (session: NonNullable<NonNullable<WorkbenchProvider["account"]>["signIn"]>) => Promise<T>,
    label: string,
  ) {
    return this.run(providerRegistrations[this.key], provider => {
      const session = provider.account?.signIn;
      if (!session) throw new Error(`Provider ${this.key} does not support account sign-in.`);
      return operation(session);
    }, `${this.key}: account.signIn.${label}`);
  }

  readonly account: Required<NonNullable<WorkbenchProvider["account"]>> = {
    signIn: {
      read: () => this.accountSignIn(session => session.read(), "read"),
      start: input => this.accountSignIn(session => session.start(input), "start"),
      submitCode: (attemptId, code) => this.accountSignIn(session => session.submitCode(attemptId, code), "submitCode"),
      wait: attemptId => this.accountSignIn(session => session.wait(attemptId), "wait"),
      cancel: attemptId => this.accountSignIn(session => session.cancel(attemptId), "cancel"),
      signOut: integrationId => this.accountSignIn(session => session.signOut(integrationId), "signOut"),
    },
    limits: {
      read: () => this.run(providerRegistrations[this.key], provider => {
        if (!provider.account) throw new Error(`Provider ${this.key} does not report account limits.`);
        return provider.account.limits.read();
      }, `${this.key}: account.limits.read`),
    },
  };

  readonly reachability: Required<WorkbenchProvider>["reachability"] = {
    probe: () => this.run(providerRegistrations[this.key], provider => provider.reachability?.probe() ?? null, `${this.key}: reachability.probe`),
  };

  private tool<T>(operation: (tools: NonNullable<WorkbenchProvider["tools"]>) => Promise<T>, label: string) {
    return this.run(providerRegistrations[this.key], provider => {
      if (!provider.tools) throw new Error(`Provider ${this.key} does not support managed tools.`);
      return operation(provider.tools);
    }, `${this.key}: tools.${label}`);
  }

  readonly tools: NonNullable<WorkbenchProvider["tools"]> = {
    transcript: {
      start: (input, signal, context) => this.tool(tools => tools.transcript?.start(input, signal, context) ?? Promise.resolve(null), "transcript.start"),
      finish: (reference, result) => this.tool(tools => {
        if (!tools.transcript) throw new Error(`Provider ${this.key} no longer supports admitted tool capture.`);
        return tools.transcript.finish(reference, result);
      }, "transcript.finish"),
      spilled: (reference, spill) => this.tool(tools => {
        if (!tools.transcript) throw new Error(`Provider ${this.key} no longer supports admitted tool capture.`);
        return tools.transcript.spilled(reference, spill);
      }, "transcript.spilled"),
    },
    prepareExecution: (request, signal) => this.tool(tools => {
      if (!tools.prepareExecution) throw new Error(`Provider ${this.key} does not support admitted execution.`);
      return tools.prepareExecution(request, signal);
    }, "prepareExecution"),
    patchClaims: (input, check, signal) => this.tool(tools => tools.patchClaims(input, check, signal), "patchClaims"),
    describe: () => this.tool(tools => tools.describe(), "describe"),
    caller: (metadata, signal, context) => this.tool(tools => tools.caller(metadata, signal, context), "caller"),
  };

  readonly browse: NonNullable<WorkbenchProvider["browse"]> = {
    screenshot: input => this.run(providerRegistrations[this.key], provider => {
      if (!provider.browse) throw new Error(`Provider ${this.key} does not support screenshot delivery.`);
      return provider.browse.screenshot(input);
    }, `${this.key}: browse.screenshot`),
  };
}
