/*
 * Exports:
 * - JsonPrimitive: scalar JSON transport value.
 * - WorkbenchAgentCommandEffects: write-effect declarations.
 * - managedWorkbenchAgentCommandBody: validated managed identity for command requests.
 * - JsonValue/WorkbenchAgentCommandRequest/WorkbenchAgentCommandResponseKind/WorkbenchAgentMcpRuntimeDrainPolicy: transport and MCP lifecycle contracts.
 * - WorkbenchAgentCommandContext/WorkbenchAgentCommandDefinition: invocation context and registry definitions.
 * - WorkbenchCommandAudienceRule: declarative harness, root-only and local-capability gates a definition places on its callers.
 * - WorkbenchLocalCapability: a local capability setting a command can require.
 * - defineWorkbenchAgentCommand: preserve schema inference at the registry boundary, render `messageFile` templates into their text field,
 *   refuse machine-scope input from callers neither at the Workbench root nor on the daemon project, invalid tool markup in agent-facing input and calls the caller's guards on the tool
 *   that runs refuse, carry the rendered input (and a template's filled fields) on each request for its transcript row, keep
 *   capability-gated commands deferred, CLI-open commands read-only and idempotent, and wait-describing commands workdir-free.
 * - getWorkbenchAgentCommandToolName: canonical MCP command name.
 * - isWorkbenchAgentCommandOnMcp: whether the wb MCP server offers a command at all.
 * - getWorkbenchAgentCommand/postWorkbenchAgentCommand/queryWorkbenchAgentCommandPath: request construction.
 * - createWorkbenchAgentMcpRuntimeReloadInterruption: private reload re-entry signal.
 * - isWorkbenchAgentMcpRuntimeReloadInterruption: recognise cross-generation reload re-entry.
 */
import { z } from "workbench-shared/schema";
import type { ProviderKey } from "workbench-shared/workbench/provider/provider-key";
import type { WorkbenchLocalCapabilitySettings } from "workbench-shared/types";
import type { WorkbenchThreadWaitingFor } from "workbench-shared/workbench/thread/thread-state";
import { findWorkbenchToolReferenceProblems } from "../instructions/tool-reference-markup";
import { MessageTemplateInputSchema, renderWorkbenchMessageTemplate } from "../messages/message-template";

export type WorkbenchLocalCapability = keyof WorkbenchLocalCapabilitySettings;

export type JsonPrimitive = boolean | number | string | null;
export type JsonValue = JsonPrimitive | JsonValue[] | { [key: string]: JsonValue };

export type WorkbenchAgentCommandResponseKind =
  | "browse-command"
  | "browse-session-control"
  | "git-arc-add"
  | "git-arc-adopt"
  | "git-arc-claims"
  | "git-arc-status"
  | "git-arc-compare"
  | "git-arc-continue"
  | "git-arc-diff"
  | "git-arc-edit"
  | "git-arc-history"
  | "git-arc-plan"
  | "git-arc-propose"
  | "git-arc-release"
  | "git-arc-remove"
  | "git-arc-restore"
  | "git-arc-start"
  | "git-arc-stack"
  | "git-arc-stash"
  | "git-arc-stash-dirt"
  | "git-arc-unstack"
  | "git-arc-restack"
  | "git-arc-unstash"
  | "git-arc-unstash-dirt"
  | "git-arc-wait"
  | "json"
  | "native"
  | "reload-dirt"
  | "reload-ownership"
  | "daemon-reload"
  | "subagent-create"
  | "subagent-list"
  | "subagent-settle"
  | "subagent-wait"
  | "thread-status"
  | "thread-refresh"
  | "thread-title-get"
  | "thread-title"
  | "tool-result";

export interface WorkbenchAgentCommandRequest {
  body?: { [key: string]: JsonValue };
  commandName?: string;
  method: "GET" | "POST";
  path: string;
  responseKind: WorkbenchAgentCommandResponseKind;
  waitForReload?: boolean;
  /** Original invocation lifetime, distinct from a replaceable command-generation signal. Never transported. */
  lifetimeSignal?: AbortSignal;
  /** For waits-while-waiting commands: brackets each stretch spent waiting on other threads. Never transported. */
  waitPhase?: (waiting: boolean) => void;
  /** The validated input the request was built from, templates rendered: what the call's transcript row shows. Never transported. */
  toolInput?: object;
  /** The fields a `messageFile` template filled, which the call's row shows beside its raw arguments. Never transported. */
  renderedInput?: { [field: string]: string };
}

