/*
 * Exports:
 * - AntigravityTurnHandoff: one paused live turn's turn and transcript state for the next bridge generation.
 * - AntigravityThreadOperationsOptions: bind harness-owned `agy acp` processes to Workbench identity, state, lifecycle publication,
 *   approvals and managed MCP.
 * - default AntigravityThreadOperations: own Antigravity admission, one `agy acp` process per thread session (opened by
 *   `session/new` or `session/resume`, configured by `session/set_config_option`, reaching `wb` through its own home view's
 *   mcp_config.json), the reader that routes each process's messages and names updates it cannot read,
 *   steers, interruption, reload handoff, native `/compact`, and the live turn behind an MCP scope.
 */
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { logProcess } from "workbench-shared/process/process-log";
import { getManagedSubagentName } from "workbench-shared/workbench/thread/thread-state";
import { isSamePath } from "workbench-shared/same-path";
import { createWorkbenchMcpEndpointUrl } from "workbench-shared/workbench/mcp/workbench-mcp-endpoint";
import {
  NativeThreadIdSchema, ProjectIdSchema, ThreadReferenceSchema, WorkbenchItemIdSchema, WorkbenchThreadIdSchema, WorkbenchTurnIdSchema,
  type ProjectId, type WorkbenchThreadId, type WorkbenchTurnId,
} from "workbench-shared/workbench/identity";
import type { WorkbenchComposerProfileTargetSelection } from "workbench-shared/types";
import type { WorkbenchProviderContext } from "workbench-shared/workbench/provider/provider-context";
import { toWorkbenchThreadUserInput } from "workbench-shared/workbench/provider/provider-input";
import type { WorkbenchProviderInteractions } from "workbench-shared/workbench/provider/provider-interaction";
import type { WorkbenchProviderObservation, WorkbenchTranscriptNotification } from "workbench-shared/workbench/provider/provider-observation";
import type { WorkbenchProviderThreads } from "workbench-shared/workbench/provider/provider-thread";
import { createWorkbenchAgentMessageText } from "workbench-shared/workbench/thread/thread-agent-message";
import type WorkbenchProjectCatalogController from "../../project/WorkbenchProjectCatalogController";
import type WorkbenchQuestionnaireController from "../../interactions/WorkbenchQuestionnaireController";
import type WorkbenchApprovalController from "../../interactions/WorkbenchApprovalController";
import type { WorkbenchPatchClaimCheck } from "../provider-execution";
import type WorkbenchThreadIdentityController from "../../thread/WorkbenchThreadIdentityController";
import type WorkbenchThreadStateFeature from "../../thread/WorkbenchThreadStateFeature";
import type WorkbenchTranscriptReader from "../../transcript/WorkbenchTranscriptReader";
import type WorkbenchTranscriptReconciliationController from "../../transcript/WorkbenchTranscriptReconciliationController";
import withSlowPhaseLog from "../../lib/slow-phase-log";
import AcpClient, {
  AcpSessionNotificationSchema, AcpSessionUpdateSchema, configValues, readConfigOptions,
  type AcpConfigOption, type AcpInitializeResponse, type AcpSessionMeta, type AcpSessionSetup,
} from "./acp-protocol";
import { antigravityAcpArgs, antigravityEnvironment, authenticateAntigravity } from "./antigravity-process";
import { ANTIGRAVITY_COMPACTION_INPUT, antigravityPromptContent, isAntigravityCompactionInput } from "./antigravity-prompt-content";
import AntigravityLiveTurn, { type AntigravityLiveTurnSnapshot } from "./AntigravityLiveTurn";
import type AntigravitySessionHost from "./AntigravitySessionHost";
import type { AntigravityProcess } from "./AntigravitySessionHost";
import type AntigravityTranscriptAdapter from "./AntigravityTranscriptAdapter";
import type { AntigravityTranscriptTurnState } from "./AntigravityTranscriptAdapter";

export interface AntigravityTurnHandoff {
  turn: AntigravityLiveTurnSnapshot;
  transcript: AntigravityTranscriptTurnState;
}

