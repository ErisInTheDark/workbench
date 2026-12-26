/*
 * Exports:
 * - OpenCodeWorkbenchPluginOptions: injectable companion boundaries for focused tests.
 * - createOpenCodeWorkbenchPlugin: create the process-local OpenCode companion.
 * - MANAGED_NATIVE_TOOLS: the only native tools managed Workbench sessions keep; all others are hidden and denied.
 * - default plugin: preserve ordinary OpenCode sessions while adapting managed Workbench sessions.
 */
import type { Plugin } from "@opencode/plugin/promise/plugin";
import OpenCodeCompanionToolsController, { type CompanionToolClient } from "./OpenCodeCompanionToolsController";
import OpenCodePatchStreamController from "./OpenCodePatchStreamController";
import OpenCodeFileEvidenceController from "./OpenCodeFileEvidenceController";
import OpenCodeStreamCutController from "./OpenCodeStreamCutController";
import { OPENCODE_COMMENTARY_HINT, registerOpenCodeCommentaryTool } from "./open-code-commentary-tool";
import { registerOpenCodeEndTurnTool } from "./open-code-end-turn-tool";
import CommandCodeQuotaController from "./quota/CommandCodeQuotaController";
import OpenDesignGoController, { OPENDESIGN_GO_PROVIDER_ID } from "./opendesign/OpenDesignGoController";
import { readOpenCodeGoQuota, resolveOpenCodeGoCredential } from "./quota/opencode-go-quota";
import { readOpenDesignGoQuota } from "./quota/opendesign-go-quota";
import { readSyntheticQuota } from "./quota/synthetic-quota";
import { resolveOpenCodeProviderCredential } from "./quota/provider-credential";
import {
  isOpenCodeWorkbenchToolName,
  OPENCODE_COMMENTARY_TOOL_NAME,
  isOpenCodeEventSubscribeCall,
  isOpenCodeTaskStatusCall,
  openCodeWorkbenchRpc,
} from "../opencode-workbench-rpc";

const WORKBENCH_PLUGIN_ID = "workbench";
const MANAGED_CODE_MODE_SCOPE =
  "Call the nested Workbench tools listed here only. Native OpenCode tools such as edit, write, and patch and direct `wbex_*` tools remain direct OpenCode tools outside this catalogue.";
/**
 * Managed sessions expose only these native tools, so new OpenCode tools stay hidden until listed. wb replaces shell,
 * search, web access, skills, questions and subagents; native read hangs on missing paths and directories, so agents read
 * through the wb shell. `execute` hosts the nested code-mode wb tools.
 */
export const MANAGED_NATIVE_TOOLS: ReadonlySet<string> = new Set(["edit", "write", "patch", "execute"]);
const OPENCODE_HOSTED_PROVIDERS = new Set(["opencode", "opencode-go"]);

function isManagedTool(tool: string) {
  return MANAGED_NATIVE_TOOLS.has(tool) || isOpenCodeWorkbenchToolName(tool) || tool === OPENCODE_COMMENTARY_TOOL_NAME;
}

export interface OpenCodeWorkbenchPluginOptions {
  connectTools?: (url: string) => Promise<CompanionToolClient>;
  isManagedSession?: (sessionID: string) => Promise<boolean>;
  resolveDaemonOrigin?: () => Promise<string>;
  fetch?: typeof fetch;
}

function isManagedMetadata(metadata: Record<string, unknown> | undefined) {
  const workbench = metadata?.workbench;
  return Boolean(workbench && typeof workbench === "object"
    && "managed" in workbench && workbench.managed === true);
}

