/*
 * Exports:
 * - WorkbenchCodexInstructionSource: request-inherited or cwd-owned context for internal resume configuration.
 * - WorkbenchCodexInstructionPort: request-augmentation boundary consumed by the bridge, and pinning creation builds once ids exist.
 * - WorkbenchCodexThreadConfiguration: daemon-resolved settings, the model's maximum window and validated thread ownership.
 * - default WorkbenchCodexInstructionAdapter: place Workbench-built thread instructions, settings and project-local MCP config into Codex requests.
 */
import path from "node:path";
import { isSamePath } from "workbench-shared/same-path";
import buildWorkbenchOwnedPromptFields from "./codex-owned-prompt";
import type { WorkbenchComposerSettings, WorkbenchProjectRoot } from "workbench-shared/types";

import type { WorkbenchPromptInstructions } from "../../lib/workbench/instructions/WorkbenchPromptFiles";
import type { JsonRpcRequest } from "../../bridge-types";
import type WorkbenchThreadInstructionBuilder from "../../thread/WorkbenchThreadInstructionBuilder";
import type { WorkbenchInstructionPin } from "../../thread/WorkbenchThreadInstructionPins";
import { WORKBENCH_INSTRUCTION_PIN_FIELD } from "./codex-instruction-pin";
import { withWorkbenchCodexMcpConfig } from "./workbench-codex-mcp-config";
import { readWorkbenchPromptContext, WORKBENCH_PROMPT_CONTEXT_FIELD } from "../workbench-prompt-context";
import { withWorkbenchCodexSandboxConfig } from "./codex-sandbox-policy";

export type WorkbenchCodexInstructionSource =
  | { readonly kind: "cwd"; readonly cwd?: string | null }
  | { readonly kind: "request"; readonly request: JsonRpcRequest };

export interface WorkbenchCodexThreadConfiguration {
  cwd: string;
  /** The model's largest window from Codex's catalogue; null when the catalogue does not know the model. */
  maxContextWindowTokens: number | null;
  projectId: string;
  roots: readonly WorkbenchProjectRoot[];
  settings: WorkbenchComposerSettings;
  subagentName: string | null;
  threadId: string | null;
}

export interface WorkbenchCodexInstructionPort {
  augment(message: JsonRpcRequest, method: string | null): Promise<JsonRpcRequest>;
  createThreadResume(params: Record<string, unknown>, source: WorkbenchCodexInstructionSource): JsonRpcRequest;
  /** Pin what a creation request carried in WORKBENCH_INSTRUCTION_PIN_FIELD, under the Workbench thread Codex created. */
  pinCreated(threadId: string, delivered: WorkbenchInstructionPin): Promise<void>;
}

function isPromptAugmentedThreadMethod(method: string | null) {
  return method === "thread/start" || method === "thread/resume" || method === "thread/fork";
}

