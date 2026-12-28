/*
 * Exports:
 * - default AntigravityProviderNode: expose Antigravity threads, managed tools with the file claim hook, model choices, quota and
 *   account sign-in.
 */
import ReloadableNode from "../../runtime/ReloadableNode";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import createWorkbenchSandboxShell, { WORKBENCH_SANDBOX_SHELL_REQUIRES } from "../../exec/WorkbenchSandboxShell";
import ProviderSignInSession from "../ProviderSignInSession";
import AntigravityToolsController from "./AntigravityToolsController";

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [],
  create: (context, { get }) => {
    const threads = get("antigravityThreadOperations");
    const configuration = get("antigravityConfiguration");
    const tools = new AntigravityToolsController({
      threads, transcript: get("antigravityTranscriptAdapter"), prepareExecution: createWorkbenchSandboxShell(context, { get }),
    });
    const signIn = new ProviderSignInSession({
      provider: "antigravity", adapter: get("antigravitySignIn"), onAccountChanged: () => configuration.accountChanged(),
    });
    return {
      registrations: {
        antigravityProvider: {
          threads, tools, interactions: threads.interactions, context: threads.context,
          // Off until the user is ready for Workbench to contact agy: limits and the sign-in row both run `agy usage`.
          // account: { limits: { read: () => configuration.accountLimits() }, signIn },
          configuration: {
            modelContext: { read: async () => [] },
            models: { read: options => configuration.models(options) },
            guidance: { contains: async sections => sections.map(() => false) },
          },
        },
      },
      start: () => undefined,
      dispose: () => signIn.dispose(),
    };
  },
  description: "Reload Antigravity provider definition.",
  lifecycle: "atomic",
  provides: ["antigravityProvider"],
  requires: [
    "antigravityConfiguration", "antigravityThreadOperations", "antigravityTranscriptAdapter", "antigravitySignIn",
    ...WORKBENCH_SANDBOX_SHELL_REQUIRES,
  ],
  safeAll: true,
  scope: "server:antigravity/def",
});
