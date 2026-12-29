/*
 * Exports:
 * - ACP_SEAMS/AGY_CLI_SEAMS: every ACP method and `agy` subcommand t3code's Antigravity integration uses, each with the t3code
 *   source that uses it and whether Workbench uses it yet; nothing outside these lists may reach `agy`.
 * - AGY_ACP_FLAGS/AGY_MCP_TOOL_META: the `agy acp` launch flags and MCP tool `_meta` keys reaching agy, each with its source.
 * - AcpClientMethod/AcpAgentMethod/isEnabledClientSeam/isEnabledAgentSeam: enabled seams Workbench sends and receives.
 * - AcpClientInbound: an enabled agent message, as the client reads it off the wire.
 * - acpInitializeRequest: the initialize payload t3code sends, under Workbench's own client identity.
 * - Acp*Schema and their types, readConfigOptions/configValues: the answers and agent messages Workbench reads, validated at the edge.
 * - default AcpClient: typed requests for exactly the enabled client seams over one wire.
 */
import { z } from "workbench-shared/schema";
import type { AcpInbound, AcpWire, AcpWireRead } from "./acp-wire";

/** t3code @ b046b094619084c3e507d6ddfbf23da9b6817d5a. */
const T3CODE = "https://github.com/pingdotgg/t3code/blob/b046b094619084c3e507d6ddfbf23da9b6817d5a/";
const RUNTIME = `${T3CODE}packages/provider-acp/src/server/AcpSessionRuntime.ts`;
const ADAPTER = `${T3CODE}packages/provider-acp/src/server/adapter.ts`;
const SUPPORT = `${T3CODE}apps/server/src/provider/acp/AntigravityAcpSupport.ts`;

interface AcpSeam {
  /** `request`: answered by id. `notification`: no answer. */
  kind: "request" | "notification";
  /** Where t3code's Antigravity path uses this seam. */
  t3code: readonly string[];
  /** False for seams t3code uses that Workbench has not adopted; they stay refused until switched on. */
  enabled: boolean;
}

export const ACP_SEAMS = {
  client: {
    initialize: { kind: "request", t3code: [`${RUNTIME}#L962`, `${T3CODE}packages/effect-acp/src/client.ts#L742`], enabled: true },
    authenticate: { kind: "request", t3code: [`${RUNTIME}#L1155`], enabled: true },
    logout: { kind: "request", t3code: [`${T3CODE}apps/server/src/provider/AntigravityAuth.ts#L624`], enabled: true },
    "session/new": { kind: "request", t3code: [`${RUNTIME}#L1138`, `${SUPPORT}#L113`], enabled: true },
    "session/resume": { kind: "request", t3code: [`${RUNTIME}#L1119`, `${ADAPTER}#L10493`], enabled: true },
    "session/fork": { kind: "request", t3code: [`${ADAPTER}#L14572`, `${SUPPORT}#L217`], enabled: false },
    "session/set_config_option": { kind: "request", t3code: [`${RUNTIME}#L900`, `${SUPPORT}#L350`], enabled: true },
    "session/set_mode": { kind: "request", t3code: [`${RUNTIME}#L1683`, `${ADAPTER}#L10730`], enabled: false },
    "session/prompt": { kind: "request", t3code: [`${RUNTIME}#L1593`, `${ADAPTER}#L13175`, `${ADAPTER}#L12706`], enabled: true },
    "session/cancel": { kind: "notification", t3code: [`${RUNTIME}#L1265`], enabled: true },
  },
  agent: {
    "session/update": { kind: "notification", t3code: [`${ADAPTER}#L9669`], enabled: true },
    "session/request_permission": { kind: "request", t3code: [`${ADAPTER}#L9673`], enabled: true },
    // t3code advertises `fs.readTextFile` (AntigravityAcpSupport.ts#L187); Workbench advertises no file access, so agy reads itself.
    "fs/read_text_file": { kind: "request", t3code: [`${ADAPTER}#L9646`], enabled: false },
    "session/elicitation": { kind: "request", t3code: [`${ADAPTER}#L9859`], enabled: false },
  },
} as const satisfies { client: Record<string, AcpSeam>; agent: Record<string, AcpSeam> };