export interface AntigravityThreadOperationsOptions {
  daemonOrigin: string;
  /** Workbench repository root; turns there list its root-only MCP tools. */
  workbenchRoot: string;
  /** Folder for agy's own logs. */
  logRoot: string;
  sessions: AntigravitySessionHost;
  /** Workbench-installed `agy` executable; throws when it isn't installed. */
  resolveExecutable: () => string;
  /** The thread's view of the user's agy home, refreshed to name this process's `wb` endpoint. */
  prepareThreadHome: (threadId: string, wbUrl: string) => Promise<string>;
  identities: WorkbenchThreadIdentityController;
  projects: WorkbenchProjectCatalogController;
  questionnaires: WorkbenchQuestionnaireController;
  approvals: () => Pick<WorkbenchApprovalController, "open" | "close">;
  /** The thread's claims, which decide agy's file edits. */
  checkFileClaims: WorkbenchPatchClaimCheck;
  reader: WorkbenchTranscriptReader;
  reconciliation: Pick<WorkbenchTranscriptReconciliationController, "reconcile">;
  state: WorkbenchThreadStateFeature;
  transcript: AntigravityTranscriptAdapter;
  signal: AbortSignal;
  observe: (facts: WorkbenchProviderObservation) => Promise<unknown>;
  broadcast: (notification: WorkbenchTranscriptNotification) => void;
  /** Workbench's self-prompted instructions (wb tool mechanics, workflow, packs, missing project pieces) appended to agy's own system prompt. */
  buildAppend(input: {
    cwd: string; projectId: string; threadId: string; model: string | null; subagentName: string | null;
    /** The opening message's workflows; absent, the thread's own apply. */
    workflowIds?: readonly string[];
  }): Promise<string>;
}

/** A session advertises its slash commands shortly after it opens (t3code waits the same way before `/compact`). */
const COMMANDS_WAIT_MS = 5_000;
const ACP_CLIENT_VERSION = "1";

/** `_meta.antigravity` as t3code builds it (`antigravitySessionMeta`); `wb` is a config server, so no client server needs eager loading. */
function sessionMeta(initialized: AcpInitializeResponse, append: string): AcpSessionMeta | undefined {
  const extension = initialized.agentCapabilities?._meta?.antigravity;
  const prompt = extension && typeof extension === "object" ? (extension as { systemPrompt?: { append?: unknown } }).systemPrompt : undefined;
  return append && prompt?.append === true ? { antigravity: { systemPrompt: { append } } } : undefined;
}

export default class AntigravityThreadOperations implements WorkbenchProviderThreads {
  private readonly live = new Map<WorkbenchThreadId, AntigravityLiveTurn>();
  /** Live turns by their process's MCP scope. */
  private readonly scopes = new Map<string, AntigravityLiveTurn>();
  /** Readers of live processes, by process scope; each is paused on bridge handoff. */
  private readonly readers = new Map<string, { stop: AbortController; done: Promise<void> }>();
  private readonly pending = new Set<Promise<void>>();
  private readonly opening = new Map<WorkbenchThreadId, Promise<AntigravityProcess>>();
  private readonly unreadUpdates = new Set<string>();
  /** A native compaction waiting for its session's slash commands, by process scope. */
  private readonly commandWaiters = new Map<string, () => void>();

  constructor(private readonly options: AntigravityThreadOperationsOptions) {}

  hasPendingWork() { return this.pending.size > 0 || this.live.size > 0; }

  async interruptAll() {
    await Promise.all([...this.live.values()].map(turn => turn.interrupt()));
    await Promise.all(this.pending);
  }

  /** Stop reading at a message boundary; processes and their buffered messages stay for the next generation. */
  async pause(): Promise<AntigravityTurnHandoff[]> {
    await this.stopReaders();
    return [...this.live.values()].flatMap(turn => {
      const snapshot = turn.snapshot();
      const transcript = snapshot && this.options.transcript.captureTurn(snapshot.turnId);
      return snapshot && transcript ? [{ turn: snapshot, transcript }] : [];
    });
  }

  resume() {
    for (const process of this.options.sessions.all()) this.listen(process);
  }

  async adopt(handoffs: readonly AntigravityTurnHandoff[]) {
    for (const { turn: snapshot, transcript } of handoffs) {
      const process = this.options.sessions.get(snapshot.threadId);
      if (!process) {
        logProcess({ source: "ANTIGRAVITY", subject: `live turn ${snapshot.turnId.slice(0, 8)}`, status: "lost", detail: "its process did not survive the reload" });
        continue;
      }
      this.options.transcript.restoreTurn(transcript);
      const live = AntigravityLiveTurn.restore(snapshot, this.collaborators(process, snapshot.threadId, snapshot.turnId, snapshot.scope));
      this.register(live);
    }
    this.resume();
  }

