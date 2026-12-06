/*
 * Exports:
 * - openCodeModelOption: expose native model metadata and the selectable context window Workbench compacts against.
 * - default OpenCodeProvider: bind graph-owned OpenCode capabilities, including integration sign-in and Workbench's provider config
 *   layer, to the daemon provider contract.
 */
import ReloadableNode from "../../runtime/ReloadableNode";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import OpenCodeToolsController from "./OpenCodeToolsController";
import createWorkbenchSandboxShell, { WORKBENCH_SANDBOX_SHELL_REQUIRES } from "../../exec/WorkbenchSandboxShell";
import { openCodeWorkbenchRpc } from "./opencode-workbench-rpc";
import { openCodeAccountLimits, readOpenCodeQuotaSources } from "./opencode-quota-sources";
import type OpenCodeServiceController from "./OpenCodeServiceController";
import OpenCodeSignInController from "./OpenCodeSignInController";
import ProviderSignInSession from "../ProviderSignInSession";
import { contextWindowFloor } from "workbench-shared/workbench/thread/thread-profile";

const OPEN_CODE_CONTEXT_MINIMUM = 51_000;

export function openCodeModelOption(
  model: Pick<Awaited<ReturnType<OpenCodeServiceController["readModelCatalog"]>>["models"][number],
    "id" | "providerID" | "modelID" | "name" | "family" | "enabled" | "status" | "variants" | "capabilities" | "limit">,
  defaultModelId?: string,
) {
  const contextWindow = {
    defaultTokens: model.limit.context,
    minimumTokens: Math.min(OPEN_CODE_CONTEXT_MINIMUM, model.limit.context),
    maximumTokens: model.limit.context,
  };
  return {
    id: `${model.providerID}/${model.modelID}`, displayName: model.name, description: model.family ?? "",
    hidden: !model.enabled || model.status === "deprecated", isDefault: defaultModelId === model.id,
    supportsPersonality: false, supportsReasoningEffort: model.variants.length > 0,
    supportedReasoningEfforts: model.variants.map(variant => variant.id), defaultReasoningEffort: null,
    supportsVision: model.capabilities.input.includes("image"), supportsFastMode: false,
    inputModalities: [...model.capabilities.input], maxContextWindowTokens: model.limit.context,
    contextWindow: contextWindow.maximumTokens > contextWindowFloor(contextWindow) ? contextWindow : null,
    additionalSpeedTiers: [], policyState: null, billingMultiplier: null,
  };
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [],
  create: (context, { get }) => {
    const service = get("openCodeService");
    const modelCatalog = get("openCodeModelCatalog");
    const threads = get("openCodeThreadOperations");
    const tools = new OpenCodeToolsController({
      transcript: {
        start: (input, context, caller) => threads.startToolTranscript(input, context, caller),
        finish: (reference, result) => threads.finishToolTranscript(reference, result),
        spilled: (reference, spill) => threads.spilledToolTranscript(reference, spill),
      },
      resolveCaller: (nativeThreadId, signal) => threads.resolveToolCaller(nativeThreadId, signal),
      prepareExecution: createWorkbenchSandboxShell(context, { get }),
    });
    const signIn = new ProviderSignInSession({
      provider: "opencode",
      adapter: new OpenCodeSignInController(() => service.acquire()),
    });
    const customModels = get("openCodeCustomModels");
    return {
      registrations: {
        openCodeProvider: {
          threads,
          context: threads.context,
          interactions: threads.interactions,
          browse: threads.browse,
          tools,
          account: {
            limits: {
              read: async () => openCodeAccountLimits(
                await readOpenCodeQuotaSources((await service.acquire()).rpc(openCodeWorkbenchRpc)),
              ),
            },
            signIn,
          },
          configuration: {
            modelContext: {
              read: async () => {
                const catalog = await modelCatalog.read();
                return catalog.models.flatMap(model => {
                  const option = openCodeModelOption(model, catalog.defaultModel?.id);
                  return option.contextWindow ? [{ model: option.id, ...option.contextWindow }] : [];
                });
              },
            },
            models: {
              read: async options => {
                const catalog = await modelCatalog.read(undefined, options);
                return catalog.models.map(model => openCodeModelOption(model, catalog.defaultModel?.id));
              },
            },
            guidance: { contains: async sections => sections.map(() => false) },
            customModels: {
              read: () => customModels.read(),
              update: edits => customModels.update(edits),
            },
          },
        },
      },
      start: () => undefined,
      dispose: () => signIn.dispose(),
    };
  },
  description: "Reload the OpenCode provider definition.",
  lifecycle: "atomic",
  provides: ["openCodeProvider"],
  requires: ["openCodeService", "openCodeModelCatalog", "openCodeCustomModels", "openCodeThreadOperations", ...WORKBENCH_SANDBOX_SHELL_REQUIRES],
  safeAll: true,
  scope: "server:opencode/def",
});