export const AGY_CLI_SEAMS = {
  usage: { t3code: [`${T3CODE}apps/server/src/provider/antigravityUsageLimits.ts#L252`], enabled: true },
  login: { t3code: [`${T3CODE}apps/server/src/provider/AntigravityAuth.ts#L87`], enabled: false },
} as const;

const T3CODE_LAUNCH = "https://github.com/pingdotgg/t3code/blob/fe7e41ab14a8a9ec02a2802ee295f7b2bcbb890f/apps/server/src/provider/antigravityAuthSupport.ts";

/** Flags `agy acp` launches with; `--gemini-dir` is the only home `agy acp` reads (t3code passes it beside GEMINI_HOME). */
export const AGY_ACP_FLAGS = {
  "--log-file": { t3code: [`${T3CODE_LAUNCH}#L807`] },
  "--gemini-dir": { t3code: [`${T3CODE_LAUNCH}#L802`] },
} as const;

/** `_meta` keys Workbench's MCP tools carry for agy, each with the agy documentation that defines it. */
export const AGY_MCP_TOOL_META = {
  /** A `tools/list` entry setting it is given to the model directly instead of on demand. */
  "antigravity/alwaysLoad": { docs: "agy 1.6.2 changelog, \"Added support for MCP servers to mark a tool as always loaded\"" },
} as const;

type EnabledSeam<T extends Record<string, AcpSeam>> = { [K in keyof T]: T[K]["enabled"] extends true ? K : never }[keyof T] & string;
export type AcpClientMethod = EnabledSeam<typeof ACP_SEAMS.client>;
export type AcpAgentMethod = EnabledSeam<typeof ACP_SEAMS.agent>;

export function isEnabledClientSeam(method: string): method is AcpClientMethod {
  return Boolean((ACP_SEAMS.client as Record<string, AcpSeam>)[method]?.enabled);
}

export function isEnabledAgentSeam(method: string): method is AcpAgentMethod {
  return Boolean((ACP_SEAMS.agent as Record<string, AcpSeam>)[method]?.enabled);
}

const Meta = z.record(z.string(), z.unknown()).nullish();

export const AcpContentBlockSchema = z.object({ type: z.string(), text: z.string().optional() }).loose();
export type AcpContentBlock = z.infer<typeof AcpContentBlockSchema>;

const SelectValue = z.object({ value: z.string(), name: z.string(), description: z.string().nullish() }).loose();
const SelectGroup = z.object({ group: z.string(), name: z.string(), options: z.array(SelectValue) }).loose();
const ConfigBase = { id: z.string(), name: z.string(), description: z.string().nullish(), category: z.string().nullish() };
export const AcpConfigOptionSchema = z.union([
  z.object({
    ...ConfigBase, type: z.literal("select"), currentValue: z.string(),
    options: z.union([z.array(SelectValue), z.array(SelectGroup)]),
  }).loose(),
  z.object({ ...ConfigBase, type: z.literal("boolean"), currentValue: z.boolean() }).loose(),
]);
export type AcpConfigOption = z.infer<typeof AcpConfigOptionSchema>;

export type AcpConfigValue = z.infer<typeof SelectValue>;

/** A select option's choices, flattened out of any groups; none for other options. */
export function configValues(option: AcpConfigOption | undefined): AcpConfigValue[] {
  if (option?.type !== "select") return [];
  return option.options.flatMap((entry): AcpConfigValue[] => {
    const group = SelectGroup.safeParse(entry);
    return group.success ? group.data.options : [SelectValue.parse(entry)];
  });
}

/** The options agy sent that Workbench can read; others are skipped. */
export function readConfigOptions(values: readonly unknown[]): AcpConfigOption[] {
  return values.flatMap(value => {
    const parsed = AcpConfigOptionSchema.safeParse(value);
    return parsed.success ? [parsed.data] : [];
  });
}