  async dispose() {
    await this.pause();
    await Promise.all(this.pending);
  }

  private async stopReaders() {
    const readers = [...this.readers.values()];
    this.readers.clear();
    for (const reader of readers) reader.stop.abort();
    await Promise.all(readers.map(reader => reader.done));
  }

  private register(live: AntigravityLiveTurn) {
    this.live.set(live.threadId, live);
    this.scopes.set(live.scope, live);
    this.track(live.whenSettled());
  }

  private track(task: Promise<void>) {
    this.pending.add(task);
    void task.then(() => { this.pending.delete(task); }, error => {
      this.pending.delete(task);
      logProcess({ source: "ANTIGRAVITY", subject: "turn settlement", status: "failed", error });
    });
  }

  /** One reader per process routes every agy message, in order, to the live turn or the session facts. */
  private listen(process: AntigravityProcess) {
    if (this.readers.has(process.scope)) return;
    const stop = new AbortController();
    const client = new AcpClient(process);
    const done = (async () => {
      for (;;) {
        const read = await client.read(stop.signal);
        if (read.kind === "paused") return;
        const turn = process.facts ? this.scopes.get(process.facts.mcpScope) : undefined;
        if (read.kind === "end") {
          this.readers.delete(process.scope);
          await turn?.ended();
          return;
        }
        const message = read.value;
        try {
          if (message.kind === "answered") await turn?.answered(message.id);
          else if (message.kind === "notification") await this.notification(process, message.params, turn);
          else if (turn) await turn.permission(message.id, message.params);
          // A permission request outside any turn has nothing to approve it.
          else client.respond(message.id, { result: { outcome: { outcome: "cancelled" } } });
        } catch (error) {
          logProcess({ source: "ANTIGRAVITY", subject: `agy ${message.kind}`, status: "failed", error });
        }
      }
    })();
    this.readers.set(process.scope, { stop, done });
  }

  private async notification(process: AntigravityProcess, params: unknown, turn: AntigravityLiveTurn | undefined) {
    const notification = AcpSessionNotificationSchema.safeParse(params);
    if (!notification.success) return;
    const parsed = AcpSessionUpdateSchema.safeParse(notification.data.update);
    if (!parsed.success) {
      this.reportUnreadUpdate(process, notification.data.update);
      return;
    }
    const update = parsed.data;
    if (process.facts && update.sessionUpdate === "available_commands_update") {
      process.facts.commands = update.availableCommands.map(command => command.name);
      this.commandWaiters.get(process.scope)?.();
    } else if (process.facts && update.sessionUpdate === "config_option_update") {
      process.facts.configOptions = update.configOptions;
    }
    if (turn && notification.data.sessionId === turn.sessionId) await turn.update(update);
  }

  /** Updates Workbench does not read are named once per process, by kind and field names only, so what agy sends stays discoverable. */
  private reportUnreadUpdate(process: AntigravityProcess, update: { sessionUpdate: string }) {
    const key = `${process.scope}:${update.sessionUpdate}`;
    if (this.unreadUpdates.has(key)) return;
    this.unreadUpdates.add(key);
    logProcess({
      source: "ANTIGRAVITY", subject: `session update ${update.sessionUpdate}`, status: "skipped",
      detail: `fields ${Object.keys(update).sort().join(", ")}`,
    });
  }

  private collaborators(process: AntigravityProcess, threadId: WorkbenchThreadId, turnId: WorkbenchTurnId, scope: string) {
    return {
      client: new AcpClient(process),
      transcript: this.options.transcript,
      approvals: this.options.approvals,
      checkFileClaims: this.options.checkFileClaims,
      observe: this.options.observe,
      broadcast: this.options.broadcast,
      readTurn: async () => (await this.read$(threadId)).turns.find(turn => turn.id === turnId) ?? null,
      busy: (value: boolean) => { process.busy = value; },
      restart: () => process.close(),
      release: async () => {
        if (this.live.get(threadId)?.turnId === turnId) this.live.delete(threadId);
        if (this.scopes.get(scope)?.turnId === turnId) this.scopes.delete(scope);
      },
    };
  }

  /** The live turn behind an MCP scope; null once it settled. */
  sessionTurn(scope: string) {
    return this.scopes.get(scope) ?? null;
  }

