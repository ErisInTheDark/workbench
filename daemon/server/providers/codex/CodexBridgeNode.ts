/*
 * Exports:
 * - baselineActiveCodexTranscripts: restore demanded active windows after database replacement.
 * - default CodexBridgeNode: own reloadable Codex bridge code, questionnaire routing, approval transport and Windows sandbox
 *   setup while preserving the parent app-server process.
 */
import CodexStdioBridge from "./CodexStdioBridge";
import CodexProviderObservations from "./CodexProviderObservations";
import CodexQuestionnaireAdapter from "./CodexQuestionnaireAdapter";
import CodexApprovalAdapter from "./CodexApprovalAdapter";
import CodexProvider from "./CodexProvider";
import CodexToolsNode from "./CodexToolsNode";
import CodexThreadOperations from "./CodexThreadOperations";
import CodexConfigurationController from "./CodexConfigurationController";
import CodexWindowsSandbox from "./CodexWindowsSandbox";
import CodexHealthMonitor from "./CodexHealthMonitor";
import { logProcess } from "workbench-shared/process/process-log";
import WorkbenchCodexMcpGenerationController from "./WorkbenchCodexMcpGenerationController";
import CodexStoredTranscriptAdapter from "./CodexStoredTranscriptAdapter";
import type { CodexStdioBridgeReloadState } from "./CodexStdioBridge";
import type { JsonRpcRequest, JsonRpcResponse } from "../../bridge-types";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import ReloadableNode from "../../runtime/ReloadableNode";
import OpenCodeProvider from "../opencode/OpenCodeProvider";
import ClaudeProviderNode from "../claude/ClaudeProviderNode";
import AntigravityProviderNode from "../antigravity/AntigravityProviderNode";
import { applyServerCodexApprovalPolicy, applyServerCodexPermissions } from "./codex-sandbox-policy";
import { NativeThreadIdSchema, ThreadReferenceSchema, TurnReferenceSchema } from "workbench-shared/workbench/identity";
import { WorkbenchThreadCreationProfileSchema } from "workbench-shared/workbench/thread/thread-profile";
import type { ThreadReadResponse } from "workbench-shared/codex/generated/app-server/v2/ThreadReadResponse";
import { readWorkbenchPromptContext, WORKBENCH_PROMPT_CONTEXT_FIELD } from "../workbench-prompt-context";

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export async function baselineActiveCodexTranscripts(
  reportFailure: (threadId: string | null, error: unknown) => void,
  activeBaseline?: {
    captureGap(threadId: string, error: unknown): Promise<Error>;
    readThread(threadId: string, signal?: AbortSignal): Promise<void>;
    threadIds: readonly string[];
  },
  signal?: AbortSignal,
) {
  for (const threadId of new Set(activeBaseline?.threadIds ?? [])) {
    if (signal?.aborted) return;
    try {
      await activeBaseline!.readThread(threadId, signal);
    } catch (error) {
      if (signal?.aborted) return;
      try {
        reportFailure(threadId, await activeBaseline!.captureGap(threadId, error));
      } catch (captureError) {
        reportFailure(
          threadId,
          new AggregateError([error, captureError], `SQLite transcript baseline and gap capture failed for ${threadId}.`),
        );
      }
    }
  }
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [CodexProvider, CodexToolsNode, OpenCodeProvider, ClaudeProviderNode, AntigravityProviderNode],
  create: (context, build) => {
    const parent = build.get("codexAppServer");
    const restartingAppServer = build.isReplacing("harness:codex");
    const lifecycle = build.get("codexLifecycle");
    const toolRevision = build.get("toolRevision");
    const codexMcpGeneration = new WorkbenchCodexMcpGenerationController(() => toolRevision.revision);
    const codexSandboxNetwork = build.get("codexSandboxNetwork");
    const codexInstructions = build.get("codexInstructions");
    const codexModelContext = build.get("codexConfiguration");
    const projectCatalog = build.get("projectCatalog");
    const questionnaires = build.get("questionnaires");
    const transcript = build.get("transcript");
    const threadIdentity = build.get("threadIdentity");
    const threadState = build.get("threadState");
    const sqliteReader = new CodexStoredTranscriptAdapter(build.get("transcriptReader"));
    let bridge!: CodexStdioBridge;
    let recovery: Promise<void> | null = null;
    let generation = new AbortController();
    const persistence = new Set<Promise<unknown>>();
    const persist = async <T>(operation: () => Promise<T>) => {
      const write = operation();
      persistence.add(write);
      try { return await write; }
      finally { persistence.delete(write); }
    };
    const waitForPersistence = async () => {
      while (persistence.size) await Promise.allSettled([...persistence]);
    };
    const reportRecoveryFailure = (threadId: string | null, error: unknown) => {
      logProcess({ source: "CODEX", subject: `${threadId ? `thread ${threadId.slice(0, 8)} ` : ""}capture recovery`, status: "failed", error });
    };
    const startRecovery = () => {
      if (recovery) return;
      const signal = generation.signal;
      recovery = (async () => {
        await baselineActiveCodexTranscripts(
          reportRecoveryFailure,
          build.isReplacing("server:database") ? {
            captureGap: (threadId, error) => persist(() => transcript.captureProviderGap(threadId, error)),
            readThread: async (threadId, signal) => {
              await build.get("transcriptReconciliation").reconcile({
                threadId, target: { mode: "latest" }, refresh: true,
              }, signal);
            },
            threadIds: bridge.activeSqliteTranscriptThreadIds,
          } : undefined,
          signal,
        );
      })().catch((error) => {
        if (!signal.aborted) reportRecoveryFailure(null, error);
      });
    };
    const prepareTurnStart = async (
      request: JsonRpcRequest,
      requestProvider: (request: JsonRpcRequest) => Promise<JsonRpcResponse>,
      signal: AbortSignal,
    ) => {
      const reference = typeof record(request.params)?.threadId === "string" ? String(record(request.params)!.threadId).trim() : "";
      if (!reference) throw new Error("Codex turn/start requires a thread id before MCP freshness can be checked.");
      const threadId = NativeThreadIdSchema.parse(reference);
      const response = await requestProvider({ id: 0, method: "thread/read", params: { includeTurns: false, threadId } });
      if (response.error) throw new Error(response.error.message);
      const nativeThread = (response.result as ThreadReadResponse | undefined)?.thread;
      if (!nativeThread || nativeThread.id !== threadId) throw new Error("The managed Codex thread could not be read before turn admission.");
      const thread = await threadOperations.observeThread(nativeThread);
      const state = await threadState.getProviderMcpState(thread);
      signal.throwIfAborted();
      const [project, networkAccess] = await Promise.all([
        projectCatalog.resolveProjectById(state.projectId),
        codexSandboxNetwork.resolve(state.projectId),
      ]);
      signal.throwIfAborted();
      const generation = await codexMcpGeneration.prepare(state.generation, async () => {
        const response = await requestProvider({
          id: `workbench:mcp-refresh:${codexMcpGeneration.generation}`,
          method: "config/mcpServer/reload",
          params: null,
        });
        if (response.error) throw new Error(response.error.message);
      });
      signal.throwIfAborted();
      const workbenchThreadId = threadIdentity.knownThread(ThreadReferenceSchema.parse(thread.id)).threadId;
      await persist(() => threadState.setProviderMcpGeneration(state.projectId, workbenchThreadId, generation));
      const scratch = await build.run("threadScratch", folders => folders.ensure(workbenchThreadId), "Scratch folder");
      signal.throwIfAborted();
      applyServerCodexPermissions(
        request,
        [...project.roots.map((root) => root.rootPath), scratch],
        networkAccess,
      );
      applyServerCodexApprovalPolicy(request, project.kind);
    };
    const configureProfileRequests = async <T extends { resumeRequest: JsonRpcRequest; startRequest?: JsonRpcRequest }>(
      requests: T,
      profile: Awaited<ReturnType<typeof threadState.readProviderProfile>>,
      threadId: string | null,
      signal: AbortSignal,
    ): Promise<T> => {
        signal.throwIfAborted();
        const [project, contexts] = await Promise.all([
          projectCatalog.resolveProjectById(profile.projectId),
          // An unreadable catalogue leaves Codex on its own window rather than refusing the turn.
          codexModelContext.read().catch(error => {
            logProcess({ source: "CODEX", subject: "model context catalogue", status: "unavailable", detail: "Codex keeps its own window", error });
            return [];
          }),
        ]);
        signal.throwIfAborted();
        const configuration = {
          cwd: profile.cwd, projectId: profile.projectId,
          maxContextWindowTokens: contexts.find(context => context.model === profile.selection.settings.model)?.maximumTokens ?? null,
          roots: project.roots.map((root, index) => ({
            id: root.id, isPrimary: index === 0, name: root.name,
            relativePath: root.relativePath ?? ".", rootPath: root.rootPath,
          })),
          settings: profile.selection.settings, subagentName: profile.subagentName,
          threadId: threadId ? build.get("threadIdentity").workbenchIdForNative(
            build.get("threadIdentity").knownNativeBinding("codex", NativeThreadIdSchema.parse(threadId)),
          ) : null,
        };
        const resumeRequest = codexInstructions.withThreadConfiguration(requests.resumeRequest, configuration);
        if (!requests.startRequest) return { ...requests, resumeRequest };
        const startRequest = codexInstructions.withThreadConfiguration(requests.startRequest, configuration);
        return { ...requests, resumeRequest, startRequest };
    };
    bridge = new CodexStdioBridge({
      approvals: new CodexApprovalAdapter(() => build.get("approvals"), threadIdentity, build.get("transcriptIdentity")),
      prepareInputContext: async (nativeThreadId, trigger, inject, signal) => {
        const threadId = threadIdentity.workbenchIdForNative(threadIdentity.knownNativeBinding("codex", nativeThreadId));
        await build.get("agentContext").collect({ harness: "codex", threadId }, trigger, signal, async (_target, text) => {
          await inject(text);
          return "admitted";
        });
      },
      appServer: parent.appServer,
      waitForAppServer: () => parent.waitUntilReady(),
      initialState: build.handoffState as CodexStdioBridgeReloadState | undefined,
      handleWorkbenchRequest: request => build.run(
        "subagents",
        feature => feature.handleRequest(request),
        `subagents: ${request.method}`,
      ),
      resolveProjectFromCwd: (cwd, options) => projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, options),
      onNotification: (notification, facts) => {
        context.broadcastProviderNotification("codex", notification);
        nativeConfiguration.signIn.observe(notification);
        windowsSandbox.observe(notification);
        // Workbench core decides unfinished-turn continuation from the observed lifecycle.
        void persist(async () => {
          await build.get("providerObservations").observe("codex", facts);
        }).catch(error => logProcess({ source: "CODEX", subject: "notification observation", status: "failed", error }));
      },
      identities: { threads: build.get("threadIdentity"), items: build.get("transcriptIdentity") },
      transcriptAssets: build.get("database"),
      providerObservations: new CodexProviderObservations({ threads: build.get("threadIdentity"), items: build.get("transcriptIdentity") }),
      onInitialized: build.mode === "initial" ? startRecovery : undefined,
      instructions: codexInstructions,
      createThread: async (request, create, signal) => {
        const { workbenchCreationProfile, workbenchCreationLocation, workbenchReplacementFor, ...nativeRequest } = request;
        if (typeof workbenchReplacementFor === "string") {
          // A fresh session for an existing thread runs on that thread's applied profile; it gets no profile of its own.
          // Creation runs inside the bridge's command queue, so the profile comes from canonical state, never a provider read.
          const cwd = record(request.params)?.cwd;
          if (typeof cwd !== "string") throw new Error("A fresh session requires the current session's cwd.");
          const configured = await configureProfileRequests(
            { resumeRequest: nativeRequest }, await threadState.readKnownThreadProfile(workbenchReplacementFor, cwd), null, signal,
          );
          const context = readWorkbenchPromptContext(configured.resumeRequest);
          return create({
            ...configured.resumeRequest,
            [WORKBENCH_PROMPT_CONTEXT_FIELD]: { ...context, threadId: workbenchReplacementFor },
            workbenchCreationLocation, workbenchReplacementFor,
          });
        }
        if (workbenchCreationProfile === undefined) return create(nativeRequest);
        const source = WorkbenchThreadCreationProfileSchema.parse(workbenchCreationProfile);
        const cwd = record(request.params)?.cwd;
        if (typeof cwd !== "string") throw new Error("Thread creation requires a project cwd.");
        bridge.traceThreadCreation(request.id, "profile-capture");
        const location = workbenchCreationLocation && typeof workbenchCreationLocation === "object"
          ? workbenchCreationLocation as { id: import("workbench-shared/workbench/identity").ProjectId; rootPath: string }
          : null;
        const captured = location
          ? await threadState.captureCreationProfileForProject("codex",
            await projectCatalog.resolveProjectById(location.id), source)
          : await threadState.captureCreationProfile("codex", cwd, source);
        if (location && captured.cwd !== cwd) throw new Error("Captured project location disagrees with native cwd.");
        bridge.traceThreadCreation(request.id, "profile-configuration");
        const configured = await configureProfileRequests({ resumeRequest: nativeRequest }, {
          ...captured, subagentName: readWorkbenchPromptContext(request)?.subagentName ?? null,
        }, null, signal);
        bridge.traceThreadCreation(request.id, "native-creation");
        const response = await create(location
          ? { ...configured.resumeRequest, workbenchCreationLocation: location }
          : configured.resumeRequest);
        if (response.error) return response;
        const thread = record(response.result)?.thread as ThreadReadResponse["thread"] | undefined;
        if (!thread) throw new Error("Codex creation returned no thread to store its profile.");
        bridge.traceThreadCreation(request.id, "profile-installation");
        await threadState.installCreatedProfile("codex", await threadOperations.observeThread(thread, location ?? undefined), captured.selection);
        return response;
      },
      prepareThreadConfiguration: async (thread, requests, signal) => configureProfileRequests(
        requests, await threadState.readProviderProfile("codex", await threadOperations.observeThread(thread)), thread.id, signal,
      ),
      withThreadAdmission: async (thread, requests, admit, signal, fresh) => {
        const outcome = await threadState.withProviderProfileAdmission("codex", await threadOperations.observeThread(thread), async (profile) => {
          const outcome = await admit(await configureProfileRequests(requests, profile, thread.id, signal));
          if (!outcome.accepted) return outcome;
          try {
            const threadId = threadIdentity.workbenchIdForNative(
              threadIdentity.knownNativeBinding("codex", NativeThreadIdSchema.parse(thread.id)),
            );
            const turnReference = record(record(outcome.result.result)?.turn)?.id;
            if (typeof turnReference !== "string") throw new Error("Accepted Codex turn has no profile history identity.");
            const turn = await threadIdentity.resolveTurn({ threadId, turnId: TurnReferenceSchema.parse(turnReference) });
            if (!turn) throw new Error("Accepted Codex turn identity is unavailable for profile history.");
            await threadState.recordAppliedTurnProfile(threadId, turn.turnId, profile.selection);
            return outcome;
          } catch (error) {
            const warning = `Turn accepted, but its profile history could not be saved: ${
              error instanceof Error ? error.message.slice(0, 300) : "unknown failure"
            }`;
            logProcess({ source: "CODEX", subject: "turn profile", status: "warning", detail: warning });
            return { ...outcome, result: { ...outcome.result, result: { ...record(outcome.result.result), warning } } };
          }
        }, signal, !fresh);
        return outcome.result;
      },
      prepareTurnStart,
      questionnaires: new CodexQuestionnaireAdapter(questionnaires, threadIdentity),
      sqliteReader,
      readSqliteProviderCursor: (threadId, turnId) => build.get("database").readTranscriptProviderCursor!(threadId, turnId),
      readSqliteCompactionExecution: input => build.get("database").readTranscriptCompactionExecution!({
        harnessId: "codex",
        ...input,
      }),
      readSqliteContextUsage: (threadId) => build.get("database").readThreadContextUsage(
        build.get("threadIdentity").workbenchIdForNative(
          build.get("threadIdentity").knownNativeBinding("codex", NativeThreadIdSchema.parse(threadId)),
        ),
      ),
      readSqliteTranscriptMaterializedTurnIds: (threadId, turnIds) => (
        transcript.readMaterializedTurnIds(threadId, turnIds)
      ),
      recordSqliteTranscript: async (observations, recordingContext) => {
        await transcript.record(observations, recordingContext);
      },
      onTranscriptLiveUpdate: update => transcript.acceptLiveUpdate?.(update),
      restartingAppServer,
    });
    const threadOperations = new CodexThreadOperations({
      reconciliation: build.get("transcriptReconciliation"),
      questionnaires,
      bridge,
      identities: { threads: threadIdentity, items: build.get("transcriptIdentity") },
      resolveProject: async cwd => (await projectCatalog.resolveAgentEndpointProjectFromCwd(cwd, { endpointName: "Codex provider thread admission" })).project,
      reader: build.get("transcriptReader"),
    });
    const nativeConfiguration = new CodexConfigurationController({
      request: (method, params, options) => threadOperations.requestNative(method, params, options),
      log: logProcess,
    });
    const windowsSandbox = new CodexWindowsSandbox({
      request: (method, params, signal) => threadOperations.requestNative(method, params, signal ? { signal } : undefined),
    });
    const unregisterWindowsSandbox = build.get("daemonRequests").registerWindowsSandbox(windowsSandbox);
    const health = new CodexHealthMonitor({
      failureThreshold: 10,
      intervalMs: 60_000,
      isProbeAllowed: () => build.lease.isCurrent() && parent.isAvailable() && !parent.isTransitioning() && !context.isHardReloadPending(),
      isShuttingDown: () => context.isShuttingDown() || !build.lease.isCurrent(),
      log: logProcess,
      probe: signal => persist(async () => {
        await lifecycle.initialize(bridge);
        signal.throwIfAborted();
        const response = await bridge.probeAccount(signal, 10_000);
        if (response.error) throw new Error(response.error.message);
      }),
      requestRecovery: reason => lifecycle.requestRecovery(reason),
    });
    return {
      activate: () => {
        parent.attachBridge(bridge, { publish: false });
      },
      deactivate: () => {
        parent.deactivateBridge(bridge);
      },
      afterCommit: () => {
        parent.attachBridge(bridge);
        bridge.resumePendingToolContexts();
        bridge.resumePendingApprovals();
        void bridge.settleRestartedResponses().catch(error => reportRecoveryFailure(null, error));
        health.start({ armed: true });
        const signal = generation.signal;
        // Waiting here first keeps a retired generation from reporting readiness failure as a recovery cause.
        void parent.waitUntilReady().then(async () => {
          if (!signal.aborted) await lifecycle.ready(bridge);
        }).then(() => {
          if (!signal.aborted) startRecovery();
        }).catch(error => {
          if (!signal.aborted) reportRecoveryFailure(null, error);
        });
      },
      beginHandoff: (replacement) => {
        const nextAppServerRestart = replacement.isReplacing("harness:codex");
        const handoff = parent.beginBridgeHandoff(bridge, { restartingAppServer: nextAppServerRestart });
        const suspend = () => {
          health.dispose();
          generation.abort(new Error("Codex bridge node retired."));
          return recovery;
        };
        return {
          waitForIdle: async () => {
            await suspend();
            await handoff.waitForIdle();
            await waitForPersistence();
          },
          expire: () => { void suspend(); handoff.expire(); },
          detach: async () => {
            await suspend();
            await waitForPersistence();
            return await handoff.detach();
          },
          resume: async () => {
            await recovery;
            recovery = null;
            generation = new AbortController();
            await handoff.resume();
            health.start({ armed: true });
            startRecovery();
          },
          commit: () => handoff.commit(),
        };
      },
      dispose: async () => {
        unregisterWindowsSandbox();
        windowsSandbox.dispose();
        health.dispose();
        generation.abort(new Error("Codex bridge node disposed."));
        await recovery;
        bridge.expireForReload();
        await waitForPersistence();
        await bridge.retireAfterHandoff();
      },
      hasPendingWork: () => bridge.hasPendingWork() || persistence.size > 0,
      registrations: {
        codexBridge: bridge, codexThreadOperations: threadOperations, codexNativeConfiguration: nativeConfiguration,
        codexWindowsSandbox: windowsSandbox,
      },
      start: () => undefined,
    };
  },
  description: "Reload Codex bridge code without restarting the Codex app-server.",
  lifecycle: "handoff",
  provides: ["codexBridge", "codexThreadOperations", "codexNativeConfiguration", "codexWindowsSandbox"],
  requires: ["daemonRequests", "codexAppServer", "codexLifecycle", "codexInstructions", "codexConfiguration", "toolRevision", "codexSandboxNetwork", "database", "approvals", "projectCatalog", "questionnaires", "threadState", "threadIdentity", "transcriptIdentity", "transcript", "transcriptReader", "transcriptReconciliation", "providerObservations", "agentContext"],
  safeAll: true,
  scope: "server:codex",
});