export interface WorkbenchAgentCommandContext {
  /** Caller explicitly opted into store reads for this invocation, never daemon-global permission. */
  allowStoreRead?: boolean;
  callerHarness: string;
  callerThreadId: string | null;
  cwd: string;
  /** Every Workbench tool id this daemon serves; `<tool id>` markup in agent-facing input must name one. */
  knownToolIds: ReadonlySet<string>;
  /** May use root-only commands and input: a managed thread at the Workbench repository root, or an unmanaged caller. */
  workbenchRoot: boolean;
  /** May use machine-scope input though not at the Workbench root: a thread on this machine's daemon project. */
  machineScope?: true;
  workbenchOrigin: string | null;
  /** The caller's tool guards on one call's rendered input: null lets it through, otherwise the refusal. */
  checkGuards?: (toolName: string, input: object) => Promise<string | null>;
}

export interface WorkbenchAgentCommandEffects {
  destructive?: boolean;
  idempotent?: boolean;
  openWorld?: boolean;
  readOnly?: boolean;
}

export type WorkbenchAgentMcpRuntimeDrainPolicy =
  | "abort-at-deadline"
  | "abort-immediately"
  | "preserve-across-reload";

const MCP_RUNTIME_RELOAD_INTERRUPTION_KEY = Symbol.for("workbench.agentMcpRuntimeReloadInterruption.v1");

export function createWorkbenchAgentMcpRuntimeReloadInterruption() {
  const error = new Error("Workbench command generation was replaced.");
  Reflect.set(error, MCP_RUNTIME_RELOAD_INTERRUPTION_KEY, true);
  return error;
}

/** The daemon reads the caller's provider from its thread's binding; the body names only the thread. */
export function managedWorkbenchAgentCommandBody({ callerThreadId, cwd }: Pick<WorkbenchAgentCommandContext, "callerThreadId" | "cwd">) {
  if (!callerThreadId) throw new Error("A managed Workbench thread identity is required.");
  return { cwd, threadId: callerThreadId };
}

export function isWorkbenchAgentMcpRuntimeReloadInterruption(error: unknown) {
  return error instanceof Error && Reflect.get(error, MCP_RUNTIME_RELOAD_INTERRUPTION_KEY) === true;
}

/** Parent-only commands are listed by name in `WORKBENCH_PARENT_ONLY_TOOLS`, which provider permission edges also read. */
export interface WorkbenchCommandAudienceRule {
  /** Providers that may use this command; omitted means every provider. */
  harnesses?: readonly ProviderKey[];
  /** Usable only by managed threads at the Workbench repository root, and by unmanaged callers. */
  rootOnly?: true;
  /** Usable only while this local capability is enabled; such commands must be MCP-deferred so preloaded lists never change. */
  requiresCapability?: WorkbenchLocalCapability;
}

export interface WorkbenchAgentCommandDefinition {
  aliases?: readonly (readonly string[])[];
  audience?: WorkbenchCommandAudienceRule;
  buildRequestFromCli(args: string[], context: WorkbenchAgentCommandContext): Promise<WorkbenchAgentCommandRequest>;
  buildRequestFromJson(input: object, context: WorkbenchAgentCommandContext): Promise<WorkbenchAgentCommandRequest>;
  /** The input CLI arguments name, before rendering or checks, for a refused call's row; null when they do not parse. */
  readCliInput(args: string[]): object | null;
  /** MCP-only agents may also run it through the wb CLI: it is read-only and idempotent, so skipping MCP batch ordering is harmless. */
  cliOpen?: true;
  /** Machine data for tools an agent's shell runs (builds, linters, gates): their wb CLI calls are the tool's, not the agent's, so they record no transcript row. */
  forTools?: true;
  description: string;
  effects: WorkbenchAgentCommandEffects;
  /** Not preloaded as an MCP tool; agents find it with `mcp_tools` and run it with `mcp_call` on server `wb`. */
  mcpDeferred?: boolean;
  /** Execute without recording MCP arguments or results in the conversation transcript. */
  hideMcpTranscript?: boolean;
  hideFromRootHelp?: boolean;
  helpGroups: readonly string[];
  inputSchema: z.ZodType;
  mcpCodeModeEligible?: boolean;
  /** Its output never spills: the text is the point, or the tool budgets its own pages close to the limit. */
  mcpFullOutput?: true;
  mcpRuntimeDrainPolicy?: WorkbenchAgentMcpRuntimeDrainPolicy;
  /** A long wait that steers interrupt; `while-waiting` only for the stretches its request's `waitPhase` brackets. */
  mcpSteerInterruptible?: boolean | "while-waiting";
  /** The command owns its bounded wait; do not add an MCP-only deadline. */
  mcpWaitTimeout?: false;
  /** Where shells yield, its detached call takes `yield_ms` and yields like a shell, collected by `shell_wait`. */
  mcpYields?: true;
  /**
   * Its MCP calls run under a subagent's shell policy, matched as this command text; its CLI form needs none, since the
   * shell running it is already capped.
   */
  mcpShellPolicyCommand?: (input: object) => string;
  /** What its long wait waits on, shown on the waiting thread's row; unset reads as `other`. */
  mcpWaitsFor?: (input: object) => WorkbenchThreadWaitingFor;
  /** Its behaviour follows one cwd, so MCP callers, who cannot `cd`, may name it as `workdir`. */
  mcpWorkdir?: true;
  /** Tool ids its MCP result reveals in full, once per agent context, because calling it means the agent needs them next. */
  mcpRevealsTools?: readonly string[];
  usage: string;
  /** Usage shown instead of `usage` to callers allowed machine-scope input, documenting those options. */
  machineScopeUsage?: string;
  words: readonly string[];
}