  resolveScope(scope: string) {
    const turn = this.sessionTurn(scope);
    if (!turn) throw new Error("Antigravity MCP client scope is not active.");
    return turn;
  }

  /** Workbench context reaches agy only as prompts the user or an agent sent, never as injected text. */
  readonly context: WorkbenchProviderContext = { inject: async () => "unsupported" };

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
    canDeliver: async (threadId, requestKey) => this.options.questionnaires.canDeliver(WorkbenchThreadIdSchema.parse(threadId), requestKey),
    deliver: async input => Boolean(await this.options.questionnaires.deliver({ ...input, threadId: WorkbenchThreadIdSchema.parse(input.threadId) })),
    deliverApproval: async ({ threadId, requestKey, decision }) => (
      this.live.get(WorkbenchThreadIdSchema.parse(threadId))?.deliver(requestKey, decision) ?? false
    ),
    interruptRetaining: async (input, isCurrent) => this.options.questionnaires.interruptRetainingQuestionnaire(
      WorkbenchThreadIdSchema.parse(input.threadId), input.requestKey,
      async () => {
        if (!await isCurrent()) return false;
        await this.live.get(WorkbenchThreadIdSchema.parse(input.threadId))?.interrupt();
        return isCurrent();
      },
    ),
    respond: async () => { throw new Error("Antigravity does not own provider-native questionnaire responses."); },
    supplement: async input => {
      await this.submit({
        threadId: input.threadId, clientMessageId: input.clientMessageId, input: input.input, intent: "steer", expectedTurnId: input.turnId,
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
      : (await this.options.projects.resolveAgentEndpointProjectFromCwd(input.cwd, { endpointName: "Antigravity provider thread admission" })).project;
    if (project.rootPath !== input.cwd) throw new Error("Antigravity creation target disagrees with its project.");
    // agy names its session at `session/new`; until the first turn opens it, the thread holds a placeholder that never ran.
    const threadId = await this.options.transcript.create(randomUUID(), input.cwd, {
      id: project.id, rootPath: project.rootPath, ...(input.projectLocation?.launchId ? { launchId: input.projectLocation.launchId } : {}),
    });
    const thread = await this.read$(threadId);
    await this.options.state.installCreatedProfile("antigravity", thread, input.profile);
    return thread;
  }

  /** Workbench-owned history only; agy's own sessions are not imported. */
  async list() {
    return { data: [], nextCursor: null };
  }

  async read(threadId: string) {
    return await this.read$(threadId);
  }

  private async read$(threadId: string) {
    const identity = await this.identity(threadId);
    const thread = (await this.options.reader.readPage({ threadId: identity.threadId, cursor: null })).thread;
    return this.live.has(identity.threadId) && thread.status !== "active:waitingOnUserInput" ? { ...thread, status: "active" as const } : thread;
  }

  async readLatest(threadId: string) { return this.read$(threadId); }
  async latestTurn(threadId: string) { return await this.options.reader.latestTurn((await this.identity(threadId)).threadId); }
  async admitTurn(threadId: string) { await this.read$(threadId); }

  async submit(input: Parameters<WorkbenchProviderThreads["submit"]>[0]) {
    return await withSlowPhaseLog({ source: "ANTIGRAVITY", subject: `thread ${input.threadId.slice(0, 8)} submit` }, mark => this.submitTimed(input, mark));
  }

  private async submitTimed(input: Parameters<WorkbenchProviderThreads["submit"]>[0], mark: (phase: string) => void) {
    this.options.signal.throwIfAborted();
    const identity = await this.identity(input.threadId);
    const content = await antigravityPromptContent(input.input);
    mark("content");
    for (;;) {
      let runtime = this.live.get(identity.threadId);
      if (runtime && !runtime.acceptingInput) {
        await runtime.whenSettled();
        runtime = this.live.get(identity.threadId);
      }
      if (!runtime) break;
      if (input.intent === "newTurn") throw new Error("Antigravity turn is already active.");
      if ("expectedTurnId" in input && input.expectedTurnId && input.expectedTurnId !== runtime.turnId) {
        throw new Error("Antigravity steer targeted a different turn.");
      }
      const itemId = WorkbenchItemIdSchema.parse(randomUUID());
      const entry = {
        threadId: identity.threadId, turnId: runtime.turnId, itemId, entryKey: itemId, input: toWorkbenchThreadUserInput(input.input),
        status: "pending" as const, attemptedAt: Date.now(), resolvedAt: null, requestId: null, canonicalItemId: null,
        clientUserMessageId: input.clientMessageId, dispatchSequence: null, error: null,
      };
      await this.options.transcript.recordSteer(entry);
      if (await runtime.steer(entry, content)) return { kind: "steered" as const, turnId: runtime.turnId };
      await this.options.transcript.recordSteer({ ...entry, status: "dismissed", resolvedAt: Date.now() });
    }
    const projectId = ProjectIdSchema.parse(identity.projectId);
    const entry = await this.options.state.controller.getCanonicalThreadEntry(projectId, identity.threadId);
    const launch = (applied: WorkbenchComposerProfileTargetSelection | null) => this.launchTurn({
      identity, projectId, input, content, subagentName: getManagedSubagentName(entry), applied, mark,
    });
    if (!entry || entry.entryKind === "draft" || (!entry.profile && !(entry.entryKind === "subagent" && entry.profileId))) {
      return await launch(null);
    }
    const admitted = await this.options.state.controller.withComposerProfileAdmission(
      { kind: "thread", projectId, threadId: identity.threadId }, "antigravity",
      async ({ selection }) => ({ accepted: true, result: await launch(selection) }), this.options.signal,
    );
    const warnings = [admitted.result.warning, admitted.profilePersistenceError].filter((warning): warning is string => Boolean(warning));
    return { ...admitted.result, ...(warnings.length ? { warning: warnings.join(" ") } : {}) };
  }

  private async launchTurn({ identity, projectId, input, content, subagentName, applied, mark }: {
    identity: AntigravityIdentity;
    projectId: ProjectId;
    input: Parameters<WorkbenchProviderThreads["submit"]>[0];
    content: Awaited<ReturnType<typeof antigravityPromptContent>>;
    subagentName: string | null;
    applied: WorkbenchComposerProfileTargetSelection | null;
    mark: (phase: string) => void;
  }) {
    const settings = applied?.settings ?? null;
    const process = await this.session(identity, settings?.model ?? null, subagentName, input.context?.workflowIds);
    mark("session");
    const facts = process.facts!;
    const client = new AcpClient(process);
    await this.configure(client, facts.sessionId, readConfigOptions(facts.configOptions), settings);
    mark("configure");
    const usage = (await this.options.transcript.readContextUsage(identity.threadId))?.tokenUsage ?? null;
    const turnId = await this.options.transcript.startTurn({
      threadId: identity.threadId, sessionId: facts.sessionId, cwd: facts.cwd,
      clientMessageId: input.clientMessageId, content: toWorkbenchThreadUserInput(input.input),
    });
    mark("turn-start");
    const live = new AntigravityLiveTurn({
      scope: facts.mcpScope, sessionId: facts.sessionId, cwd: facts.cwd, projectId, threadId: identity.threadId, turnId, usage,
      ...isAntigravityCompactionInput(input.input) ? { compaction: true as const } : {},
      ...this.collaborators(process, identity.threadId, turnId, facts.mcpScope),
    });
    this.register(live);
    const started = await live.start(content);
    mark("prompt-start");
    const turn = (await this.read$(identity.threadId)).turns.find(value => value.id === turnId);
    if (!turn) throw new Error("Antigravity turn admission did not materialise a turn.");
    const warnings = started.warning ? [started.warning] : [];
    try {
      if (applied) await this.options.state.recordAppliedTurnProfile(identity.threadId, turnId, applied);
    } catch (error) {
      warnings.push(`Turn accepted, but its profile history could not be saved: ${error instanceof Error ? error.message.slice(0, 300) : "unknown failure"}`);
    }
    return { kind: "started" as const, turn, ...(warnings.length ? { warning: warnings.join(" ") } : {}) };
  }

  /** t3code resends the model every turn: agy can advertise a model it has not bound yet and then fail the prompt. */
  private async configure(
    client: AcpClient, sessionId: string, options: readonly AcpConfigOption[], settings: WorkbenchComposerProfileTargetSelection["settings"] | null,
  ) {
    const signal = this.options.signal;
    if (settings?.model) await client.setConfigOption({ sessionId, configId: "model", value: settings.model }, signal);
    const effort = settings?.reasoningEffort;
    const thought = options.find(option => option.id === "thought_level" || option.category === "thought_level");
    if (effort && thought && configValues(thought).some(entry => entry.value === effort)) {
      await client.setConfigOption({ sessionId, configId: thought.id, value: effort }, signal);
    }
  }

  /**
   * The thread's live process on its current session, or a new one: `session/resume` for a session that ran a turn, else
   * `session/new`, whose id becomes the thread's binding at the turn start.
   */
  private async session(
    identity: AntigravityIdentity, model: string | null, subagentName: string | null, workflowIds?: readonly string[],
  ) {
    const opening = this.opening.get(identity.threadId);
    if (opening) await opening.catch(() => undefined);
    const binding = identity.bindings[0];
    if (!binding) throw new Error("The thread has no native session identity.");
    const resumable = binding.harness === "antigravity" && !binding.pending && binding.turnIndex !== null;
    const current = this.options.sessions.get(identity.threadId);
    if (current?.facts && resumable && current.facts.sessionId === binding.nativeThreadId && isSamePath(current.facts.cwd, binding.nativeLocation)) {
      this.listen(current);
      return current;
    }
    if (current) await current.close();
    const open = this.open(identity, binding, resumable, model, subagentName, workflowIds);
    this.opening.set(identity.threadId, open);
    try { return await open; }
    finally { if (this.opening.get(identity.threadId) === open) this.opening.delete(identity.threadId); }
  }

  private async open(
    identity: AntigravityIdentity, binding: AntigravityIdentity["bindings"][number], resumable: boolean,
    model: string | null, subagentName: string | null, workflowIds?: readonly string[],
  ) {
    const cwd = binding.nativeLocation;
    const mcpScope = randomUUID();
    const endpoint = createWorkbenchMcpEndpointUrl(this.options.daemonOrigin, {
      provider: "antigravity", client: mcpScope,
      projectLocal: isSamePath(cwd, this.options.workbenchRoot), subagent: Boolean(subagentName),
    });
    // `wb` comes from the view's mcp_config.json, the only place agy takes a per-server call timeout.
    const geminiDir = await this.options.prepareThreadHome(identity.threadId, endpoint.href);
    const env = antigravityEnvironment({ threadId: identity.threadId });
    // ACP gives agy the session's folder; a long-lived process started there would lock it against moves on Windows.
    const process: AntigravityProcess = this.options.sessions.launch({
      scope: identity.threadId, executable: this.options.resolveExecutable(),
      args: antigravityAcpArgs({ logFile: path.join(this.options.logRoot, `${identity.threadId}.log`), geminiDir }), cwd: os.homedir(), env,
    });
    try {
      const client = new AcpClient(process);
      const signal = this.options.signal;
      const initialized = await client.initialize(ACP_CLIENT_VERSION, signal);
      await authenticateAntigravity(client, process, env, initialized, signal);
      const append = await this.options.buildAppend({
        cwd, projectId: identity.projectId, threadId: identity.threadId, model, subagentName, ...workflowIds ? { workflowIds } : {},
      });
      const meta = sessionMeta(initialized, append);
      // Notifications sent while the session opens carry its commands and options.
      process.facts = { threadId: identity.threadId, sessionId: resumable ? binding.nativeThreadId : "", cwd, mcpScope, commands: [], configOptions: [] };
      this.listen(process);
      const setup: AcpSessionSetup = resumable
        ? await client.resumeSession({ sessionId: binding.nativeThreadId, cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) }, signal)
        : await client.newSession({ cwd, mcpServers: [], ...(meta ? { _meta: meta } : {}) }, signal);
      const sessionId = resumable ? binding.nativeThreadId : setup.sessionId;
      if (!sessionId) throw new Error("Antigravity opened a session without an id.");
      process.facts = { ...process.facts, sessionId, configOptions: setup.configOptions ?? process.facts.configOptions };
      // The placeholder a compaction or creation reserved is replaced by the session agy named, which the turn start admits.
      if (!resumable) {
        if (binding.pending) await this.options.identities.releaseReplacementBinding({ threadId: identity.threadId, native: binding });
        await this.options.identities.reserveReplacementBinding({
          threadId: identity.threadId,
          native: { harness: "antigravity", nativeLocation: cwd, nativeThreadId: NativeThreadIdSchema.parse(sessionId) },
          reservedAt: Date.now(),
        });
      }
      return process;
    } catch (error) {
      await process.close();
      throw error;
    }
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
    const binding = identity.bindings[0];
    if (!binding) throw new Error("The thread has no native session identity.");
    const thread = await this.read$(threadId);
    const createdAt = Math.round(thread.createdAt * 1000);
    await this.options.transcript.rename(identity.threadId, { id: identity.projectId, rootPath: identity.projectRoot, createdAt }, title);
    await this.options.identities.observe({
      native: { harness: binding.harness, nativeLocation: binding.nativeLocation, nativeThreadId: NativeThreadIdSchema.parse(binding.nativeThreadId) },
      projectId: ProjectIdSchema.parse(identity.projectId), projectRoot: identity.projectRoot,
      title, createdAt, updatedAt: Date.now(), activityAt: Date.now(),
    });
  }

  /** A placeholder binding the next turn replaces with the session `session/new` opens. */
  async replaceSession(threadId: string) {
    const identity = await this.identity(threadId);
    if (this.live.has(identity.threadId)) throw new Error("Antigravity cannot change sessions during an active turn.");
    const binding = identity.bindings[0];
    if (!binding) throw new Error("The thread has no native session identity.");
    if (binding.pending) await this.options.identities.releaseReplacementBinding({ threadId: identity.threadId, native: binding });
    await this.options.identities.reserveReplacementBinding({
      threadId: identity.threadId,
      native: { harness: "antigravity", nativeLocation: binding.nativeLocation, nativeThreadId: NativeThreadIdSchema.parse(randomUUID()) },
      reservedAt: Date.now(),
    });
    await this.options.sessions.get(identity.threadId)?.close();
  }

  /** The next turn resumes the session in `location`; agy keeps its sessions by id, not by folder. */
  async relocate(_threadId: string, location: string) {
    return location;
  }

  async interrupt(threadId: string) {
    await this.live.get(WorkbenchThreadIdSchema.parse(threadId))?.interrupt();
  }

  async isTurnLive(threadId: string, turnId: string) {
    return this.live.get(WorkbenchThreadIdSchema.parse(threadId))?.turnId === turnId
      || this.options.transcript.ownsTurn(WorkbenchTurnIdSchema.parse(turnId));
  }

  async materialize(threadId: string, _turnIds: string[], signal?: AbortSignal) {
    signal?.throwIfAborted();
    await this.read$(threadId);
  }

  /** Antigravity history is recorded live; there is no native log to recover a turn from. */
  async reconcile(input: Parameters<WorkbenchProviderThreads["reconcile"]>[0], signal: AbortSignal) {
    signal.throwIfAborted();
    const target = input.target;
    if (target.mode === "latest") {
      const latest = await this.latestTurn(input.threadId);
      return { turnIds: latest ? [latest.id] : [], exhausted: true };
    }
    const { turns } = await this.read$(input.threadId);
    const turn = target.mode === "exact" ? turns.find(value => value.id === target.turnId) : turns.findLast(value => value.id !== target.beforeTurnId);
    return { turnIds: turn ? [turn.id] : [], exhausted: true };
  }

  /** agy's own `/compact`, once the session it would run on advertises it (t3code checks the same way). */
  async nativeCompactionInput(threadId: string) {
    const identity = await this.identity(threadId);
    const binding = identity.bindings[0];
    if (!binding || binding.harness !== "antigravity" || binding.pending || binding.turnIndex === null) return null;
    const entry = await this.options.state.controller.getCanonicalThreadEntry(ProjectIdSchema.parse(identity.projectId), identity.threadId);
    const process = await this.session(identity, null, getManagedSubagentName(entry));
    if (!process.facts?.commands.length) {
      const advertised = Promise.withResolvers<void>();
      this.commandWaiters.set(process.scope, advertised.resolve);
      const timer = setTimeout(advertised.resolve, COMMANDS_WAIT_MS);
      try { await advertised.promise; }
      finally {
        clearTimeout(timer);
        if (this.commandWaiters.get(process.scope) === advertised.resolve) this.commandWaiters.delete(process.scope);
      }
    }
    return process.facts?.commands.includes("compact") ? ANTIGRAVITY_COMPACTION_INPUT : null;
  }

  private async identity(threadId: string) {
    const identity = await this.options.identities.resolve({ threadId: ThreadReferenceSchema.parse(threadId), harness: "antigravity" });
    if (!identity) throw new Error("Antigravity thread identity is unavailable.");
    return identity;
  }
}

type AntigravityIdentity = Awaited<ReturnType<AntigravityThreadOperations["identity"]>>;