export function createOpenCodeWorkbenchPlugin(
  options: OpenCodeWorkbenchPluginOptions = {},
): Plugin {
  return {
    id: WORKBENCH_PLUGIN_ID,
    setup: async context => {
      const isManagedSession = options.isManagedSession ?? (async sessionID =>
        isManagedMetadata((await context.session.get({ sessionID })).metadata));
      const cuts = new OpenCodeStreamCutController({
        isManagedSession,
        hint: async sessionID => {
          await context.session.synthetic({ sessionID, text: OPENCODE_COMMENTARY_HINT, delivery: "steer" });
        },
        warn: message => console.warn(`[workbench-opencode-cut] ${message}`),
      });
      const tools = new OpenCodeCompanionToolsController({
        ...options,
        isManagedSession,
        succeeded: (sessionID, name, input) => {
          if (isOpenCodeTaskStatusCall(name, input)) cuts.taskStatusSet(sessionID);
          if (isOpenCodeEventSubscribeCall(name, input)) cuts.listening(sessionID);
        },
      });
      await tools.load().catch(async error => {
        try { await tools.dispose(); }
        catch (cleanup) { throw new AggregateError([error, cleanup], "Workbench catalogue loading and cleanup failed.", { cause: cleanup }); }
        throw error;
      });
      const commandCode = new CommandCodeQuotaController({
        resolveCredential: () => resolveOpenCodeProviderCredential(context, "commandcode"),
      });
      const openDesign = new OpenDesignGoController({
        resolveCredential: () => resolveOpenCodeProviderCredential(context, OPENDESIGN_GO_PROVIDER_ID),
        reloadProviders: () => context.provider.reload(),
      });
      const rpc = await context.rpc.register(openCodeWorkbenchRpc, {
        goQuota: async (_input, { signal }) => readOpenCodeGoQuota({
          signal,
          resolveCredential: () => resolveOpenCodeGoCredential(context),
        }),
        commandCodeQuota: async (_input, { signal }) => commandCode.read(signal),
        syntheticQuota: async (_input, { signal }) => readSyntheticQuota({
          signal,
          resolveCredential: () => resolveOpenCodeProviderCredential(context, "synthetic"),
        }),
        openDesignGoQuota: async (_input, { signal }) => readOpenDesignGoQuota({
          signal,
          resolveCredential: () => resolveOpenCodeProviderCredential(context, OPENDESIGN_GO_PROVIDER_ID),
        }),
      }).catch(async error => {
        const closed = await Promise.allSettled([tools.dispose(), commandCode.dispose(), openDesign.dispose()]);
        throw new AggregateError([error, ...closed.flatMap(result => result.status === "rejected" ? [result.reason] : [])],
          "Workbench companion RPC registration failed.");
      });
      const files = new OpenCodeFileEvidenceController({
        isManagedSession,
        resolveCwd: async sessionID => (await context.session.get({ sessionID })).location.directory,
        warn: message => console.warn(`[workbench-opencode-files] ${message}`),
      });
      const patches = new OpenCodePatchStreamController({
        isManagedSession,
        isNewWrite: (sessionID, file) => files.isNewWrite(sessionID, file),
        emit: observation => rpc.events.emit("patchPreview", observation),
        warn: message => console.warn(`[workbench-opencode-preview] ${message}`),
      });
      const sessionLifetime = new AbortController();
      const sessionEvents = (async () => {
        try {
          for await (const event of context.event.subscribe({ signal: sessionLifetime.signal })) {
            if (event.type === "session.inbox.enqueued") {
              if (event.data.item.type === "user" && event.data.item.delivery === "steer") {
                await cuts.steerPending(event.data.sessionID, event.data.inboxID);
              }
            } else if (event.type === "session.inbox.delivery.changed") {
              if (event.data.delivery === "steer") await cuts.steerPending(event.data.sessionID, event.data.inboxID);
              else cuts.steerResolved(event.data.sessionID, event.data.inboxID);
            } else if (event.type === "session.inbox.delivered" || event.type === "session.inbox.cancelled") {
              cuts.steerResolved(event.data.sessionID, event.data.inboxID);
            } else if (event.type === "session.execution.succeeded" || event.type === "session.execution.failed"
              || event.type === "session.execution.interrupted") {
              cuts.settleSession(event.data.sessionID);
              await Promise.all([patches.settleSession(event.data.sessionID), files.settleSession(event.data.sessionID)]);
            } else if (event.type === "credential.updated"
              || (event.type === "credential.switched" && event.data.integrationID === OPENDESIGN_GO_PROVIDER_ID)) {
              void openDesign.refresh();
            }
          }
          if (!sessionLifetime.signal.aborted) {
            console.warn("[workbench-opencode] Session event subscription ended; previews and stream cuts disabled.");
            cuts.dispose();
            await Promise.all([patches.dispose(), files.dispose()]);
          }
        } catch {
          if (!sessionLifetime.signal.aborted) {
            console.warn("[workbench-opencode] Session event subscription failed; previews and stream cuts disabled.");
            cuts.dispose();
            await Promise.all([patches.dispose(), files.dispose()]);
          }
        }
      })();
      const registrations = await Promise.allSettled([
        rpc,
        // Patch observation wraps the provider body first; the stream cutter wraps that, so a cut cancels both.
        context.session.hook("http.response", async input => {
          await patches.httpResponse(input);
          await cuts.httpResponse(input);
        }),
        context.session.hook("experimental.ws.send", input => patches.websocketSend(input)),
        context.session.hook("experimental.ws.receive", input => patches.websocketReceive(input)),
        // Workbench's web search always names a provider; searches naming none, like the user's own sessions', rotate between them.
        context.websearch.transform(editor => {
          if (editor.default.get() === undefined) editor.default.set("random");
        }),
        context.tool.transform(editor => {
          tools.register(editor);
          registerOpenCodeCommentaryTool(editor, sessionID => cuts.hasTaskStatus(sessionID));
          registerOpenCodeEndTurnTool(editor, sessionID => cuts.endTurn(sessionID));
        }),
        context.permission.hook("evaluate", async input => {
          if (input.action !== "edit") return;
          try {
            if (!await isManagedSession(input.sessionID)) return;
            const session = await context.session.get({ sessionID: input.sessionID });
            const decision = await tools.checkFiles(input.sessionID, input.resources, session.location.directory);
            if (decision.allowed === false) {
              input.effect = "deny";
              input.message = decision.reason;
            }
          } catch {
            console.warn("[workbench-opencode] Native file claim admission failed; mutation denied.");
            input.effect = "deny";
            input.message = "Workbench could not verify file claims. No files were changed. Restore the Workbench connection before retrying.";
          }
        }),
        context.session.hook("context", async input => {
          const managed = await isManagedSession(input.sessionID);
          const execute = input.tools.execute;
          if (managed && execute && !execute.description.includes(MANAGED_CODE_MODE_SCOPE)) {
            execute.description = `${execute.description}\n\n${MANAGED_CODE_MODE_SCOPE}`;
          }
          for (const tool of Object.keys(input.tools)) {
            if (managed ? !isManagedTool(tool)
              : isOpenCodeWorkbenchToolName(tool) || tool === OPENCODE_COMMENTARY_TOOL_NAME) {
              delete input.tools[tool];
            }
          }
        }),
        context.session.hook("http.request", input => {
          if (OPENCODE_HOSTED_PROVIDERS.has(input.model.providerID)) {
            const headers = new Headers(input.request.headers);
            headers.set("x-opencode-session", input.sessionID);
            headers.set("user-agent", `opencode/${context.app.version}`);
            input.request = new Request(input.request, { headers });
          }
        }),
        context.tool.hook("execute.before", async input => {
          cuts.toolCalled(input.sessionID, input.tool);
          if (!isManagedTool(input.tool) && await isManagedSession(input.sessionID)) {
            throw new Error(`Native OpenCode tool ${input.tool} is unavailable in a managed Workbench session.`);
          }
          await files.before(input);
        }),
        context.tool.hook("execute.after", input => files.after(input)),
        context.integration.transform(editor => openDesign.integrations(editor)),
        context.provider.transform(editor => openDesign.providers(editor)),
      ]);
      void openDesign.refresh();
      const dispose = async () => {
        sessionLifetime.abort();
        cuts.dispose();
        await Promise.all([sessionEvents, patches.dispose(), files.dispose(), commandCode.dispose(), openDesign.dispose()]);
        const closed = await Promise.allSettled([
          ...registrations.flatMap(result => result.status === "fulfilled" ? [result.value.dispose()] : []),
        ]);
        closed.push(...await Promise.allSettled([tools.dispose()]));
        const failures = closed.filter(result => result.status === "rejected");
        if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Workbench companion cleanup failed.");
      };
      const failures = registrations.filter(result => result.status === "rejected");
      if (failures.length) {
        await dispose();
        throw new AggregateError(failures.map(result => result.reason), "Workbench companion registration failed.");
      }
      return dispose;
    },
  };
}

export default createOpenCodeWorkbenchPlugin();
