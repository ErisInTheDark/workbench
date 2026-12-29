/*
 * Exports:
 * - default AntigravityBridgeNode: own reloadable Antigravity turn logic, the reader of each live `agy acp` process, the Workbench
 *   view of the user's agy home, model and quota reads, the sign-in adapter, the Workbench instructions appended to agy's prompt, and the canonical transcript
 *   adapter, while preserving the harness's live processes.
 */
import path from "node:path";
import { logProcess } from "workbench-shared/process/process-log";
import ReloadableNode from "../../runtime/ReloadableNode";
import { resolveProviderRuntime } from "../provider-runtimes";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import AntigravityConfigurationController from "./AntigravityConfigurationController";
import AntigravityHomeView from "./AntigravityHomeView";
import AntigravityProviderNode from "./AntigravityProviderNode";
import AntigravitySignInController from "./AntigravitySignInController";
import AntigravityThreadOperations, { type AntigravityTurnHandoff } from "./AntigravityThreadOperations";
import AntigravityTranscriptAdapter from "./AntigravityTranscriptAdapter";

interface AntigravityBridgeHandoff {
  turns: AntigravityTurnHandoff[];
}

/** The wb launcher posts agy's hook payload to the daemon, which answers from the calling thread's claims. */
const CLAIM_HOOK_COMMAND = "wb __hook file-change-claim";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [AntigravityProviderNode],
  create: (context, build) => {
    const lifetime = new AbortController();
    const sessions = build.get("antigravitySessions");
    const inherited = (build.handoffState as AntigravityBridgeHandoff | undefined)?.turns ?? [];
    // Resolved per launch, so an install from Settings applies to the very next turn.
    const resolveExecutable = () => resolveProviderRuntime(context.dataRootPath, "antigravity", context.providerRuntimePins.antigravity()).executable;
    const logRoot = path.join(context.dataRootPath, "daemon", "providers", "antigravity", "logs");
    const providerRoot = path.join(context.dataRootPath, "daemon", "providers", "antigravity");
    const home = new AntigravityHomeView({ sessionsRoot: path.join(providerRoot, "sessions"), hookCommand: CLAIM_HOOK_COMMAND });
    // Live processes keep their views across reloads; with none alive, every view is rewritten at its thread's next launch anyway.
    if (!sessions.all().length) void home.clearSessions().catch((error: unknown) => {
      logProcess({ source: "ANTIGRAVITY", subject: "session views", status: "failed", detail: "leftovers kept", error });
    });
    const configuration = new AntigravityConfigurationController({ sessions, resolveExecutable, logRoot });
    const transcript = new AntigravityTranscriptAdapter({
      threads: build.get("threadIdentity"), items: build.get("transcriptIdentity"), transcript: build.get("transcript"),
    });
    const threads = new AntigravityThreadOperations({
      daemonOrigin: context.localDaemonOrigin,
      workbenchRoot: context.legacyMigrationProjectRoot,
      logRoot,
      sessions,
      resolveExecutable,
      prepareThreadHome: (threadId, wbUrl) => home.prepareThread(threadId, wbUrl),
      identities: build.get("threadIdentity"),
      projects: build.get("projectCatalog"),
      questionnaires: build.get("questionnaires"),
      approvals: () => build.get("approvals"),
      checkFileClaims: ({ cwd, threadId, paths }) => build.get("gitArc").checkActiveClaimPaths(cwd, threadId, paths),
      reader: build.get("transcriptReader"),
      reconciliation: build.get("transcriptReconciliation"),
      state: build.get("threadState"),
      transcript,
      signal: lifetime.signal,
      observe: facts => build.get("providerObservations").observe("antigravity", facts),
      broadcast: notification => context.broadcastProviderNotification("antigravity", notification),
      buildAppend: async input => {
        const instructions = await build.get("threadInstructions").build({ ...input, harness: "antigravity" });
        return [instructions.baseInstructions, instructions.developerInstructions]
          .filter((part): part is string => Boolean(part?.trim())).join("\n\n");
      },
    });
    const signIn = new AntigravitySignInController({
      sessions, resolveExecutable, logRoot, readUsage: () => configuration.readUsage(),
    });
    const dispose = async () => {
      lifetime.abort(new Error("Antigravity provider bridge disposed."));
      await threads.dispose();
      configuration.dispose();
    };
    return {
      registrations: {
        antigravityThreadOperations: threads, antigravityTranscriptAdapter: transcript,
        antigravityConfiguration: configuration, antigravitySignIn: signIn,
      },
      hasPendingWork: () => threads.hasPendingWork(),
      start: () => threads.adopt(inherited),
      beginHandoff: replacement => {
        const restartingHarness = replacement.isReplacing("harness:antigravity");
        return {
          waitForIdle: async () => undefined,
          expire: () => undefined,
          detach: async () => {
            if (restartingHarness) {
              await threads.interruptAll();
              return { turns: [] } satisfies AntigravityBridgeHandoff;
            }
            return { turns: await threads.pause() } satisfies AntigravityBridgeHandoff;
          },
          resume: () => threads.resume(),
          commit: dispose,
        };
      },
      shutdown: () => threads.interruptAll(),
      dispose,
    };
  },
  description: "Reload Antigravity turn and transcript integration without restarting live agy processes.",
  lifecycle: "handoff",
  provides: ["antigravityThreadOperations", "antigravityTranscriptAdapter", "antigravityConfiguration", "antigravitySignIn"],
  requires: [
    "antigravitySessions", "approvals", "gitArc", "projectCatalog", "questionnaires", "threadIdentity", "transcriptIdentity",
    "threadState", "transcript", "transcriptReader", "transcriptReconciliation", "providerObservations", "threadInstructions",
  ],
  safeAll: true,
  scope: "server:antigravity",
});
