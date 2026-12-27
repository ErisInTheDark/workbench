/*
 * Exports:
 * - ClaudeTurnHandoff: one paused live turn's turn and transcript state for the next bridge generation.
 * - ClaudeInstructionInput: thread facts one managed Claude prompt build reads.
 * - ClaudeThreadOperationsOptions: bind host-owned Claude sessions to Workbench identity, state, lifecycle publication, and managed MCP.
 * - default ClaudeThreadOperations: own Claude admission, thread interruption, reload handoff (re-admitting adopted turn identities), context and native sessions, including relocating them and reading their latest refusal, and name the live turn behind a session scope.
 */
import { logProcess } from "workbench-shared/process/process-log";
import { getManagedSubagentName } from "workbench-shared/workbench/thread/thread-state";
import withSlowPhaseLog from "../../lib/slow-phase-log";
import { deleteSession, getSessionInfo, listSessions, renameSession } from "@anthropic-ai/claude-agent-sdk";
import { randomUUID } from "node:crypto";
import { isSamePath } from "workbench-shared/same-path";
import { createWorkbenchMcpEndpointUrl } from "workbench-shared/workbench/mcp/workbench-mcp-endpoint";
import {
    NativeThreadIdSchema, NativeTurnIdSchema, ProjectIdSchema, ThreadReferenceSchema, WorkbenchItemIdSchema,
    WorkbenchThreadIdSchema, WorkbenchTurnIdSchema,
    type ProjectId, type WorkbenchThreadId, type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";
import type { WorkbenchComposerProfileTargetSelection } from "workbench-shared/types";
import type { WorkbenchContextTrigger, WorkbenchProviderContext } from "workbench-shared/workbench/provider/provider-context";
import { toWorkbenchThreadUserInput } from "workbench-shared/workbench/provider/provider-input";
import type { WorkbenchProviderInteractions } from "workbench-shared/workbench/provider/provider-interaction";
import type {
    WorkbenchProviderObservation, WorkbenchTranscriptNotification,
} from "workbench-shared/workbench/provider/provider-observation";
import type { WorkbenchProviderThreads } from "workbench-shared/workbench/provider/provider-thread";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";
import { CLAUDE_INTERRUPTION_NOTICE, followsClaudeInterruption } from "./claude-interruption-notice";
import type { WorkbenchMessageContext } from "workbench-shared/workbench/provider/provider-input";
import type WorkbenchProjectCatalogController from "../../project/WorkbenchProjectCatalogController";
import type WorkbenchQuestionnaireController from "../../interactions/WorkbenchQuestionnaireController";
import type WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import type WorkbenchThreadStateFeature from "../../thread/WorkbenchThreadStateFeature";
import type WorkbenchTranscriptReader from "../../transcript/WorkbenchTranscriptReader";
import { claudeEffort, claudeEnvironment } from "./claude-process-options";
import {
    claudeImageBlock, claudePromptContent, prefixClaudePrompt,
} from "./claude-prompt-content";
import type { WorkbenchProviderBrowse } from "workbench-shared/workbench/provider/provider-browse";
import { createAgentScreenshotSteerText } from "workbench-shared/workbench/thread/thread-steer-markers";
import ClaudeConfigView from "./ClaudeConfigView";
import ClaudeLiveTurn, { type ClaudeLiveTurnSnapshot } from "./ClaudeLiveTurn";
import type ClaudeSessionHost from "./ClaudeSessionHost";
import { ENDED_CLAUDE_SESSION } from "./ClaudeSessionHost";
import type ClaudeTranscriptAdapter from "./ClaudeTranscriptAdapter";
import type { ClaudeTranscriptTurnState } from "./ClaudeTranscriptAdapter";
import TurnUsageHydrator from "../../transcript/TurnUsageHydrator";
import { ClaudeSessionUsage } from "./claude-session-usage";
import ClaudeSessionLog from "./claude-session-log";
import { readClaudeSessionLatestStop } from "./claude-session-stops";
import type WorkbenchTranscriptReconciliationController from "../../transcript/WorkbenchTranscriptReconciliationController";

export interface ClaudeTurnHandoff {
  turn: ClaudeLiveTurnSnapshot;
  transcript: ClaudeTranscriptTurnState;
}

export interface ClaudeInstructionInput {
  cwd: string; projectId: string; threadId: string; model: string | null; agentPath: string | null;
  workflowIds: readonly string[];
  subagentName?: string | null;
}

export interface ClaudeThreadOperationsOptions {
  daemonOrigin: string;
  /** Workbench repository root; turns there list its root-only MCP tools. */
  workbenchRoot: string;
  /** Harness-owned live processes; they outlive this bridge generation. */
  sessions: ClaudeSessionHost;
  /** Workbench-installed Claude Code executable; throws when it isn't installed. */
  resolveExecutable: () => string;
  identities: WorkbenchThreadIdentityController;
  projects: WorkbenchProjectCatalogController;
  questionnaires: WorkbenchQuestionnaireController;
  reader: WorkbenchTranscriptReader;
  /** Explicit history demands queue through the shared owner, like every provider's. */
  reconciliation: Pick<WorkbenchTranscriptReconciliationController, "reconcile">;
  state: WorkbenchThreadStateFeature;
  transcript: ClaudeTranscriptAdapter;
  signal: AbortSignal;
  observe: (facts: WorkbenchProviderObservation) => Promise<unknown>;
  broadcast: (notification: WorkbenchTranscriptNotification) => void;
  buildInstructions(input: ClaudeInstructionInput): Promise<string>;
  /** Admit pending agent context (including activated skill bodies) at an input boundary; live turns receive it through `context.inject`. */
  collectInputContext(threadId: WorkbenchThreadId, trigger: WorkbenchContextTrigger, signal: AbortSignal): Promise<void>;
  /** The model's native window every launch runs at; null keeps Claude's own window. */
  nativeContextWindow(model: string): Promise<number | null>;
  /** Claude's real data root holding native session logs; defaults to the daemon user's root. */
  claudeDataRoot?: string;
}

export default class ClaudeThreadOperations implements WorkbenchProviderThreads {
  private readonly live = new Map<WorkbenchThreadId, ClaudeLiveTurn>();
  private readonly scopes = new Map<string, ClaudeLiveTurn>();
  private readonly pending = new Set<Promise<void>>();
  private readonly usageHydrator: TurnUsageHydrator;
  private readonly sessionLog: ClaudeSessionLog;

  constructor(private readonly options: ClaudeThreadOperationsOptions) {
    this.sessionLog = new ClaudeSessionLog(options.claudeDataRoot ?? ClaudeConfigView.dataRoot());
    const sessionUsage = new ClaudeSessionUsage(this.sessionLog, logProcess);
    this.usageHydrator = new TurnUsageHydrator({
      signal: options.signal,
      derive: async threadId => {
        const identity = await this.identity(threadId);
        const binding = identity.bindings.find(value => value.harness === "claude");
        if (!binding) throw new Error("Claude thread has no native session identity.");
        const { turns } = await this.read(identity.threadId);
        const usages = await sessionUsage.read({
          threadId: identity.threadId, sessionId: binding.nativeThreadId,
          turns: turns.map(turn => ({ id: WorkbenchTurnIdSchema.parse(turn.id), startedAt: turn.startedAt })),
        });
        return usages && { threadId: identity.threadId, usages };
      },
      record: (threadId, usage, observedAt) => this.options.transcript.recordTurnUsage(threadId, usage.turnId, {
        model: usage.model, mixedModels: usage.mixedModels, cumulative: usage.cumulative, observedAt,
      }),
    });
  }

  hasPendingWork() { return this.pending.size > 0 || this.live.size > 0 || this.usageHydrator.hasPendingWork(); }

  /** Harness restart or daemon shutdown: interrupt every live turn and publish its settlement. */
  async interruptAll() {
    await Promise.all([...this.live.values()].map(runtime => runtime.interrupt()));
    await Promise.all(this.pending);
  }

  /** Stop live turns at a message boundary; their processes keep running for the next bridge generation. */
  async pause(): Promise<ClaudeTurnHandoff[]> {
    const turns = [...this.live.values()];
    await Promise.all(turns.map(turn => turn.pause()));
    return turns.flatMap(turn => {
      const snapshot = turn.snapshot();
      const transcript = snapshot && this.options.transcript.captureTurn(snapshot.turnId);
      if (snapshot && !transcript) logProcess({ source: "CLAUDE", subject: `paused turn ${snapshot.turnId.slice(0, 8)}`, status: "lost", detail: "no transcript scope" });
      return snapshot && transcript ? [{ turn: snapshot, transcript }] : [];
    });
  }

  /** Rollback after pause(): this generation keeps reading its own turns. */
  resume() {
    for (const turn of this.live.values()) this.track(turn.continue());
  }

  /**
   * Continue turns a previous bridge generation paused, over the sessions the harness kept alive. A database reload
   * hands this generation identities that never admitted those turns, so each is re-admitted before it resumes.
   */
  async adopt(handoffs: readonly ClaudeTurnHandoff[]) {
    await Promise.all(handoffs.map(({ turn }) => this.readmitTurn(turn.threadId, turn.turnId)));
    for (const { turn: snapshot, transcript } of handoffs) {
      this.options.transcript.restoreTurn(transcript);
      const session = this.options.sessions.get(snapshot.scope);
      if (!session) logProcess({ source: "CLAUDE", subject: `live turn ${snapshot.turnId.slice(0, 8)}`, status: "lost", detail: "its process did not survive the reload" });
      const live = ClaudeLiveTurn.restore(snapshot, {
        session: session ?? ENDED_CLAUDE_SESSION,
        ...this.collaborators(snapshot.threadId, snapshot.turnId, snapshot.scope),
      });
      this.live.set(snapshot.threadId, live);
      this.scopes.set(snapshot.scope, live);
      this.track(live.continue());
    }
  }

  /** Bridge retirement: release this generation without interrupting turns the harness still owns. */
  async dispose() {
    await this.pause();
    await Promise.all(this.pending);
    await this.usageHydrator.settle();
  }

  /** A turn the identities cannot re-admit still resumes; only lookups that need its admission degrade. */
  private async readmitTurn(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId) {
    try {
      if (await this.options.identities.resolveTurn({ threadId, turnId })) return;
      logProcess({ source: "CLAUDE", subject: `adopted turn ${turnId.slice(0, 8)} identity re-admission`, status: "failed", detail: "not stored" });
    } catch (error) {
      logProcess({ source: "CLAUDE", subject: `adopted turn ${turnId.slice(0, 8)} identity re-admission`, status: "failed", error });
    }
  }

  private collaborators(threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, scope: string) {
    return {
      transcript: this.options.transcript,
      usageChanged: () => this.refreshUsage(threadId),
      observe: this.options.observe,
      broadcast: this.options.broadcast,
      readTurn: async () => (await this.read(threadId)).turns.find(turn => turn.id === turnId) ?? null,
      release: async () => {
        if (this.live.get(threadId)?.turnId === turnId) this.live.delete(threadId);
        if (this.scopes.get(scope)?.turnId === turnId) this.scopes.delete(scope);
      },
    };
  }

  /**
   * Workbench compacts at the thread's current selected window, so Claude always runs at the model's native one; launching with it
   * keeps the reported window true from the first model round.
   */
  private async launchContextWindow(model: string | null | undefined) {
    return model ? await this.options.nativeContextWindow(model) : null;
  }

  private track(task: Promise<void>) {
    if (this.pending.has(task)) return;
    this.pending.add(task);
    void task.then(
      () => { this.pending.delete(task); },
      error => {
        this.pending.delete(task);
        logProcess({ source: "CLAUDE", subject: "transcript settlement", status: "failed", error });
      },
    );
  }

  /** Billing usage comes from Claude's own session log, which survives reloads, interrupts, and compaction. */
  private refreshUsage(threadId: WorkbenchThreadId) {
    void this.usageHydrator.hydrate(threadId).catch((error: unknown) => {
      if (this.options.signal.aborted) return;
      logProcess({ source: "CLAUDE", subject: "session usage hydration", status: "failed", error });
    });
  }

  resolveScope(scope: string) {
    const runtime = this.sessionTurn(scope);
    if (!runtime) throw new Error("Claude MCP client scope is not active.");
    return runtime;
  }

  /** The live turn running in a session scope; null once it settled or before this generation adopted it. */
  sessionTurn(scope: string) {
    return this.scopes.get(scope) ?? null;
  }

  readonly context: WorkbenchProviderContext = {
    inject: async (input, signal) => {
      signal?.throwIfAborted();
      const identity = await this.identity(input.threadId);
      const runtime = this.live.get(identity.threadId);
      if (!runtime) return "unsupported";
      runtime.inject(input.text);
      return "admitted";
    },
  };

  /** Screenshots reach the model as an image in the live turn they target. */
  readonly browse: WorkbenchProviderBrowse = {
    screenshot: async input => {
      const identity = await this.identity(input.threadId);
      const runtime = this.live.get(identity.threadId);
      if (!runtime) throw new Error("Claude screenshot delivery needs an active turn on this thread.");
      if (runtime.turnId !== input.turnId) throw new Error("Claude screenshot targeted a different turn.");
      runtime.injectContent([
        { type: "text", text: createAgentScreenshotSteerText({ hidden: input.hidden }) },
        claudeImageBlock(input.imageUrl),
      ]);
      await this.options.transcript.recordScreenshotSteer(identity.threadId, runtime.turnId, input.imageUrl, input.hidden === true);
      return { kind: "injected", acceptedAt: Date.now(), turnId: runtime.turnId };
    },
  };

  readonly history = {
    materialize: async (threadId: string, turnId: string | null, signal: AbortSignal) => {
      signal.throwIfAborted();
      await this.options.reconciliation.reconcile({
        threadId, target: turnId ? { mode: "exact", turnId } : { mode: "latest" }, refresh: false, explicit: true,
      }, signal);
    },
  };

  readonly interactions: WorkbenchProviderInteractions = {
    pending: async () => [],
    canDeliver: async (threadId, requestKey) => this.options.questionnaires.canDeliver(
      WorkbenchThreadIdSchema.parse(threadId), requestKey,
    ),
    deliver: async input => Boolean(await this.options.questionnaires.deliver({
      ...input, threadId: WorkbenchThreadIdSchema.parse(input.threadId),
    })),
    interruptRetaining: async (input, isCurrent) => this.options.questionnaires.interruptRetainingQuestionnaire(
      WorkbenchThreadIdSchema.parse(input.threadId), input.requestKey,
      async () => {
        if (!await isCurrent()) return false;
        const runtime = this.live.get(WorkbenchThreadIdSchema.parse(input.threadId));
        if (runtime) await runtime.interrupt();
        return isCurrent();
      },
    ),
    respond: async () => { throw new Error("Claude does not own provider-native questionnaire responses."); },
    supplement: async input => {
      await this.submit({
        threadId: input.threadId, clientMessageId: input.clientMessageId,
        input: input.input, intent: "steer", expectedTurnId: input.turnId,
      });
    },
    record: async entry => {
      await this.options.transcript.recordQuestionnaire(entry);
      return {};
    },
  };

  async create(input: Parameters<WorkbenchProviderThreads["create"]>[0]) {
    const project = input.projectLocation
      ? await this.options.projects.resolveProjectById(input.projectLocation.id)
      : (await this.options.projects.resolveAgentEndpointProjectFromCwd(
        input.cwd, { endpointName: "Claude provider thread admission" },
      )).project;
    if (project.rootPath !== input.cwd) throw new Error("Claude creation target disagrees with its project.");
    const sessionId = randomUUID();
    const threadId = await this.options.transcript.create(sessionId, input.cwd, {
      id: project.id, rootPath: project.rootPath,
      ...(input.projectLocation?.launchId ? { launchId: input.projectLocation.launchId } : {}),
    });
    const thread = await this.read(threadId);
    await this.options.state.installCreatedProfile("claude", thread, input.profile);
    return thread;
  }

  async list(input: Parameters<WorkbenchProviderThreads["list"]>[0]) {
    const sessions = await listSessions({ dir: input.cwd, limit: input.limit ?? 50 });
    const data = [];
    for (const session of sessions) {
      const identity = await this.options.identities.resolveNative({
        harness: "claude", nativeLocation: input.cwd,
        nativeThreadId: NativeThreadIdSchema.parse(session.sessionId),
      });
      if (identity) data.push(this.withLiveStatus(await this.options.reader.readListing(identity.threadId)));
    }
    return { data, nextCursor: null };
  }

  async read(threadId: string) {
    const identity = await this.identity(threadId);
    return this.withLiveStatus((await this.options.reader.readPage({ threadId: identity.threadId, cursor: null })).thread);
  }

  // Live turns are this owner's runtime fact. Saved thread state can lag acceptance, and a
  // reconciliation snapshot must never report a running turn as inactive.
  private withLiveStatus(thread: Awaited<ReturnType<WorkbenchTranscriptReader["readListing"]>>) {
    return this.live.has(WorkbenchThreadIdSchema.parse(thread.id)) && thread.status !== "active:waitingOnUserInput"
      ? { ...thread, status: "active" as const }
      : thread;
  }

  async readLatest(threadId: string) { return this.read(threadId); }
  async latestTurn(threadId: string) {
    return await this.options.reader.latestTurn((await this.identity(threadId)).threadId);
  }
  async admitTurn(threadId: string) { await this.read(threadId); }

  /** Slow submits keep the sender's composer locked; their log names which step waited. */
  async submit(input: Parameters<WorkbenchProviderThreads["submit"]>[0]) {
    return await withSlowPhaseLog({ source: "CLAUDE", subject: `thread ${input.threadId.slice(0, 8)} submit` },
      mark => this.submitTimed(input, mark));
  }

  private async submitTimed(input: Parameters<WorkbenchProviderThreads["submit"]>[0], mark: (phase: string) => void) {
    this.options.signal.throwIfAborted();
    const identity = await this.identity(input.threadId);
    mark("identity");
    const content = await claudePromptContent(input.input);
    mark("content");
    const binding = identity.bindings.find(value => value.harness === "claude");
    if (!binding) throw new Error("Claude thread has no native session identity.");
    for (;;) {
      let runtime = this.live.get(identity.threadId);
      if (runtime && !runtime.acceptingInput) {
        await runtime.whenSettled();
        mark("previous-turn-settle");
        runtime = this.live.get(identity.threadId);
      }
      if (!runtime) break;
      if (input.intent === "newTurn") throw new Error("Claude turn is already active.");
      if ("expectedTurnId" in input && input.expectedTurnId && input.expectedTurnId !== runtime.turnId) {
        throw new Error("Claude steer targeted a different turn.");
      }
      const itemId = WorkbenchItemIdSchema.parse(randomUUID());
      const entry = {
        threadId: identity.threadId, turnId: runtime.turnId, itemId, entryKey: itemId,
        input: toWorkbenchThreadUserInput(input.input), status: "pending" as const, attemptedAt: Date.now(), resolvedAt: null,
        requestId: null, canonicalItemId: null, clientUserMessageId: input.clientMessageId,
        dispatchSequence: null, error: null,
      };
      // Held in canonical history before delivery, so a dying process cannot take the steer with it.
      await this.options.transcript.recordSteer(entry);
      mark("steer-record");
      if (runtime.steer(entry, content)) {
        await this.collectInputContext(identity.threadId, "steer");
        mark("steer-context");
        return { kind: "steered" as const, turnId: runtime.turnId };
      }
      // The turn ended while this steer was held, so it arrives after that turn like any later message.
      await this.options.transcript.recordSteer({ ...entry, status: "dismissed", resolvedAt: Date.now() });
      mark("steer-refused");
    }
    const thread = await this.read(identity.threadId);
    // A fresh session a compaction reserved has no native history yet; its first launch creates it.
    const nativeHistoryExists = !binding.pending && Boolean(thread.turns.at(-1));
    if (nativeHistoryExists && !await getSessionInfo(binding.nativeThreadId, { dir: binding.nativeLocation })) {
      throw new Error("Claude native session history is unavailable for continuation.");
    }
    mark("history");
    const projectId = ProjectIdSchema.parse(identity.projectId);
    const entry = await this.options.state.controller.getCanonicalThreadEntry(projectId, identity.threadId);
    const launch = (applied: WorkbenchComposerProfileTargetSelection | null) => this.launchTurn({
      identity, projectId, binding, thread, nativeHistoryExists, input, content,
      subagentName: getManagedSubagentName(entry), applied, mark,
    });
    // A thread with no saved selection, and no linked subagent profile to recover one from, keeps Claude's own defaults.
    if (!entry || entry.entryKind === "draft" || (!entry.profile && !(entry.entryKind === "subagent" && entry.profileId))) {
      return await launch(null);
    }
    const admitted = await this.options.state.controller.withComposerProfileAdmission(
      { kind: "thread", projectId, threadId: identity.threadId }, "claude",
      async ({ selection }) => ({ accepted: true, result: await launch(selection) }), this.options.signal,
    );
    const warnings = [admitted.result.warning, admitted.profilePersistenceError].filter((warning): warning is string => Boolean(warning));
    return { ...admitted.result, ...(warnings.length ? { warning: warnings.join(" ") } : {}) };
  }

  /** Launch one new turn with the profile its admission resolved; null launches with Claude's own defaults. */
  private async launchTurn({ identity, projectId, binding, thread, nativeHistoryExists, input, content, subagentName, applied, mark }: {
    identity: Awaited<ReturnType<ClaudeThreadOperations["identity"]>>;
    projectId: ProjectId;
    binding: Awaited<ReturnType<ClaudeThreadOperations["identity"]>>["bindings"][number];
    thread: Awaited<ReturnType<ClaudeThreadOperations["read"]>>;
    nativeHistoryExists: boolean;
    input: Parameters<WorkbenchProviderThreads["submit"]>[0];
    content: Awaited<ReturnType<typeof claudePromptContent>>;
    subagentName: string | null;
    applied: WorkbenchComposerProfileTargetSelection | null;
    mark: (phase: string) => void;
  }) {
    const settings = applied?.settings ?? null;
    const contextWindow = await this.launchContextWindow(settings?.model);
    const instructionInput = this.instructionInputFor(identity, binding, settings, input.context ?? {}, subagentName);
    const instructions = await this.options.buildInstructions(instructionInput);
    if (!instructions.trim()) throw new Error("Claude managed instructions are unavailable.");
    mark("instructions");
    const sdkContent = nativeHistoryExists && followsClaudeInterruption(thread)
      ? prefixClaudePrompt(CLAUDE_INTERRUPTION_NOTICE, content) : content;
    const { model } = instructionInput;
    const effort = claudeEffort(settings?.reasoningEffort);
    const executable = this.options.resolveExecutable();
    const usage = (await this.options.transcript.readContextUsage(identity.threadId))?.tokenUsage ?? null;
    // Earlier turns a reload killed never settled their usage; the log still has their calls.
    if (nativeHistoryExists) this.refreshUsage(identity.threadId);
    const turnId = await this.options.transcript.startTurn({
      threadId: identity.threadId, sessionId: binding.nativeThreadId, cwd: binding.nativeLocation,
      clientMessageId: input.clientMessageId, content: toWorkbenchThreadUserInput(input.input),
    });
    mark("turn-start");
    const scope = randomUUID();
    const endpoint = createWorkbenchMcpEndpointUrl(this.options.daemonOrigin, {
      provider: "claude", client: scope,
      projectLocal: isSamePath(binding.nativeLocation, this.options.workbenchRoot),
      subagent: Boolean(instructionInput.subagentName),
    });
    const fakeEndpoint = process.env.WORKBENCH_CLAUDE_FAKE_ENDPOINT;
    const { sessions } = this.options;
    let session: Awaited<ReturnType<ClaudeSessionHost["launch"]>>;
    try {
      // Hooks still run under bypassPermissions: the plain-text hint and claim-gated edits. The host forwards them by
      // scope to whichever bridge generation is attached, so a session outliving this one never holds its code.
      session = await sessions.launch({
        scope, captureStderr: Boolean(fakeEndpoint),
        options: viewEnv => ({
          cwd: binding.nativeLocation,
          pathToClaudeCodeExecutable: executable,
          ...(nativeHistoryExists ? { resume: binding.nativeThreadId } : { sessionId: binding.nativeThreadId }),
          ...(model ? { model } : {}),
          ...(effort ? { effort } : {}),
          env: claudeEnvironment(fakeEndpoint, viewEnv, contextWindow, effort),
          settingSources: [],
          // Workbench owns compaction: it hands the thread to a fresh session before the window fills.
          settings: {
            autoCompactEnabled: false, idleCompaction: false,
            ...(settings?.serviceTier === "fast" ? { fastMode: true } : {}),
          },
          skills: [],
          systemPrompt: { type: "custom", prompt: instructions, snapshot: false },
          tools: ["Read", "Edit", "Write"],
          disallowedTools: [
            "Bash", // wb shell (via codex)
            "Glob", // wb rg (via codex)
            "Grep", // wb rg (via codex)
            "NotebookEdit", "Agent", "Task",
            "Skill", // wb skill
            "AskUserQuestion", // wb request_user_input
          ],
          permissionMode: "bypassPermissions",
          allowDangerouslySkipPermissions: true,
          mcpServers: { wb: { type: "http", url: endpoint.href, alwaysLoad: true } },
          includePartialMessages: true,
          // Workbench composes every prompt: the CLI must not dispatch slash commands or expand `@path`. Slash-led
          // queued input would otherwise wait for the turn to end instead of folding in as a steer.
          verbatimPrompts: true,
          // Replay acknowledgements mark when a queued steer is folded into the conversation.
          extraArgs: { "replay-user-messages": null },
        }),
      });
    } catch (error) {
      await this.options.transcript.settleTurn(turnId, "failed");
      throw error;
    }
    mark("session-launch");
    const live = new ClaudeLiveTurn({
      session, scope, cwd: binding.nativeLocation, projectId,
      threadId: identity.threadId, turnId, usage, contextWindow,
      ...this.collaborators(identity.threadId, turnId, scope),
    });
    this.live.set(identity.threadId, live);
    this.scopes.set(scope, live);
    // The registered runtime takes injected context ahead of its first prompt.
    await this.collectInputContext(identity.threadId, "start");
    const started = await live.start(sdkContent);
    mark("prompt-start");
    this.track(started.task);
    const turn = (await this.read(identity.threadId)).turns.find(value => value.id === turnId);
    mark("turn-read");
    if (!turn) throw new Error("Claude turn admission did not materialise a turn.");
    const warnings = started.warning ? [started.warning] : [];
    try {
      if (applied) await this.options.state.recordAppliedTurnProfile(identity.threadId, turnId, applied);
    } catch (error) {
      const warning = `Turn accepted, but its profile history could not be saved: ${
        error instanceof Error ? error.message.slice(0, 300) : "unknown failure"
      }`;
      logProcess({ source: "CLAUDE", subject: "turn start", status: "warning", detail: warning });
      warnings.push(warning);
    }
    return { kind: "started" as const, turn, ...(warnings.length ? { warning: warnings.join(" ") } : {}) };
  }

  async messageAgent(input: Parameters<WorkbenchProviderThreads["messageAgent"]>[0]) {
    const result = await this.submit({
      threadId: input.threadId, clientMessageId: randomUUID(),
      input: [{ type: "text", text: createWorkbenchAgentMessageText(input.message), text_elements: [] }],
      intent: "continue", context: input.context,
    });
    return { kind: result.kind, turnId: result.kind === "started" ? result.turn.id : result.turnId };
  }

  async rename(threadId: string, title: string) {
    const identity = await this.identity(threadId);
    const binding = identity.bindings.find(value => value.harness === "claude");
    if (!binding) throw new Error("Claude thread has no native session identity.");
    const thread = await this.read(threadId);
    const written = writtenSession(identity);
    if (written) await renameSession(written.nativeThreadId, title, { dir: written.nativeLocation });
    // Public thread timestamps are seconds; canonical transcript observations use integer milliseconds.
    const createdAt = Math.round(thread.createdAt * 1000);
    try {
      await this.options.transcript.rename(identity.threadId, {
        id: identity.projectId, rootPath: identity.projectRoot, createdAt,
      }, title);
    } catch (error) {
      const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
      logProcess({ source: "CLAUDE", subject: "title transcript", status: "failed", error: cause });
      throw error;
    }
    await this.options.identities.observe({
      native: { harness: "claude", nativeLocation: binding.nativeLocation,
        nativeThreadId: NativeThreadIdSchema.parse(binding.nativeThreadId) },
      projectId: ProjectIdSchema.parse(identity.projectId), projectRoot: identity.projectRoot,
      title, createdAt, updatedAt: Date.now(), activityAt: Date.now(),
    });
  }

  /**
   * A new Claude session id in the folder the thread runs in, whichever provider runs it now; the CLI creates its log at the first
   * launch, with that launch's instructions.
   */
  async replaceSession(threadId: string) {
    const identity = await this.identity(threadId);
    if (this.live.has(identity.threadId)) throw new Error("Claude cannot change sessions during an active turn.");
    const binding = identity.bindings[0];
    if (!binding) throw new Error("The thread has no native session identity.");
    // An unused fresh session from an earlier compaction is superseded by this one.
    if (binding.pending) await this.options.identities.releaseReplacementBinding({ threadId: identity.threadId, native: binding });
    await this.options.identities.reserveReplacementBinding({
      threadId: identity.threadId,
      native: { harness: "claude", nativeLocation: binding.nativeLocation, nativeThreadId: NativeThreadIdSchema.parse(randomUUID()) },
      reservedAt: Date.now(),
    });
  }

  /** A session that never ran a turn has no log yet; its first turn starts at `location` anyway. */
  async relocate(threadId: string, location: string) {
    const identity = await this.identity(threadId);
    const binding = identity.bindings.find(value => value.harness === "claude");
    if (!binding) throw new Error("Claude thread has no native session identity.");
    if (await this.sessionLog.locate(binding.nativeThreadId)) await this.sessionLog.ensureAt(binding.nativeThreadId, location);
    return location;
  }

  async delete(threadId: string) {
    const identity = await this.identity(threadId);
    if (!identity.bindings.some(value => value.harness === "claude")) throw new Error("Claude thread has no native session identity.");
    const written = writtenSession(identity);
    if (written) await deleteSession(written.nativeThreadId, { dir: written.nativeLocation });
  }

  async interrupt(threadId: string) {
    const runtime = this.live.get(WorkbenchThreadIdSchema.parse(threadId));
    if (!runtime) return;
    await runtime.interrupt();
  }

  /** Live while a runtime drives it, or while this daemon still admits, launches or settles its transcript scope. */
  async isTurnLive(threadId: string, turnId: string) {
    return this.live.get(WorkbenchThreadIdSchema.parse(threadId))?.turnId === turnId
      || this.options.transcript.ownsTurn(WorkbenchTurnIdSchema.parse(turnId));
  }

  async materialize(threadId: string, _turnIds: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    await this.read(threadId);
  }

  /** Claude history is recorded live; only an explicit demand re-reads a settled turn from its session log. */
  async reconcile(input: Parameters<WorkbenchProviderThreads["reconcile"]>[0], signal: AbortSignal) {
    signal.throwIfAborted();
    if (input.explicit && input.target.mode !== "previous") {
      const turnId = await this.recoverFromSessionLog(input.threadId, input.target, input.gapIds, signal);
      return { turnIds: [turnId], exhausted: true };
    }
    const target = input.target;
    if (target.mode === "latest") {
      const latest = await this.latestTurn(input.threadId);
      return { turnIds: latest ? [latest.id] : [], exhausted: true };
    }
    const { turns } = await this.read(input.threadId);
    const turn = target.mode === "exact" ? turns.find(value => value.id === target.turnId)
      : turns.findLast(value => value.id !== target.beforeTurnId);
    return { turnIds: turn ? [turn.id] : [], exhausted: true };
  }

  /** The newest refusal in the thread's latest turn, read from its native session log. */
  async latestStop(threadId: string, signal: AbortSignal) {
    const identity = await this.identity(threadId);
    const turn = (await this.options.reader.catalog(identity.threadId))?.turns
      .filter(candidate => candidate.harness_id === "claude" && candidate.started_at !== null)
      .sort((left, right) => left.turn_index - right.turn_index).at(-1);
    if (!turn?.started_at) return null;
    return await readClaudeSessionLatestStop(this.sessionLog, turn.native_thread_id, turn.started_at, signal);
  }

  private async recoverFromSessionLog(
    threadId: string,
    target: Exclude<Parameters<WorkbenchProviderThreads["reconcile"]>[0]["target"], { mode: "previous" }>,
    gapIds: readonly string[],
    signal: AbortSignal,
  ) {
    const identity = await this.identity(threadId);
    const turns = (await this.options.reader.catalog(identity.threadId))?.turns
      .filter(turn => turn.harness_id === "claude").sort((left, right) => left.turn_index - right.turn_index) ?? [];
    const index = target.mode === "latest" ? turns.length - 1
      : turns.findIndex(turn => turn.id === target.turnId || turn.native_turn_id === target.turnId);
    const turn = turns[index];
    if (!turn?.native_turn_id || turn.started_at === null) throw new Error("Claude recovery has no recorded native turn.");
    if (turn.state === "admitted" || turn.state === "inProgress" || this.live.get(identity.threadId)?.turnId === turn.id) {
      throw new Error("Claude recovery needs a settled turn.");
    }
    const file = await this.sessionLog.locate(turn.native_thread_id);
    if (!file) throw new Error("Claude session log for this thread is unavailable.");
    const next = turns.slice(index + 1).find(candidate => candidate.native_thread_id === turn.native_thread_id && candidate.started_at !== null);
    const records = await this.sessionLog.read(file, { from: turn.started_at, until: next?.started_at ?? Number.POSITIVE_INFINITY }, signal);
    signal.throwIfAborted();
    await this.options.transcript.recoverTurn({
      kind: "turn", threadId: identity.threadId, turnId: WorkbenchTurnIdSchema.parse(turn.id), turnIndex: turn.turn_index,
      harnessId: "claude", nativeLocation: turn.native_location, nativeThreadId: NativeThreadIdSchema.parse(turn.native_thread_id),
      nativeTurnId: NativeTurnIdSchema.parse(turn.native_turn_id), state: turn.state, createdAt: turn.created_at,
      startedAt: turn.started_at, endedAt: turn.ended_at, durationMs: turn.duration_ms,
    }, records, { gapIds, explicit: true });
    return turn.id;
  }

  private async identity(threadId: string) {
    const identity = await this.options.identities.resolve({
      threadId: ThreadReferenceSchema.parse(threadId), harness: "claude",
    });
    if (!identity) throw new Error("Claude thread identity is unavailable.");
    return identity;
  }

  private instructionInputFor(
    identity: ClaudeIdentity,
    binding: ClaudeIdentity["bindings"][number],
    settings: { model?: string | null; agentPath?: string | null } | null | undefined,
    context: Pick<WorkbenchMessageContext, "workflowIds">,
    subagentName: string | null = null,
  ): ClaudeInstructionInput {
    return {
      cwd: binding.nativeLocation, projectId: identity.projectId, threadId: identity.threadId,
      model: settings?.model ?? null, agentPath: settings?.agentPath ?? null,
      workflowIds: context.workflowIds ?? [],
      subagentName,
    };
  }

  /** Accepted input is never undone because background context could not be collected. */
  private async collectInputContext(threadId: WorkbenchThreadId, trigger: WorkbenchContextTrigger) {
    try {
      await this.options.collectInputContext(threadId, trigger, this.options.signal);
    } catch (error) {
      logProcess({ source: "CLAUDE", subject: "input-time agent context collection", status: "failed", error });
    }
  }
}

type ClaudeIdentity = Awaited<ReturnType<ClaudeThreadOperations["identity"]>>;

/**
 * The newest Claude session that ran a turn. The CLI writes a session's log only at its first launch, so a pending binding
 * (fresh thread, or compaction replacement awaiting its first turn) has no native session to rename or delete.
 */
function writtenSession(identity: ClaudeIdentity) {
  return identity.bindings.find(value => value.harness === "claude" && !value.pending) ?? null;
}