function asRecord(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function buildWorkbenchManagedThreadConfig(params: Record<string, unknown>, overrides: Record<string, unknown>) {
  return {
    ...asRecord(params.config),
    bypass_hook_trust: true,
    ...overrides,
  };
}

function buildWorkbenchOwnedPromptParams(
  params: Record<string, unknown>, promptInstructions: Pick<WorkbenchPromptInstructions, "baseInstructions" | "developerInstructions">,
) {
  const fields = buildWorkbenchOwnedPromptFields(promptInstructions.baseInstructions, promptInstructions.developerInstructions);
  return {
    ...params,
    ...fields,
    config: buildWorkbenchManagedThreadConfig(params, fields.config),
  };
}

export default class WorkbenchCodexInstructionAdapter implements WorkbenchCodexInstructionPort {
  private readonly workbenchRoot: string;

  constructor(
    private readonly bridgeUrl: string,
    workbenchRoot: string,
    /** Builds and pins the thread's instructions. */
    private readonly instructions: Pick<WorkbenchThreadInstructionBuilder, "build" | "pin">,
  ) {
    this.workbenchRoot = path.resolve(workbenchRoot);
  }

  private withMcpConfig(params: Record<string, unknown>, cwd?: string | null, subagentName?: string | null) {
    return withWorkbenchCodexMcpConfig(params, this.bridgeUrl, {
      projectLocal: typeof cwd === "string" && cwd.trim() !== "" && isSamePath(cwd, this.workbenchRoot),
      subagent: Boolean(subagentName?.trim()),
    });
  }

  createThreadResume(params: Record<string, unknown>, source: WorkbenchCodexInstructionSource): JsonRpcRequest {
    const promptContext = source.kind === "request" ? readWorkbenchPromptContext(source.request) : null;
    const sourceModel = source.kind === "request" ? asRecord(source.request.params).model : null;
    const sourceCwd = source.kind === "request"
      ? promptContext?.cwd ?? (typeof params.cwd === "string" ? params.cwd : null)
      : source.cwd;
    return {
      method: "thread/resume",
      params: this.withMcpConfig({
        ...params,
        ...(typeof sourceModel === "string" ? { model: sourceModel } : {}),
      }, sourceCwd, promptContext?.subagentName),
      ...(promptContext ? { [WORKBENCH_PROMPT_CONTEXT_FIELD]: promptContext } : {}),
    };
  }

  withThreadConfiguration(message: JsonRpcRequest, configuration: WorkbenchCodexThreadConfiguration): JsonRpcRequest {
    const { settings, maxContextWindowTokens, ...ownership } = configuration;
    if (settings.harness !== "codex") throw new Error("Codex admission requires a Codex composer profile.");
    const params = asRecord(message.params);
    const caller = readWorkbenchPromptContext(message);
    const collaborationMode = asRecord(params.collaborationMode);
    const ownedParams = {
      ...params,
      cwd: configuration.cwd,
      model: settings.model,
      serviceTier: settings.serviceTier,
    };
    const configuredParams = message.method === "turn/start" ? {
      ...ownedParams,
      effort: settings.reasoningEffort,
      ...(params.collaborationMode ? {
        collaborationMode: {
          ...collaborationMode,
          settings: { ...asRecord(collaborationMode.settings), model: settings.model, reasoning_effort: settings.reasoningEffort },
        },
      } : {}),
    } : withWorkbenchCodexSandboxConfig({
      ...ownedParams,
      config: {
        // Workbench spills oversized wb output itself, so Codex's own cut is only a crash guard.
        tool_output_token_limit: 50_000,
        ...asRecord(params.config), model: settings.model, model_reasoning_effort: settings.reasoningEffort,
        // Workbench owns compaction from the selected window, so Codex always runs at the largest one and never needs its own.
        ...(maxContextWindowTokens !== null ? { model_context_window: maxContextWindowTokens } : {}),
        // The body scope stops Codex clamping this limit to 90% of the window, leaving only its hard window edge.
        model_auto_compact_token_limit: Number.MAX_SAFE_INTEGER,
        model_auto_compact_token_limit_scope: "body_after_prefix",
      },
    });
    return {
      ...message,
      [WORKBENCH_PROMPT_CONTEXT_FIELD]: {
        ...caller, ...ownership, agentPath: settings.agentPath,
        workflowIds: caller?.workflowIds ?? [configuration.subagentName ? "subagent" : "default"],
      },
      params: configuredParams,
    };
  }

  /** Thread creation, resume and fork carry Workbench-built instructions; turns carry nothing extra, since context arrives as developer items. */
  async augment(message: JsonRpcRequest, method: string | null) {
    if (!isPromptAugmentedThreadMethod(method)) return message;
    const promptContext = readWorkbenchPromptContext(message);
    if (!promptContext) return message;
    const params = asRecord(message.params);
    // This adapter installs Workbench MCP even before native creation returns an id.
    const { activatedSkillPaths: _skills, ...request } = promptContext;
    const promptInstructions = await this.instructions.build({
      ...request,
      harness: "codex",
      model: typeof params.model === "string" ? params.model : null,
      threadId: promptContext.threadId ?? null,
    });
    return {
      ...message,
      ...(promptInstructions.unpinned ? { [WORKBENCH_INSTRUCTION_PIN_FIELD]: promptInstructions.unpinned } : {}),
      params: this.withMcpConfig(buildWorkbenchOwnedPromptParams(params, promptInstructions), promptContext.cwd, promptContext.subagentName),
    };
  }

  async pinCreated(threadId: string, delivered: WorkbenchInstructionPin) {
    await this.instructions.pin(threadId, delivered);
  }
}
