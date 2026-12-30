/*
 * Exports:
 * - WorkbenchCoreTranscript: the transcript registration surface core owners use.
 * - WorkbenchHandoffParts: what compaction handoffs are built from, supplied by later-built owners.
 * - default WorkbenchTurnRuntimeFeature: build turn admission, liveness, compaction, auto-compaction, agent-driven handoff compaction, held ends of turns compaction or refresh continue, transcript reading and
 *   reconciliation, unfinished-turn continuation, notices to turns a provider resumed itself, auto resume (with its durable usage-limit reset fact) and orphaned-turn settlement, and own runtime fact fan-out (including live shell queues, output and yields)
 *   plus the `threadRuntime` registration.
 */
import { randomUUID } from "node:crypto";
import {
  ProjectIdSchema, ThreadReferenceSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema, type WorkbenchThreadId,
} from "workbench-shared/workbench/identity";
import { matchesWorkbenchModelOption } from "workbench-shared/workbench/provider/provider-model";
import { wrapWorkbenchProviderRestartNotice } from "workbench-shared/workbench/thread/thread-recovery-message";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import providerRegistrations, { installedProviderKeys } from "workbench-shared/workbench/provider/provider-registrations";
import { WorkbenchHarnessSchema, type ThreadRuntime, type WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import type { ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";
import type { DaemonDatabaseRegistration, DaemonRuntimeObjects, DaemonTranscriptRegistration } from "../daemon-runtime-objects";
import type WorkbenchServerSettings from "../lib/workbench/settings/WorkbenchServerSettings";
import type { ReloadableNodeBuild } from "../runtime/ReloadableNode";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchProviderDispatcher from "../providers/WorkbenchProviderDispatcher";
import type { WorkbenchAgentMcpRequestRegistry } from "../agent/workbench-agent-mcp-request-registry";
import WorkbenchThreadAdmissionController from "../thread/WorkbenchThreadAdmissionController";
import type WorkbenchAccountLimitsController from "../providers/WorkbenchAccountLimitsController";
import { joinUserInputs } from "workbench-shared/workbench/thread/user-input-join";
import WorkbenchThreadAutoCompactController from "../turn/WorkbenchThreadAutoCompactController";
import WorkbenchThreadAutoResumeController from "../turn/WorkbenchThreadAutoResumeController";
import WorkbenchThreadCompactionController from "../turn/WorkbenchThreadCompactionController";
import WorkbenchThreadHandoffController, { type WorkbenchThreadHandoffPorts } from "../turn/WorkbenchThreadHandoffController";
import WorkbenchHeldTurnEnds from "../turn/WorkbenchHeldTurnEnds";
import WorkbenchThreadTurnLiveness from "../turn/WorkbenchThreadTurnLiveness";
import WorkbenchTranscriptReader, { threadPayloadStatus } from "../transcript/WorkbenchTranscriptReader";
import WorkbenchTranscriptReconciliationController from "../transcript/WorkbenchTranscriptReconciliationController";
import WorkbenchTurnContinuationController from "../turn/WorkbenchTurnContinuationController";
import WorkbenchTurnSettlementController from "../turn/WorkbenchTurnSettlementController";
import type WorkbenchThreadInstructionPins from "../thread/WorkbenchThreadInstructionPins";
import type WorkbenchThreadInbox from "../thread/WorkbenchThreadInbox";
import type WorkbenchToolReveals from "../agent/WorkbenchToolReveals";
import type WorkbenchCoreThreadLookup from "./WorkbenchCoreThreadLookup";

export type WorkbenchCoreTranscript = Pick<DaemonTranscriptRegistration,
  | "read" | "readMaterializedTurnIds" | "readAbandonedHoldThreadIds" | "readContextUsage" | "readRecoveryGaps" | "isThreadObserved"
  | "record" | "recordThreadStop" | "subscribeItemActivity" | "subscribeTurnStarted" | "subscribeTurnSettled"
  | "subscribeContextUsage" | "subscribeHeldSteers" | "subscribeAgentMessageDelivery" | "subscribeAnsweredQuestionnaires" | "subscribeSettled"
  | "acceptApprovalOutcome">;

/** What a compaction handoff is built from, owned outside turn runtime and read at call time. */
export type WorkbenchHandoffParts = Pick<WorkbenchThreadHandoffPorts, "instruction" | "narrative" | "threadState" | "readResult" | "offer">;

type RuntimeListener = (threadId: string, change: Partial<ThreadRuntime> | null) => void;

function installedProvider(harness: string) {
  const key = installedProviderKeys.find(candidate => candidate === harness);
  if (!key) throw new Error(`Provider ${harness} is not installed.`);
  return key;
}

export default class WorkbenchTurnRuntimeFeature {
  readonly admission = new WorkbenchThreadAdmissionController();
  readonly turnLiveness: WorkbenchThreadTurnLiveness;
  readonly compaction: WorkbenchThreadCompactionController;
  readonly autoCompact: WorkbenchThreadAutoCompactController;
  readonly handoffs: WorkbenchThreadHandoffController;
  /** Ends of turns compaction or refresh stop only to continue their work in another turn. */
  readonly heldTurnEnds: WorkbenchHeldTurnEnds;
  readonly transcriptReader: WorkbenchTranscriptReader;
  readonly transcriptReconciliation: WorkbenchTranscriptReconciliationController;
  readonly continuations: WorkbenchTurnContinuationController;
  readonly autoResume: WorkbenchThreadAutoResumeController;
  readonly turnSettlement: WorkbenchTurnSettlementController;
  readonly threadRuntime: DaemonRuntimeObjects["threadRuntime"];
  /** Threads whose runtime facts (token usage, auto-compaction) changed; thread observations reread them. */
  readonly #listeners = new Set<RuntimeListener>();
  readonly #stops: Array<() => void> = [];
  readonly #shells: Pick<WorkbenchAgentMcpRequestRegistry,
    "readShellQueue" | "subscribeShellQueue" | "readShellOutput" | "readYieldedShells" | "subscribeShellOutput">;

  constructor(ports: {
    database: DaemonDatabaseRegistration;
    transcript: WorkbenchCoreTranscript;
    turnRecovery: DaemonRuntimeObjects["turnRecovery"];
    identities: DaemonRuntimeObjects["threadIdentity"];
    lookup: WorkbenchCoreThreadLookup;
    settings: WorkbenchServerSettings;
    projectCatalog: WorkbenchProjectCatalogController;
    run: ReloadableNodeBuild<DaemonRuntimeObjects>["run"];
    lease: ReloadableNodeBuild<DaemonRuntimeObjects>["lease"];
    /** Built after this feature, read at call time. */
    providers: () => WorkbenchProviderDispatcher;
    /** Built after this feature, read at call time. */
    accountLimits: () => Pick<WorkbenchAccountLimitsController, "current">;
    /** Hidden turns enter threads through it; built after this feature, read at call time. */
    inbox: () => Pick<WorkbenchThreadInbox, "workbenchTurn">;
    setSummaryFacts(threadId: string, facts: ThreadSummaryFacts): void;
    /** The thread's shown approval prompt; approvals are live provider facts, never durable thread state. */
    readPendingApproval(threadId: string): ThreadRuntime["pendingApproval"];
    /** The thread's MCP event subscriptions as views show them; their owner is built after this feature. */
    readEventSubscriptions(threadId: string): Promise<ThreadRuntime["eventSubscriptions"]>;
    /** Live wb shells' expensive-queue timing, newest output and yields, owned by the process-wide MCP request registry. */
    shells: Pick<WorkbenchAgentMcpRequestRegistry,
      "readShellQueue" | "subscribeShellQueue" | "readShellOutput" | "readYieldedShells" | "subscribeShellOutput">;
    /** Whether a thread's next prefix would differ from what it was last given. */
    prefixes: Pick<WorkbenchThreadInstructionPins, "prefixStale" | "knownPrefixStale">;
    /** Built after this feature, read at call time. */
    handoffParts: () => WorkbenchHandoffParts;
    toolReveals: Pick<WorkbenchToolReveals, "reveal">;
    /** Reset what a fresh native session was told; its owner is built after this feature. */
    observeFreshSession(threadId: string): Promise<void>;
    log: ProcessLogPort;
  }) {
    this.#shells = ports.shells;
    const { database, transcript, identities, lookup, providers, log } = ports;
    const admission = this.admission;
    const turnLiveness = this.turnLiveness = new WorkbenchThreadTurnLiveness({
      threads: harness => providers().get(installedProvider(harness)).threads,
      resolveHarness: async threadId => (await lookup.identity(threadId))?.bindings[0]?.harness ?? null,
      publish: (threadId, turnLive) => this.publish(threadId, { turnLive }),
      log,
    });
    const compaction = this.compaction = new WorkbenchThreadCompactionController(admission, {
      compactInTurn: (threadId, ticket) => this.handoffs.compactInTurn(threadId, ticket),
      record: transcript.record.bind(transcript),
      setCompacting: (threadId, compacting) => ports.setSummaryFacts(threadId, { compacting }),
      now: Date.now,
      log,
      // The host resolves the current owner, so a retiring generation's queue reaches its replacement.
      handoff: (threadId, handoff) => ports.run("threadActions", actions => actions.adoptCompactionQueue(
        WorkbenchThreadIdSchema.parse(threadId), handoff,
      ), "compaction queue handoff"),
      readStrandedThreadIds: before => transcript.readAbandonedHoldThreadIds(before, "compactionQueue"),
      holdForAnswer: (threadId, messages) => ports.run("threadActions", actions => actions.holdForAnswer(
        WorkbenchThreadIdSchema.parse(threadId), messages,
      ), "compaction queue kept for questionnaire"),
    });
    const autoCompact = this.autoCompact = new WorkbenchThreadAutoCompactController(admission, compaction, {
      readSettings: () => ports.settings.readThreadAutoCompact(),
      readEvidence: async reference => {
        const entry = await lookup.entry(reference);
        if (!entry) return null;
        const usage = await database.readThreadContextUsage(entry.threadId);
        return {
          harness: WorkbenchHarnessSchema.parse(entry.provider), nextHarness: entry.profile?.settings.harness ?? null,
          activityAt: entry.activityAt, contextTokens: usage?.tokenUsage?.last.inputTokens ?? null,
        };
      },
      // Status comes from the saved Workbench lifecycle; only the latest turn and its liveness are provider facts.
      readRuntime: async target => {
        const key = installedProvider(target.harness);
        const entry = await lookup.entry(target.threadId);
        const latestTurn = await ports.run(providerRegistrations[key], provider => provider.threads.latestTurn(target.threadId),
          `${key}: auto-compact latest turn`);
        return { latestTurn, status: threadPayloadStatus(entry), turnLive: await turnLiveness.read(target.threadId, target.harness) };
      },
      publish: (target, autoCompactCause) => this.publish(target.threadId, { autoCompactCause }),
      prefixStale: threadId => ports.prefixes.prefixStale(threadId),
      knownPrefixStale: threadId => ports.prefixes.knownPrefixStale(threadId),
      now: Date.now,
      log,
    });
    const providerKey = async (threadId: string) => {
      const harness = (await lookup.identity(threadId))?.bindings[0]?.harness;
      if (!harness) throw new Error("The thread has no provider.");
      return installedProvider(harness);
    };
    const threadsOf = async (threadId: string) => providers().get(await providerKey(threadId)).threads;
    const heldTurnEnds = this.heldTurnEnds = new WorkbenchHeldTurnEnds(log);
    this.handoffs = new WorkbenchThreadHandoffController({
      isCurrent: () => ports.lease.isCurrent(),
      heldEnds: heldTurnEnds,
      latestTurn: async threadId => {
        const threads = await threadsOf(threadId);
        const turn = await threads.latestTurn(threadId);
        return turn ? { id: WorkbenchTurnIdSchema.parse(turn.id), live: await threads.isTurnLive(threadId, turn.id) } : null;
      },
      interrupt: async threadId => { await (await threadsOf(threadId)).interrupt(threadId); },
      replaceSession: async (threadId, provider) => { await providers().get(installedProvider(provider)).threads.replaceSession(threadId); },
      readSwitch: async threadId => lookup.requireThreadState().readProviderSwitch(threadId, await providerKey(threadId), async (harness, model) =>
        (await providers().get(installedProvider(harness)).configuration.models.read())
          .find(option => matchesWorkbenchModelOption(option, model))?.displayName ?? null),
      replayUnavailable: async threadId => {
        const entry = await lookup.entry(threadId);
        const limited = entry && await this.autoResume.limitedProvider(entry.threadId);
        return (limited !== null && limited === entry?.provider) || await autoCompact.cacheCold(threadId);
      },
      observeFreshSession: threadId => ports.observeFreshSession(threadId),
      revealTools: (threadId, toolIds) => ports.toolReveals.reveal(threadId, toolIds),
      nativeCompaction: async threadId => {
        const harness = await providerKey(threadId);
        const input = await providers().get(harness).threads.nativeCompactionInput?.(threadId) ?? null;
        return input ? { harness, input } : null;
      },
      startCompactionTurn: async (threadId, input, ticket) => WorkbenchTurnIdSchema.parse(
        await providers().startCompactionTurn(await providerKey(threadId), threadId, input, ticket),
      ),
      continueTurn: async (threadId, input, after) => {
        const outcome = await ports.inbox().workbenchTurn(threadId, {
          clientMessageId: randomUUID(), input,
          isCurrent: async threads => {
            const latest = await threads.latestTurn(threadId);
            return latest?.id === after && !await threads.isTurnLive(threadId, latest.id);
          },
        }, {});
        if (outcome !== "started") {
          log({ source: "THREAD", subject: `${threadId} compaction continuation`, status: "refused", detail: `${outcome} after turn ${after}` });
        }
        // Superseded means a running or newer turn already carries the work.
        return outcome !== "held";
      },
      compact: async threadId => { await compaction.compact(threadId, { threads: await threadsOf(threadId) }); },
      queueBehind: async (threadId, done) => { await compaction.compactLive(threadId, { threads: await threadsOf(threadId) }, done); },
      offer: async (threadId, text) => { await ports.handoffParts().offer(threadId, text); },
      record: async observation => { await transcript.record([observation], { source: "workbench" }); },
      instruction: (threadId, path) => ports.handoffParts().instruction(threadId, path),
      narrative: (threadId, start) => ports.handoffParts().narrative(threadId, start),
      threadState: threadId => ports.handoffParts().threadState(threadId),
      readResult: (threadId, itemId) => ports.handoffParts().readResult(threadId, itemId),
      readWindowSource: async threadId => {
        const [entry, identity] = await Promise.all([lookup.entry(threadId), lookup.identity(threadId)]);
        if (!entry || !identity) return null;
        const harness = WorkbenchHarnessSchema.parse(entry.provider);
        const settings = (await lookup.requireThreadState().controller.readComposerProfileTarget({
          kind: "thread", projectId: identity.projectId, threadId: identity.threadId,
        }, harness))?.settings;
        if (!settings?.model) return null;
        return { models: await providers().get(installedProvider(harness)).configuration.models.read(), selection: settings };
      },
      now: Date.now,
      log,
    });
    const handoffs = this.handoffs;
    this.#stops.push(
      transcript.subscribeContextUsage?.(event => handoffs.observeUsage(event)) ?? (() => {}),
      transcript.subscribeTurnSettled?.(event => handoffs.observeTurnSettled(event)) ?? (() => {}),
    );
    const transcriptReader = this.transcriptReader = new WorkbenchTranscriptReader({
      readProviderCursor: (threadId, turnId) => database.readTranscriptProviderCursor!(threadId, turnId),
      readSnapshot: request => transcript.read(request),
      readContext: threadId => database.readTranscriptContext!(threadId),
      readHeldSteers: threadId => database.readTranscriptHeldSteers!(threadId),
      readMaterializedTurns: (threadId, turnIds) => transcript.readMaterializedTurnIds(threadId, turnIds),
      readContextUsage: threadId => transcript.readContextUsage(threadId),
      readApprovalOutcomes: (threadId, turnIds) => database.readApprovalOutcomes(threadId, turnIds),
      readMetadata: async (thread, provenance) => {
        const entry = await lookup.requireThreadState().controller.getCanonicalThreadEntry(
          ProjectIdSchema.parse(thread.project_id), WorkbenchThreadIdSchema.parse(thread.id),
        );
        let harness: string | null = (entry && entry.entryKind !== "draft" ? entry.provider : null) ?? provenance;
        if (!harness) harness = (await lookup.identity(thread.id))?.bindings[0]?.harness ?? null;
        if (!harness) throw new Error("Canonical transcript has no stored execution provenance.");
        return { entry, harness: WorkbenchHarnessSchema.parse(harness) };
      },
    });
    this.transcriptReconciliation = new WorkbenchTranscriptReconciliationController({
      identities,
      transcripts: transcriptReader,
      isThreadObserved: threadId => transcript.isThreadObserved(threadId),
      readPreviousCursor: (threadId, turnId) => database.readTranscriptProviderCursor!(threadId, turnId),
      readMaterializedTurnIds: (threadId, turnIds) => transcript.readMaterializedTurnIds(threadId, turnIds),
      readRecoveryGaps: threadId => transcript.readRecoveryGaps(WorkbenchThreadIdSchema.parse(threadId)),
      subscribeSettled: listener => transcript.subscribeSettled(listener),
      lease: async (harness, work) => {
        const key = installedProvider(harness);
        await ports.run(providerRegistrations[key], () => work(), `${key}: transcript reconciliation`);
      },
      recover: async (input, signal) => {
        const provider = providers().get(installedProvider(input.harness));
        if (!provider.threads.reconcile) throw new Error("Transcript provider does not support reconciliation.");
        return provider.threads.reconcile(input, signal);
      },
      log,
    });
    this.continuations = new WorkbenchTurnContinuationController({
      coordinator: ports.turnRecovery,
      heldEnds: heldTurnEnds,
      readLifecycle: async (harness, threadId) => {
        const identity = await identities.resolve({ harness, threadId: ThreadReferenceSchema.parse(threadId) });
        if (!identity) return null;
        const entry = await lookup.requireThreadState().controller.getCanonicalThreadEntry(identity.projectId, identity.threadId);
        return entry && entry.entryKind !== "draft" ? { projectId: identity.projectId, lifecycle: entry.lifecycle } : null;
      },
      readTurnItems: async (harness, threadId, turnId) => {
        const identity = await identities.resolve({ harness, threadId: ThreadReferenceSchema.parse(threadId) });
        const snapshot = identity && await transcriptReader.readSnapshot({ threadId: identity.threadId, turnIds: [turnId], turnLimit: 1 });
        const turn = snapshot && transcriptReader.content(snapshot).turns.find(candidate => candidate.id === turnId);
        if (!turn) throw new Error(`Turn ${turnId} is not in the canonical transcript.`);
        return turn.items;
      },
      interrupt: async (harness, threadId) => { await lookup.provider(harness).threads.interrupt(threadId); },
      inbox: { workbenchTurn: async (threadId, turn, options) => await ports.inbox().workbenchTurn(threadId, turn, options) },
      reportFailed: async (projectId, _harness, threadId) => await lookup.requireThreadState().controller.reportRecoveryFailed(projectId, threadId),
      tellResumedAfterRestart: async (_harness, { threadId, turnId }) => {
        const parts = ports.handoffParts();
        const text = [
          await parts.instruction(threadId, "wb/provider-restart.md"),
          await this.handoffs.restartNotice(threadId, turnId),
        ].filter(Boolean).join("\n\n");
        await parts.offer(threadId, wrapWorkbenchProviderRestartNotice(text));
      },
      log,
    });
    const continuations = this.continuations;
    const autoResumeThread = (entry: { provider: string; threadId: WorkbenchThreadId; lifecycle: WorkbenchThreadLifecycle }) => ({
      harness: WorkbenchHarnessSchema.parse(entry.provider), threadId: entry.threadId, lifecycle: entry.lifecycle,
    });
    this.autoResume = new WorkbenchThreadAutoResumeController({
      readSettings: () => ports.settings.readThreadAutoResume(),
      listening: threadId => lookup.requireThreadState().controller.isThreadListening(threadId),
      listThreads: async () => {
        const { data } = await ports.projectCatalog.readCatalog();
        const snapshots = await Promise.all(data.map(({ id }) => lookup.requireThreadState().controller.getSnapshot(ProjectIdSchema.parse(id))));
        return snapshots.flatMap(({ entries }) => entries.flatMap(entry => entry.entryKind === "draft" ? [] : [autoResumeThread(entry)]));
      },
      readThread: async threadId => {
        const entry = await lookup.entry(threadId);
        return entry ? autoResumeThread(entry) : null;
      },
      readLimits: harness => ports.accountLimits().current(harness),
      readModel: async thread => {
        const identity = await lookup.identity(thread.threadId);
        if (!identity) return null;
        const applied = await lookup.requireThreadState().controller.readComposerProfileSnapshot({
          kind: "thread", projectId: identity.projectId, threadId: thread.threadId,
        }, thread.harness);
        return applied?.settings.model.trim() || null;
      },
      cacheExpiredBy: (threadId, at) => autoCompact.cacheExpiredBy(threadId, at),
      reachable: async harness => await lookup.provider(harness).reachability?.probe() ?? null,
      readTurnStatuses: async threadId => (await transcriptReader.readPage({ threadId, cursor: null })).thread.turnHistory.flatMap(turn => turn.status ?? []),
      outOfUsage: ({ threadId }) => {
        void ports.run("subagents", subagents => subagents.haltChildren(threadId, "outOfUsage"), "usage limit subagent halt")
          .catch((error: unknown) => log({ source: "THREAD", subject: `${threadId} usage limit subagent halt`, status: "failed", error }));
      },
      setResume: async (thread, turnId, resume) => {
        const identity = await lookup.identity(thread.threadId);
        if (identity) await lookup.requireThreadState().controller.reportAutoResume(identity.projectId, thread.threadId, turnId, resume);
      },
      recordUsageLimit: async ({ harness, threadId }, limitedUntil) => {
        await database.recordThreadUsageLimit(threadId, harness, limitedUntil);
      },
      clearUsageLimits: async harness => { await database.clearProviderUsageLimits(harness); },
      readUsageLimit: threadId => database.readUsageLimitedProvider(threadId, Date.now()),
      clearThreadUsageLimit: async (threadId, harness) => { await database.clearThreadUsageLimit(threadId, harness); },
      resume: async ({ harness, threadId }, turnId, { whenCompactionDue, onHeld, onFailed }) => {
        const steers = await ports.run("threadActions", actions => actions.undeliveredUserSteers(threadId, turnId), "auto resume steers");
        continuations.autoResume(harness, { threadId, turnId }, {
          ...(steers.length ? { input: joinUserInputs(steers.map(steer => steer.input)) } : {}),
          whenCompactionDue,
          onStarted: async () => {
            if (steers.length) await ports.run("threadActions", actions => actions.retireUserSteers(threadId, steers.map(steer => steer.itemId)), "auto resume steer retirement");
          },
          onHeld,
          onFailed,
        });
      },
      now: Date.now,
      log,
    });
    this.turnSettlement = new WorkbenchTurnSettlementController({
      providers: { get: key => providers().get(key) }, identities, transcripts: transcriptReader, transcript,
      observe: async (harness, facts) => await lookup.requireThreadState().observeProviderNotification(harness, facts),
      listThreadLifecycles: async () => {
        const { data } = await ports.projectCatalog.readCatalog();
        const threads: Array<{ threadId: string; lifecycle: WorkbenchThreadLifecycle }> = [];
        for (const { id } of data) {
          const { entries } = await lookup.requireThreadState().controller.getSnapshot(ProjectIdSchema.parse(id));
          for (const entry of entries) {
            if (entry.entryKind !== "draft") threads.push({ threadId: entry.threadId, lifecycle: entry.lifecycle });
          }
        }
        return threads;
      },
      readAbandonedHoldThreadIds: before => transcript.readAbandonedHoldThreadIds(before),
      log,
    });
    const readTokenUsage = async (threadId: string) => (await transcript.readContextUsage(threadId))?.tokenUsage ?? null;
    this.threadRuntime = {
      // Stored facts arrive in one reader round trip; only liveness of in-progress turns asks providers.
      readMany: async entries => {
        if (!entries.length) return new Map();
        let facts: Awaited<ReturnType<typeof database.readThreadRuntimeFacts>>;
        try { facts = await database.readThreadRuntimeFacts(entries.map(({ threadId }) => threadId)); }
        catch (error) {
          log({ source: "THREAD", subject: "runtime facts read", status: "failed", detail: `${entries.length} thread(s)`, error });
          return new Map();
        }
        const turnLive = await Promise.all(entries.map(async ({ provider, threadId }, index) => {
          try { return await turnLiveness.observe(threadId, provider, facts[index]!.latestTurn); }
          catch (error) {
            log({ source: "THREAD", subject: `${threadId} turn liveness read`, status: "failed", error });
            return undefined;
          }
        }));
        const autoCompactCauses = await autoCompact.observeMany(entries.map((entry, index) => {
          const harness = WorkbenchHarnessSchema.parse(entry.provider);
          return {
            target: { harness, threadId: entry.threadId },
            evidence: {
              harness, nextHarness: entry.profile?.settings.harness ?? null,
              activityAt: entry.activityAt, contextTokens: facts[index]!.tokenUsage?.last.inputTokens ?? null,
            },
            runtime: { latestTurn: facts[index]!.latestTurn, status: threadPayloadStatus(entry), turnLive: turnLive[index] ?? false },
          };
        }));
        const subscriptions = await Promise.all(entries.map(async ({ threadId }) => {
          try { return await ports.readEventSubscriptions(threadId); }
          catch (error) {
            log({ source: "THREAD", subject: `${threadId} event subscriptions read`, status: "failed", error });
            return undefined;
          }
        }));
        return new Map(entries.map(({ threadId }, index) => {
          const { addressedFeedback, backgroundQuestionnaires, goal, grants, networkHistory, skills, taskSlices, todos, tokenUsage } = facts[index]!;
          const eventSubscriptions = subscriptions[index];
          const live = turnLive[index];
          return [threadId, {
            tokenUsage, autoCompactCause: autoCompactCauses.get(threadId) ?? null,
            ...(live !== undefined ? { turnLive: live } : {}),
            pendingApproval: ports.readPendingApproval(threadId),
            shellQueue: ports.shells.readShellQueue(WorkbenchThreadIdSchema.parse(threadId)),
            shellOutput: ports.shells.readShellOutput(WorkbenchThreadIdSchema.parse(threadId)),
            backgroundShells: ports.shells.readYieldedShells(WorkbenchThreadIdSchema.parse(threadId)),
            goal, skills, todos, backgroundQuestionnaires, addressedFeedback, taskSlices, networkHistory, grants,
            ...(eventSubscriptions !== undefined ? { eventSubscriptions } : {}),
          }];
        }));
      },
      readTokenUsage,
      subscribe: listener => {
        this.#listeners.add(listener);
        // Token usage commits through the transcript; only usage is reread for committed threads.
        const stopSettled = transcript.subscribeSettled(threadIds => { for (const threadId of threadIds) listener(threadId, null); });
        return () => { this.#listeners.delete(listener); stopSettled(); };
      },
    };
  }

  /** Stop feeding context usage and turn endings to compaction. */
  stopObserving() {
    for (const stop of this.#stops.splice(0)) stop();
  }

  /** Tell thread observations that one thread's runtime facts changed. */
  publish(threadId: string, change: Partial<ThreadRuntime>) {
    for (const listener of this.#listeners) listener(threadId, change);
  }

  /** Publishes each thread's shell queue, live shell output and yields as they change; returns the stop. */
  observeShells() {
    const stopQueue = this.#shells.subscribeShellQueue(threadId =>
      this.publish(threadId, { shellQueue: this.#shells.readShellQueue(threadId) }));
    const stopOutput = this.#shells.subscribeShellOutput(threadId => this.publish(threadId, {
      shellOutput: this.#shells.readShellOutput(threadId), backgroundShells: this.#shells.readYieldedShells(threadId),
    }));
    return () => { stopQueue(); stopOutput(); };
  }
}