export const AcpInitializeResponseSchema = z.object({
  protocolVersion: z.number(),
  agentInfo: z.object({ name: z.string().nullish(), version: z.string().nullish() }).loose().nullish(),
  agentCapabilities: z.object({
    auth: z.object({ logout: z.unknown().nullish() }).loose().nullish(),
    _meta: Meta,
  }).loose().nullish(),
  authMethods: z.array(z.object({ id: z.string(), name: z.string().nullish() }).loose()).nullish(),
}).loose();
export type AcpInitializeResponse = z.infer<typeof AcpInitializeResponseSchema>;

export const AcpSessionSetupSchema = z.object({
  sessionId: z.string().min(1).optional(),
  configOptions: z.array(AcpConfigOptionSchema).nullish(),
}).loose();
export type AcpSessionSetup = z.infer<typeof AcpSessionSetupSchema>;

export const AcpPromptResponseSchema = z.object({ stopReason: z.string() }).loose();

const ToolCallContentSchema = z.object({
  type: z.string(), content: AcpContentBlockSchema.optional(), path: z.string().optional(),
  oldText: z.string().nullish(), newText: z.string().optional(),
}).loose();
const ToolCallFields = {
  toolCallId: z.string(),
  title: z.string().nullish(),
  kind: z.string().nullish(),
  status: z.enum(["pending", "in_progress", "completed", "failed"]).nullish(),
  content: z.array(ToolCallContentSchema).nullish(),
  locations: z.array(z.object({ path: z.string() }).loose()).nullish(),
  rawInput: z.unknown().optional(),
  rawOutput: z.unknown().optional(),
};
export type AcpToolCallFields = z.infer<z.ZodObject<typeof ToolCallFields>>;

export const AcpSessionUpdateSchema = z.discriminatedUnion("sessionUpdate", [
  z.object({ sessionUpdate: z.literal("agent_message_chunk"), content: AcpContentBlockSchema, messageId: z.string().nullish() }).loose(),
  z.object({ sessionUpdate: z.literal("agent_thought_chunk"), content: AcpContentBlockSchema, messageId: z.string().nullish() }).loose(),
  z.object({ sessionUpdate: z.literal("tool_call"), ...ToolCallFields }).loose(),
  z.object({ sessionUpdate: z.literal("tool_call_update"), ...ToolCallFields }).loose(),
  z.object({
    sessionUpdate: z.literal("plan"),
    entries: z.array(z.object({ content: z.string(), status: z.string() }).loose()),
  }).loose(),
  z.object({
    sessionUpdate: z.literal("available_commands_update"),
    availableCommands: z.array(z.object({ name: z.string(), description: z.string().nullish() }).loose()),
  }).loose(),
  z.object({ sessionUpdate: z.literal("config_option_update"), configOptions: z.array(AcpConfigOptionSchema) }).loose(),
  z.object({ sessionUpdate: z.literal("usage_update"), used: z.number().int().nonnegative(), size: z.number().int().nonnegative() }).loose(),
]);
export type AcpSessionUpdate = z.infer<typeof AcpSessionUpdateSchema>;

export const AcpSessionNotificationSchema = z.object({
  sessionId: z.string(), update: z.object({ sessionUpdate: z.string() }).loose(),
}).loose();

export const AcpPermissionRequestSchema = z.object({
  sessionId: z.string(),
  toolCall: z.object(ToolCallFields).partial().extend({ toolCallId: z.string() }).loose(),
  options: z.array(z.object({ optionId: z.string(), name: z.string(), kind: z.string() }).loose()),
}).loose();
export type AcpPermissionRequest = z.infer<typeof AcpPermissionRequestSchema>;

export type AcpMcpServer = { type: "http"; name: string; url: string; headers: { name: string; value: string }[] };
export type AcpSessionMeta = { antigravity: { systemPrompt?: { append: string } } };
export type AcpClientInbound = Extract<AcpInbound, { kind: "answered" }> | (Exclude<AcpInbound, { kind: "answered" }> & { method: AcpAgentMethod });
export type AcpPromptBlock ={ type: "text"; text: string } | { type: "image"; data: string; mimeType: string };

