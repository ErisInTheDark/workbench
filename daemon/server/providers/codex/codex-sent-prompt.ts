/*
 * Exports:
 * - parseCodexSentPrompt: the system prompt, tools and context messages a Codex rollout records for its session's latest prefix.
 * - readCodexSentPrompt: stream one rollout file into that result.
 */
import { createReadStream } from "node:fs";
import readline from "node:readline";
import { z } from "workbench-shared/schema";
import type { WorkbenchProviderSentPrompt } from "workbench-shared/workbench/provider/provider-thread";
import { WORKBENCH_CODEX_MCP_SERVERS } from "./workbench-codex-mcp-servers";

const RolloutLineSchema = z.object({ type: z.string(), payload: z.unknown() });
const SessionMetaSchema = z.object({ base_instructions: z.object({ text: z.string() }).nullish() });
const ToolSchema = z.object({ type: z.string(), name: z.string() }).loose();
const NamespaceSchema = z.object({ type: z.literal("namespace"), name: z.string(), tools: z.array(z.unknown()) });
const AdditionalToolsSchema = z.object({ type: z.literal("additional_tools"), tools: z.array(z.unknown()) });
const MessageSchema = z.object({
  type: z.literal("message"),
  role: z.string(),
  content: z.array(z.object({ text: z.string().optional() }).loose()),
});

/** Codex exposes an MCP server's tools under `mcp__<server>`. */
const WORKBENCH_NAMESPACES = new Set(Object.values(WORKBENCH_CODEX_MCP_SERVERS).map(server => `mcp__${server}`));

function parseTool(namespace: string, value: unknown) {
  const tool = ToolSchema.safeParse(value);
  return tool.success ? [{ namespace, name: tool.data.name, spec: JSON.stringify(value), workbench: WORKBENCH_NAMESPACES.has(namespace) }] : [];
}

function parseTools(values: readonly unknown[]): WorkbenchProviderSentPrompt["tools"] {
  return values.flatMap(value => {
    const namespace = NamespaceSchema.safeParse(value);
    return namespace.success ? namespace.data.tools.flatMap(tool => parseTool(namespace.data.name, tool)) : parseTool("", value);
  });
}

/**
 * Codex records each prefix it sends as an `additional_tools` item followed by its context messages, before the world state and turn
 * context of the turn that sent it. A resume or fresh context records a new prefix, so the latest one is the thread's current prefix.
 */
class SentPromptCollector {
  #system: string | null = null;
  #tools: WorkbenchProviderSentPrompt["tools"] | null = null;
  #messages: WorkbenchProviderSentPrompt["messages"] = [];
  #collecting = false;

  add(raw: string) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    const line = RolloutLineSchema.safeParse(parsed);
    if (!line.success) return;
    if (line.data.type === "session_meta") {
      const meta = SessionMetaSchema.safeParse(line.data.payload);
      if (meta.success && meta.data.base_instructions) this.#system = meta.data.base_instructions.text;
      return;
    }
    if (line.data.type === "event_msg") return;
    if (line.data.type !== "response_item") {
      this.#collecting = false;
      return;
    }
    const tools = AdditionalToolsSchema.safeParse(line.data.payload);
    if (tools.success) {
      this.#tools = parseTools(tools.data.tools);
      this.#messages = [];
      this.#collecting = true;
      return;
    }
    const message = MessageSchema.safeParse(line.data.payload);
    const role = message.success ? message.data.role : null;
    if (!this.#collecting || !message.success || (role !== "developer" && role !== "user")) {
      this.#collecting = false;
      return;
    }
    this.#messages.push({ role, text: message.data.content.map(part => part.text ?? "").join("") });
  }

  result(source: string): WorkbenchProviderSentPrompt | null {
    if (this.#system === null && this.#tools === null) return null;
    return { source, system: this.#system, messages: this.#messages, tools: this.#tools ?? [] };
  }
}

export function parseCodexSentPrompt(lines: Iterable<string>, source: string) {
  const collector = new SentPromptCollector();
  for (const line of lines) collector.add(line);
  return collector.result(source);
}

export async function readCodexSentPrompt(path: string, signal: AbortSignal) {
  const collector = new SentPromptCollector();
  const lines = readline.createInterface({ input: createReadStream(path, { encoding: "utf8", signal }), crlfDelay: Infinity });
  for await (const line of lines) collector.add(line);
  return collector.result(path);
}
