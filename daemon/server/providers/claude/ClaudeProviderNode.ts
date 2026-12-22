/*
 * Exports:
 * - default ClaudeProviderNode: expose native Claude sessions, managed tools, Browse screenshot delivery, unfinished-turn continuation, model choices with context bounds, plan limits, account sign-in, API reachability, and session-log usage hydration.
 */
import ReloadableNode from "../../runtime/ReloadableNode";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import createWorkbenchSandboxShell, { WORKBENCH_SANDBOX_SHELL_REQUIRES } from "../../exec/WorkbenchSandboxShell";
import ClaudeToolsController from "./ClaudeToolsController";
import ClaudeSignInController from "./ClaudeSignInController";
import ProviderSignInSession from "../ProviderSignInSession";
import { resolveProviderRuntime } from "../provider-runtimes";
import { probeHttpsHosts } from "../provider-reachability";

const DEFAULT_API_HOST = "api.anthropic.com";

/** Claude Code honours the user's base URL, so its host is the one that must answer. */
function apiHost() {
  const configured = process.env.ANTHROPIC_BASE_URL?.trim();
  if (!configured || !URL.canParse(configured)) return DEFAULT_API_HOST;
  return new URL(configured).hostname || DEFAULT_API_HOST;
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [],
  create: (context, { get }) => {
    const threads = get("claudeThreadOperations");
    const tools = new ClaudeToolsController({
      threads, transcript: get("claudeTranscriptAdapter"),
      prepareExecution: createWorkbenchSandboxShell(context, { get }),
    });
    const configuration = get("claudeConfiguration");
    const signIn = new ProviderSignInSession({
      provider: "claude",
      adapter: new ClaudeSignInController({
        resolveExecutable: () => resolveProviderRuntime(context.dataRootPath, "claude", context.providerRuntimePins.claude()).executable,
      }),
      onAccountChanged: () => configuration.accountChanged(),
    });
    return {
      registrations: {
        claudeProvider: {
          threads, tools, interactions: threads.interactions, context: threads.context, browse: threads.browse,
          account: { limits: { read: () => configuration.accountLimits() }, signIn },
          reachability: { probe: () => probeHttpsHosts([apiHost()]) },
          configuration: {
            modelContext: { read: () => configuration.modelContext() },
            models: { read: options => configuration.models(options) },
            guidance: { contains: async sections => sections.map(() => false) },
          },
        },
      },
      start: () => undefined,
      dispose: () => signIn.dispose(),
    };
  },
  description: "Reload Claude provider definition.",
  lifecycle: "atomic",
  provides: ["claudeProvider"],
  requires: ["claudeConfiguration", "claudeThreadOperations", "claudeTranscriptAdapter", ...WORKBENCH_SANDBOX_SHELL_REQUIRES],
  safeAll: true,
  scope: "server:claude/def",
});