interface TypedWorkbenchAgentCommandDefinition<TSchema extends z.ZodType<object>> {
  aliases?: readonly (readonly string[])[];
  audience?: WorkbenchCommandAudienceRule;
  buildRequest(input: z.output<TSchema>, context: WorkbenchAgentCommandContext): Promise<WorkbenchAgentCommandRequest> | WorkbenchAgentCommandRequest;
  cliOpen?: true;
  forTools?: true;
  description: string;
  effects?: WorkbenchAgentCommandEffects;
  /** The tool a call runs and its own input, when that is not this command and its input; guards check what runs. */
  guardTarget?: (input: z.output<TSchema>) => { tool: string; input: object };
  mcpDeferred?: boolean;
  hideMcpTranscript?: boolean;
  hideFromRootHelp?: boolean;
  helpGroups: readonly string[];
  inputSchema: TSchema;
  mcpCodeModeEligible?: boolean;
  mcpFullOutput?: true;
  mcpRuntimeDrainPolicy?: WorkbenchAgentMcpRuntimeDrainPolicy;
  mcpSteerInterruptible?: boolean | "while-waiting";
  mcpWaitTimeout?: false;
  mcpYields?: true;
  mcpShellPolicyCommand?: (input: z.output<TSchema>) => string;
  mcpWaitsFor?: (input: z.output<TSchema>) => WorkbenchThreadWaitingFor;
  mcpWorkdir?: true;
  mcpRevealsTools?: readonly string[];
  parseCliArgs(args: string[]): z.input<TSchema>;
  /** Input fields reaching across projects: only Workbench-root and daemon-project callers may set them; anyone else is refused. */
  machineScopeInput?: readonly (keyof z.output<TSchema> & string)[];
  /** Agent-facing text fields whose `<tool id>` markup must parse and name a known tool before anything is sent. */
  toolReferenceInput?: readonly (keyof z.output<TSchema> & string)[];
  /** The text field a `messageFile` template renders into before checks and guards; the schema spreads `MessageTemplateFields`. */
  templateInput?: string;
  usage: string;
  machineScopeUsage?: string;
  words: readonly string[];
}

/** The input with its template rendered into `field`, so markup checks, guards and the request all see the text that is sent. */
async function withRenderedTemplate<Input extends object>(
  parsed: Input, field: string | undefined, cwd: string,
): Promise<{ input: Input; rendered: { [field: string]: string } | null }> {
  if (!field) return { input: parsed, rendered: null };
  const { messageFile, messageArgs } = MessageTemplateInputSchema.parse(parsed);
  if (!messageFile) return { input: parsed, rendered: null };
  const text = await renderWorkbenchMessageTemplate(cwd, messageFile, messageArgs);
  return { input: { ...parsed, [field]: text }, rendered: { [field]: text } };
}