/**
 * The hybrid v1/v2 initialize t3code sends (`toNegotiatingInitializeRequest`), naming Workbench rather than t3code. File reads,
 * writes and terminals stay with agy; session notices and compaction updates are advertised because t3code advertises them.
 */
export function acpInitializeRequest(version: string) {
  const info = { name: "workbench", title: "Workbench", version };
  return {
    protocolVersion: 2,
    info,
    capabilities: {},
    clientCapabilities: {
      fs: { readTextFile: false, writeTextFile: false },
      terminal: false,
      session: { notices: {}, compaction: {} },
    },
    clientInfo: info,
  };
}

/** Typed requests for the enabled client seams; it is the only way bridge code writes to `agy`. */
export default class AcpClient {
  constructor(private readonly wire: AcpWire) {}

  /** Seam names also arrive from untyped callers, so the allow-list is checked at run time too. */
  private send(method: AcpClientMethod, params: unknown) {
    if (!isEnabledClientSeam(method) || ACP_SEAMS.client[method].kind !== "request") {
      throw new Error(`ACP method ${method} is not an enabled request seam.`);
    }
    return this.wire.send(method, params);
  }

  /** Await an answer and validate it; null when the signal paused the wait. */
  async answer<T>(id: number, schema: z.ZodType<T>, signal: AbortSignal): Promise<T | null> {
    const read = await this.wire.answer(id, signal);
    if (read.kind === "paused") return null;
    if (read.kind === "end") throw new Error("Antigravity exited before it answered.");
    return schema.parse(read.value);
  }

  private async call<T>(method: AcpClientMethod, params: unknown, schema: z.ZodType<T>, signal: AbortSignal) {
    const answer = await this.answer(this.send(method, params), schema, signal);
    if (answer === null) throw signal.reason instanceof Error ? signal.reason : new Error(`${method} was interrupted.`);
    return answer;
  }

  initialize(version: string, signal: AbortSignal) {
    return this.call("initialize", acpInitializeRequest(version), AcpInitializeResponseSchema, signal);
  }

  authenticate(methodId: string, signal: AbortSignal) {
    return this.call("authenticate", { methodId }, z.unknown(), signal);
  }

  logout(signal: AbortSignal) {
    return this.call("logout", {}, z.unknown(), signal);
  }

  newSession(input: { cwd: string; mcpServers: AcpMcpServer[]; _meta?: AcpSessionMeta }, signal: AbortSignal) {
    return this.call("session/new", input, AcpSessionSetupSchema, signal);
  }

  resumeSession(input: { sessionId: string; cwd: string; mcpServers: AcpMcpServer[]; _meta?: AcpSessionMeta }, signal: AbortSignal) {
    return this.call("session/resume", input, AcpSessionSetupSchema, signal);
  }

  setConfigOption(input: { sessionId: string; configId: string; value: string }, signal: AbortSignal) {
    return this.call("session/set_config_option", input, AcpSessionSetupSchema, signal);
  }

  /** Send a prompt and return its request id; its answer arrives when agy ends the prompt, through `answer`. */
  prompt(sessionId: string, prompt: AcpPromptBlock[]) {
    return this.send("session/prompt", { sessionId, prompt });
  }

  cancel(sessionId: string) {
    this.wire.notify("session/cancel", { sessionId });
  }

  respond(id: number | string, outcome: Parameters<AcpWire["respond"]>[1]) {
    this.wire.respond(id, outcome);
  }

  /** Next answer marker or agent message on an enabled seam; requests on any other seam are refused with method-not-found. */
  async read(signal: AbortSignal): Promise<AcpWireRead<AcpClientInbound>> {
    for (;;) {
      const read = await this.wire.read(signal);
      if (read.kind !== "value") return read;
      const message = read.value;
      if (message.kind === "answered" || isEnabledAgentSeam(message.method)) return { kind: "value", value: message as AcpClientInbound };
      if (message.kind === "request") {
        this.wire.respond(message.id, { error: { code: -32601, message: `Workbench does not handle ${message.method}.` } });
      }
    }
  }
}