export function defineWorkbenchAgentCommand<TSchema extends z.ZodType<object>>(
  definition: TypedWorkbenchAgentCommandDefinition<TSchema>,
): WorkbenchAgentCommandDefinition {
  if (definition.audience?.requiresCapability && !definition.mcpDeferred) {
    throw new Error(`Capability-gated command ${definition.words.join(" ")} must be MCP-deferred.`);
  }
  if (definition.cliOpen && !(definition.effects?.readOnly && definition.effects.idempotent)) {
    throw new Error(`CLI-open command ${definition.words.join(" ")} must be read-only and idempotent.`);
  }
  if (definition.mcpWaitsFor && definition.mcpWorkdir) {
    throw new Error(`Command ${definition.words.join(" ")} reads its wait from input that still holds \`workdir\`, so it cannot take one.`);
  }
  const buildValidatedRequest = async (input: unknown, context: WorkbenchAgentCommandContext) => {
    const { input: parsed, rendered } = await withRenderedTemplate(definition.inputSchema.parse(input), definition.templateInput, context.cwd);
    const crossProject = context.workbenchRoot || context.machineScope
      ? undefined : definition.machineScopeInput?.find(field => Boolean(parsed[field]));
    if (crossProject) {
      throw new Error(`${crossProject} is available only to threads at the Workbench repository root or on this machine's daemon project.`);
    }
    const markupProblems = (definition.toolReferenceInput ?? []).flatMap((field) => {
      const value: unknown = parsed[field];
      const problems = typeof value === "string" ? findWorkbenchToolReferenceProblems(value, context.knownToolIds) : [];
      return problems.map(problem => `${field}: ${problem}`);
    });
    if (markupProblems.length) throw new Error(`Invalid tool markup:\n- ${markupProblems.join("\n- ")}`);
    const guarded = definition.guardTarget?.(parsed) ?? { tool: getWorkbenchAgentCommandToolName(definition), input: parsed };
    const refusal = await context.checkGuards?.(guarded.tool, guarded.input);
    if (refusal) throw new Error(refusal);
    const request = await definition.buildRequest(parsed, context);
    Object.defineProperty(request, "commandName", {
      enumerable: false,
      value: definition.words.join(" "),
    });
    Object.defineProperty(request, "toolInput", { enumerable: false, value: parsed });
    if (rendered) Object.defineProperty(request, "renderedInput", { enumerable: false, value: rendered });
    return request;
  };
  const shellPolicyCommand = definition.mcpShellPolicyCommand;
  const waitsFor = definition.mcpWaitsFor;
  return {
    aliases: definition.aliases,
    audience: definition.audience,
    buildRequestFromCli: async (args, context) => await buildValidatedRequest(definition.parseCliArgs(args), context),
    buildRequestFromJson: buildValidatedRequest,
    readCliInput: (args) => {
      try {
        const parsed = definition.inputSchema.safeParse(definition.parseCliArgs(args));
        return parsed.success ? parsed.data : null;
      } catch {
        return null;
      }
    },
    cliOpen: definition.cliOpen,
    forTools: definition.forTools,
    description: definition.description,
    effects: definition.effects ?? {},
    mcpDeferred: definition.mcpDeferred,
    hideMcpTranscript: definition.hideMcpTranscript,
    hideFromRootHelp: definition.hideFromRootHelp,
    helpGroups: definition.helpGroups,
    inputSchema: definition.inputSchema,
    mcpCodeModeEligible: definition.mcpCodeModeEligible,
    mcpFullOutput: definition.mcpFullOutput,
    mcpRuntimeDrainPolicy: definition.mcpRuntimeDrainPolicy,
    mcpSteerInterruptible: definition.mcpSteerInterruptible,
    mcpWaitTimeout: definition.mcpWaitTimeout,
    mcpYields: definition.mcpYields,
    ...(shellPolicyCommand
      ? { mcpShellPolicyCommand: (input: object) => shellPolicyCommand(definition.inputSchema.parse(input)) }
      : {}),
    ...(waitsFor ? { mcpWaitsFor: (input: object) => waitsFor(definition.inputSchema.parse(input)) } : {}),
    mcpWorkdir: definition.mcpWorkdir,
    mcpRevealsTools: definition.mcpRevealsTools,
    usage: definition.usage,
    machineScopeUsage: definition.machineScopeUsage,
    words: definition.words,
  };
}

export function getWorkbenchAgentCommandToolName(definition: Pick<WorkbenchAgentCommandDefinition, "words">) {
  return definition.words.join("_");
}

/** Whether the wb MCP server offers this command, directly or through `mcp_call`; deferred commands hidden from help are CLI-only. */
export function isWorkbenchAgentCommandOnMcp(definition: Pick<WorkbenchAgentCommandDefinition, "hideFromRootHelp" | "mcpDeferred">) {
  return !(definition.mcpDeferred && definition.hideFromRootHelp);
}

export function postWorkbenchAgentCommand(
  path: string,
  body: WorkbenchAgentCommandRequest["body"],
  responseKind: WorkbenchAgentCommandResponseKind = "native",
): WorkbenchAgentCommandRequest {
  return { body, method: "POST", path, responseKind };
}

export function getWorkbenchAgentCommand(
  path: string,
  responseKind: WorkbenchAgentCommandResponseKind = "native",
): WorkbenchAgentCommandRequest {
  return { method: "GET", path, responseKind };
}

export function queryWorkbenchAgentCommandPath(
  pathname: string,
  values: Record<string, string | readonly string[] | null>,
) {
  const query = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (Array.isArray(value)) {
      value.filter(Boolean).forEach((entry) => query.append(key, entry));
    } else if (typeof value === "string" && value) {
      query.set(key, value);
    }
  }
  const suffix = query.toString();
  return suffix ? `${pathname}?${suffix}` : pathname;
}
