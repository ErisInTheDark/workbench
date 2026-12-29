/*
 * Exports:
 * - FakeThreadAction: one test-authored model response and optional tool request.
 * - FakeThreadWire: model wire selected by the request route.
 * - default FakeThreadModelServer: own a disposable loopback model endpoint for provider scenarios, optionally speaking commentary through a commentary tool,
 *   with marker-routed lanes for conversations that run at the same time, and checks that hidden context reaches the conversation
 *   and that a held system prompt stays byte-identical.
 */
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type FakeThreadAction = {
  /** Commentary: sent through the server's commentary tool when the request advertises it, otherwise bare text. */
  text?: string;
  /** Stream `text` as bare assistant text even when the commentary tool is advertised. */
  bare?: boolean;
  /** Visible reasoning streamed before any text or tool. */
  reasoning?: string;
  /** Keep the response open after its reasoning until the client disconnects. */
  hold?: boolean;
  tool?: { nameSuffix: string; arguments: Record<string, unknown> }
    | { nameSuffix: string; input: string };
  /** Text the newest message of the request this action answers must carry, such as hidden context the previous step earned. */
  requiredPromptText?: readonly string[];
  /** The tool ends its turn: answer its result with an empty final, which never comes when Workbench interrupts the turn first. */
  endsTurn?: boolean;
  /** Workbench may interrupt the turn during this tool, so the next request need not carry its result. */
  interruptible?: boolean;
  /** Prompt tokens the response reports, for providers that size their context from it (Gemini wire). */
  contextTokens?: number;
  /** The request this answers must be the provider's own compaction asking for a summary (Gemini wire). */
  summaryRequest?: boolean;
  /** Text the request's system prompt must carry, and text it must not. */
  systemText?: { required?: readonly string[]; forbidden?: readonly string[] };
};

/** Responses, chat completions, Anthropic Messages, and Gemini streamGenerateContent respectively. */
export type FakeThreadWire = "codex" | "opencode" | "claude" | "gemini";
type ProviderWire = FakeThreadWire;
type Tool = {
  type?: string; name?: string; namespace?: string; function?: { name?: string }; tools?: Tool[];
  /** Gemini groups its function declarations under one tool entry. */
  functionDeclarations?: Tool[];
};
type ModelRequest = {
  input?: Array<{ type?: string; call_id?: string; tools?: Tool[] }>;
  messages?: Array<{
    role?: string;
    tool_call_id?: string;
    content?: string | Array<{ type?: string; tool_use_id?: string; text?: string; source?: { type?: string; data?: string } }>;
  }>;
  model?: string;
  /** Responses-wire system instructions. */
  instructions?: string;
  stream?: boolean;
  system?: string | Array<{ text?: string }>;
  systemInstruction?: { parts?: Array<{ text?: string }> };
  contents?: Array<{ role?: string; parts?: Array<{ functionResponse?: { name?: string } }> }>;
  tools?: Tool[];
};
type ToolCall = { id: string; name: string; arguments: Record<string, unknown> };
/**
 * `endAfter`: the call was a text-only action's commentary or a turn-ending tool, so its result is answered with an empty final.
 * `optional`: an interrupt may end the turn before its result is sent, so the next conversation may start without it.
 */
type PendingResult = { callId: string; provider: ProviderWire; endAfter: boolean; optional: boolean };
/** One conversation's script; `marker` routes requests carrying it, and the unmarked lane takes the rest. */
type Lane = { marker: string | null; actions: FakeThreadAction[]; pendingResult: PendingResult | null };

/**
 * A request's cached instruction prefix and its conversation. Chat wires lead with their system messages; a system message
 * after the conversation starts (such as OpenCode's synthetic steers) is conversation. Codex carries Workbench developer
 * instructions as conversation items, so only its `instructions` field counts as system there.
 */
function splitModelRequest(provider: ProviderWire, body: ModelRequest) {
  switch (provider) {
    case "claude": return { system: body.system ?? null, conversation: body.messages ?? [] };
    case "opencode": {
      const messages = body.messages ?? [];
      const start = messages.findIndex(message => message.role !== "system");
      const prefix = start === -1 ? messages.length : start;
      return { system: messages.slice(0, prefix), conversation: messages.slice(prefix) };
    }
    case "codex": return { system: body.instructions ?? null, conversation: body.input ?? [] };
    case "gemini": return { system: body.systemInstruction ?? null, conversation: body.contents ?? [] };
  }
}

function toolName(tool: Tool) {
  return tool.name ?? tool.function?.name ?? "";
}

function event(value: object, type?: string) {
  return `${type ? `event: ${type}\n` : ""}data: ${JSON.stringify(value)}\n\n`;
}

async function readRequest(request: IncomingMessage): Promise<ModelRequest> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.byteLength;
    if (bytes > 8 * 1024 * 1024) throw new Error("Fake model request exceeded its byte budget.");
    chunks.push(buffer);
  }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid fake model request.");
  return value as ModelRequest;
}

/**
 * OpenCode rejects a compaction summary unless it repeats the section headings of the template its request carries,
 * so scripted text answering such a request is placed under every heading.
 */
function summaryHeadings(body: ModelRequest) {
  const last = body.messages?.at(-1)?.content;
  const prompt = typeof last === "string" ? last : JSON.stringify(last ?? "");
  const template = /<template>([\s\S]*?)<\/template>/u.exec(prompt)?.[1];
  return template?.split(/\r?\n|\\n/u).filter(line => /^#{2,3} /u.test(line.trim())).map(line => line.trim()) ?? [];
}

function fillSummaryTemplate(body: ModelRequest, action: FakeThreadAction): FakeThreadAction {
  if (action.text === undefined || action.tool) return action;
  const headings = summaryHeadings(body);
  return headings.length ? { ...action, text: headings.map(heading => `${heading}\n- ${action.text}`).join("\n\n") } : action;
}

/** Antigravity's compaction, whether `/compact` or its own at a full context, asks its model for a `<summary>`. */
function asksForSummary(body: ModelRequest) {
  return JSON.stringify(body.contents?.at(-1) ?? null).includes("<summary></summary> tags");
}

/** Antigravity's compaction keeps only what its model wraps in `<summary>` tags. */
function wrapSummaryTags(body: ModelRequest, action: FakeThreadAction): FakeThreadAction {
  if (action.text === undefined || action.tool || action.text.includes("<summary>")) return action;
  return asksForSummary(body) ? { ...action, text: `<summary>${action.text}</summary>` } : action;
}

export default class FakeThreadModelServer {
  private readonly unmarked: Lane = { marker: null, actions: [], pendingResult: null };
  /** Checked in the order they were first enqueued, before the unmarked lane. */
  private readonly lanes: Lane[] = [];
  private failure: Error | null = null;
  private closed = false;
  private forbiddenPromptText: string | null = null;
  private requiredPromptText: string | null = null;
  private readonly nextPromptText: string[][] = [];
  private readonly nextConversationText: string[][] = [];
  /** While held, every request's system part must equal the first one seen; null text until that first request. */
  private systemHold: { text: string | null } | null = null;
  private readonly nextClaudeImages: Array<{ marker: string; data: readonly string[] }> = [];
  private readonly holds = new EventEmitter();

  private constructor(
    private readonly server: Server,
    readonly baseUrl: string,
    private readonly commentaryTool: string | null,
  ) {}

  get lastFailure() { return this.failure; }
  /** Scripted responses no request has consumed yet. */
  get queuedActions() { return [this.unmarked, ...this.lanes].reduce((total, lane) => total + lane.actions.length, 0); }

  /** Resolve when a held response has streamed its reasoning and is waiting open. */
  async nextHeld(signal: AbortSignal) {
    const [wire] = await once(this.holds, "held", { signal }) as [FakeThreadWire];
    return wire;
  }

  /** Resolve when the client disconnects from a held response before it finished. */
  async nextCut(signal: AbortSignal) {
    const [wire] = await once(this.holds, "cut", { signal }) as [FakeThreadWire];
    return wire;
  }

  private recordFailure(error: unknown) {
    // Providers retry some rejected requests silently; report each rejection when it happens.
    console.error(`[fake model] rejected request: ${(error instanceof Error ? error.message : String(error)).slice(0, 300)}`);
    this.failure ??= error instanceof Error ? error : new Error("Fake model request failed.");
    this.failures.abort(this.failure);
  }

  private readonly failures = new AbortController();
  /** Aborts with the first rejected request, so waits on a provider that silently retries it fail at once instead of timing out. */
  get failed() { return this.failures.signal; }

  /** `commentaryTool` names the tool a compliant model speaks through instead of bare text, on non-Codex wires. */
  static async start(options: { commentaryTool?: string } = {}) {
    let owner: FakeThreadModelServer | null = null;
    const server = createServer((request, response) => {
      void owner?.handle(request, response).catch(error => {
        owner?.recordFailure(error);
        if (response.headersSent) {
          response.destroy(error instanceof Error ? error : new Error("Fake model failed."));
          return;
        }
        response.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
        response.end(error instanceof Error ? error.message.slice(0, 300) : "Fake model failed.");
      });
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Fake model did not bind a loopback port.");
    owner = new FakeThreadModelServer(server, `http://127.0.0.1:${address.port}`, options.commentaryTool ?? null);
    return owner;
  }

  enqueue(actions: readonly FakeThreadAction[]) {
    if (this.closed) throw new Error("Fake model is closed.");
    this.unmarked.actions.push(...actions);
  }

  /**
   * Script one conversation that runs alongside others on this endpoint: requests whose body carries `marker`, such as the
   * thread's first prompt, take these actions and keep their own pending tool result.
   */
  enqueueLane(marker: string, actions: readonly FakeThreadAction[]) {
    if (this.closed) throw new Error("Fake model is closed.");
    let lane = this.lanes.find(candidate => candidate.marker === marker);
    if (!lane) this.lanes.push(lane = { marker, actions: [], pendingResult: null });
    lane.actions.push(...actions);
  }

  forbidPromptText(text: string) {
    this.forbiddenPromptText = text;
  }

  requirePromptText(text: string) {
    this.requiredPromptText = text;
  }

  expectNextPromptText(...texts: string[]) {
    this.nextPromptText.push(texts);
  }

  /**
   * The next request must carry each text in its conversation. Instructions may quote the same text, so a copy in the system part
   * is caught by holding the system prompt instead.
   */
  expectNextConversationText(...texts: string[]) {
    this.nextConversationText.push(texts);
  }

  /** Until released, the system part of every request must stay byte-identical, as a cacheable prefix must. */
  holdSystemPrompt() {
    this.systemHold = { text: null };
  }

  releaseSystemPrompt() {
    this.systemHold = null;
  }

  expectNextClaudeImages(marker: string, data: readonly string[]) {
    this.nextClaudeImages.push({ marker, data });
  }

  forgetInterruptedTool() {
    this.unmarked.pendingResult = null;
  }

  private async handle(request: IncomingMessage, response: ServerResponse) {
    const route = new URL(request.url ?? "/", this.baseUrl).pathname;
    if (request.method === "HEAD" && route === "/api/hello") {
      response.writeHead(200);
      response.end();
      return;
    }
    // Claude Code sizes resumed sessions before sampling; any plausible count lets it continue.
    if (request.method === "POST" && route === "/v1/messages/count_tokens") {
      const body = await readRequest(request);
      response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "application/json" });
      response.end(JSON.stringify({ input_tokens: Math.ceil(JSON.stringify(body).length / 4) }));
      return;
    }
    const provider: ProviderWire = route === "/v1/responses" ? "codex"
      : route === "/v1/chat/completions" ? "opencode"
        : route === "/v1/messages" ? "claude"
          : route.startsWith("/v1beta/models/") && route.endsWith(":streamGenerateContent") ? "gemini"
            : (() => { throw new Error(`Unsupported fake model route: ${request.method ?? "?"} ${route.slice(0, 120)}.`); })();
    if (request.method !== "POST") throw new Error("Fake model accepts POST only.");
    const body = await readRequest(request);
    if (this.forbiddenPromptText && JSON.stringify(body).includes(this.forbiddenPromptText)) {
      throw new Error("A forbidden native instruction reached the fake model.");
    }
    if (this.requiredPromptText && !JSON.stringify(body).includes(this.requiredPromptText)) {
      throw new Error("A required Workbench instruction did not reach the fake model.");
    }
    if (provider !== "gemini" && body.stream !== true) throw new Error("Fake model requires streaming requests.");
    if (this.isOpenCodeTitleRequest(provider, body)) {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "text/event-stream; charset=utf-8",
      });
      this.chatResponse(provider, response, body, { text: "Scenario" }, []);
      response.end();
      return;
    }
    const serialized = JSON.stringify(body);
    const lane = this.lanes.find(candidate => serialized.includes(JSON.stringify(candidate.marker).slice(1, -1))) ?? this.unmarked;
    const observed = lane.pendingResult?.provider === provider && this.observedResult(lane.pendingResult, body);
    if (lane.pendingResult?.optional && !observed) lane.pendingResult = null;
    if (lane.pendingResult) {
      const pending = lane.pendingResult;
      if (!observed) {
        this.recordFailure(new Error("Fake model tool result was not observed."));
        response.writeHead(409);
        response.end("Fake model tool result was not observed.");
        return;
      }
      if (pending.endAfter) {
        lane.pendingResult = null;
        response.writeHead(200, { "Cache-Control": "no-store", "Content-Type": "text/event-stream; charset=utf-8" });
        if (provider === "codex") await this.codexResponse(response, { text: "" }, undefined, null);
        else this.chatResponse(provider, response, body, { text: "" }, []);
        response.end();
        return;
      }
    }
    const expectedImages = this.nextClaudeImages[0];
    if (expectedImages && provider === "claude") {
      const content = body.messages?.findLast(message => message.role === "user"
        && Array.isArray(message.content)
        && message.content.some(part => part.type === "text" && part.text?.includes(expectedImages.marker)))?.content;
      const images = Array.isArray(content) ? content.filter(part => part.type === "image") : [];
      if (images.length !== expectedImages.data.length || images.some((image, index) =>
        image.source?.type !== "base64" || image.source.data !== expectedImages.data[index])) {
        throw new Error("Claude model request lost or reordered attachment images.");
      }
      this.nextClaudeImages.shift();
    }
    const missingFrom = (source: unknown, expected: readonly string[]) => {
      const sourceText = JSON.stringify(source ?? null);
      return expected.filter(text => !sourceText.includes(JSON.stringify(text).slice(1, -1))).map(text => text.slice(0, 80)).join(", ");
    };
    const expected = this.nextPromptText[0];
    if (expected) {
      const missing = missingFrom(body, expected);
      if (missing) throw new Error(`Hidden Workbench context missing from next model request: ${missing}`);
      this.nextPromptText.shift();
    }
    const { system, conversation } = splitModelRequest(provider, body);
    const expectedConversation = this.nextConversationText[0];
    if (expectedConversation) {
      const missing = missingFrom(conversation, expectedConversation);
      if (missing) throw new Error(`Hidden Workbench context missing from the next request's conversation: ${missing}`);
      this.nextConversationText.shift();
    }
    if (this.systemHold) {
      const text = JSON.stringify(system);
      if (this.systemHold.text === null) this.systemHold.text = text;
      else if (this.systemHold.text !== text) {
        const held = this.systemHold.text;
        let at = 0;
        while (at < held.length && held[at] === text[at]) at++;
        const around = (value: string) => value.slice(Math.max(0, at - 120), at + 120);
        throw new Error(`The ${provider} system prompt changed while held, so its cached prefix would be rewritten. `
          + `Held: …${around(held)}… Now: …${around(text)}…`);
      }
    }
    const action = lane.actions[0];
    if (!action) {
      const system = JSON.stringify(body.messages?.[0] ?? body.system ?? body.systemInstruction ?? "").slice(0, 160);
      const latest = JSON.stringify(conversation.at(-1) ?? null).slice(0, 400);
      throw new Error(`Unexpected fake model request on ${provider} (latest: ${latest}, tools: ${body.tools?.length ?? 0}, system: ${system}).`);
    }
    const missingRequired = missingFrom(body.messages?.at(-1) ?? body.input?.at(-1), action.requiredPromptText ?? []);
    if (missingRequired) throw new Error(`Scripted fake model step missing required prompt text: ${missingRequired}`);
    if (action.summaryRequest && !asksForSummary(body)) {
      throw new Error(`Scripted fake model step expected the provider's own compaction request (latest: ${JSON.stringify(conversation.at(-1) ?? null).slice(0, 400)}).`);
    }
    if (action.systemText) {
      const prompt = typeof system === "string" ? system : JSON.stringify(system ?? "");
      const missing = (action.systemText.required ?? []).filter(part => !prompt.includes(part));
      const present = (action.systemText.forbidden ?? []).filter(part => prompt.includes(part));
      if (missing.length || present.length) {
        throw new Error(`Fake model step's system prompt is missing ${JSON.stringify(missing)} or carries ${JSON.stringify(present)}.`);
      }
    }
    if (action.hold && (action.reasoning === undefined || action.tool || action.text !== undefined || provider === "codex")) {
      throw new Error("A held fake response streams reasoning only, on a chat, Anthropic, or Gemini wire.");
    }
    const advertised = body.tools?.length ? body.tools
      : body.input?.find(item => item.type === "additional_tools")?.tools ?? body.tools ?? [];
    const tools = advertised.flatMap(tool => tool.type === "namespace"
      ? (tool.tools ?? []).map(inner => ({ ...inner, namespace: tool.name }))
      : tool.functionDeclarations ?? [tool]);
    if (provider === "claude" && tools.some(tool => (tool.name ?? tool.function?.name) === "Bash")) {
      throw new Error("Claude exposed native Bash in fake mode.");
    }
    const matches = action.tool ? tools.filter(tool => {
      const name = toolName(tool);
      return name === action.tool?.nameSuffix || name.endsWith(`__${action.tool?.nameSuffix}`)
        || name.endsWith(`_${action.tool?.nameSuffix}`) || name.endsWith(`.${action.tool?.nameSuffix}`);
    }) : [];
    if (action.tool && matches.length !== 1) {
      const offered = tools.slice(0, 20).map(tool => toolName(tool).slice(0, 80));
      throw new Error(`Expected fake model tool ${action.tool.nameSuffix} is unavailable or ambiguous; offered: ${offered.join(", ") || "none"}; request fields: ${Object.keys(body).sort().join(", ")}`);
    }
    if (action.tool && ("input" in action.tool) !== (provider === "codex" && matches[0]?.type === "custom")) {
      throw new Error("Fake model tool wire type does not match its scripted action.");
    }
    lane.actions.shift();
    const callIdFor = (tool: Tool) => provider === "gemini" ? toolName(tool)
      : `${provider === "claude" ? "toolu" : "call"}_${randomUUID()}`;
    const commentary = this.commentaryTool && provider !== "codex" && !action.bare && action.text?.trim()
      && !summaryHeadings(body).length
      ? tools.find(tool => toolName(tool) === this.commentaryTool) : undefined;
    const calls: ToolCall[] = [];
    if (commentary) calls.push({ id: callIdFor(commentary), name: toolName(commentary), arguments: { text: action.text } });
    const main = action.tool && matches[0] ? matches[0] : undefined;
    const mainId = main ? callIdFor(main) : null;
    if (main && mainId && action.tool && "arguments" in action.tool) {
      // Antigravity adds a required `toolSummary` to every MCP tool and rejects calls without it, as a real model would fill it.
      const summary = provider === "gemini" && JSON.stringify(main).includes("\"toolSummary\"") && !("toolSummary" in action.tool.arguments)
        ? { toolSummary: `Scenario ${action.tool.nameSuffix}` } : {};
      calls.push({ id: mainId, name: toolName(main), arguments: { ...action.tool.arguments, ...summary } });
    }
    lane.pendingResult = mainId ? {
      callId: mainId, provider, endAfter: action.endsTurn === true, optional: action.endsTurn === true || action.interruptible === true,
    }
      : commentary ? { callId: calls[0].id, provider, endAfter: true, optional: false } : null;
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Type": "text/event-stream; charset=utf-8",
    });
    if (provider === "codex") {
      await this.codexResponse(response, action, main, mainId);
    } else {
      this.chatResponse(provider, response, body, commentary ? { ...action, text: undefined } : action, calls);
    }
    if (action.hold) {
      // The client owns the end of a held response; disconnecting before completion is the observed cut.
      const closed = once(response, "close");
      this.holds.emit("held", provider);
      await closed;
      this.holds.emit("cut", provider);
      return;
    }
    response.end();
  }

  /** OpenCode generates a session title with a tool-less request on the session's own model. */
  private isOpenCodeTitleRequest(provider: ProviderWire, body: ModelRequest) {
    if (body.tools?.length) return false;
    if (provider === "opencode") {
      return body.messages?.length === 2
        && body.messages[0]?.role === "system" && body.messages[1]?.role === "user"
        && JSON.stringify(body.messages[0]).toLowerCase().includes("title");
    }
    // Claude Code shares the Anthropic route with its own models; only OpenCode's fake model is a title target.
    if (provider === "claude") return body.model === "fake-model" && JSON.stringify(body.system ?? "").toLowerCase().includes("title");
    // Antigravity's own system prompt mentions titles too; a title request carries one message, never a conversation.
    return provider === "gemini" && body.contents?.length === 1
      && JSON.stringify(body.systemInstruction ?? "").toLowerCase().includes("title");
  }

  private async codexResponse(response: ServerResponse, action: FakeThreadAction, tool: Tool | undefined, callId: string | null) {
    const id = `resp_${randomUUID()}`;
    const output: object[] = [];
    if (action.text !== undefined) output.push({
      type: "message", role: "assistant", id: `msg_${randomUUID()}`,
      phase: action.tool ? "commentary" : "final_answer",
      content: [{ type: "output_text", text: action.text }],
    });
    if (action.tool && callId && tool) {
      const name = tool.name ?? tool.function?.name;
      if ("input" in action.tool) output.push({
        type: "custom_tool_call", call_id: callId, name,
        ...(tool.namespace ? { namespace: tool.namespace } : {}),
        input: action.tool.input,
      });
      else output.push({
        type: "function_call", call_id: callId, name,
        ...(tool.namespace ? { namespace: tool.namespace } : {}),
        arguments: JSON.stringify(action.tool.arguments),
      });
    }
    response.write(event({ type: "response.created", response: { id, object: "response", status: "in_progress", output: [] } },
      "response.created"));
    for (const [output_index, item] of output.entries()) {
      if ("type" in item && item.type === "message" && action.text !== undefined) {
        response.write(event({
          type: "response.output_item.added", output_index,
          item: { ...item, content: [{ type: "output_text", text: "" }] },
        }, "response.output_item.added"));
        await new Promise<void>((resolve, reject) => response.write(event({
          type: "response.output_text.delta", output_index, content_index: 0, delta: action.text,
        }, "response.output_text.delta"), error => error ? reject(error) : resolve()));
      }
      response.write(event({ type: "response.output_item.done", output_index, item }, "response.output_item.done"));
    }
    response.write(event({
      type: "response.completed",
      response: {
        id, object: "response", status: "completed", output,
        usage: {
          input_tokens: 1, input_tokens_details: null,
          output_tokens: 1, output_tokens_details: null, total_tokens: 2,
        },
      },
    }, "response.completed"));
  }

  private observedResult(pending: PendingResult, body: ModelRequest) {
    return pending.provider === "codex"
      ? body.input?.some(item => ["function_call_output", "custom_tool_call_output"].includes(item.type ?? "")
        && item.call_id === pending.callId)
      : pending.provider === "opencode"
        ? body.messages?.some(item => item.role === "tool" && item.tool_call_id === pending.callId)
        : pending.provider === "gemini"
          // Gemini function calls carry no id; the response names the call it answers.
          ? body.contents?.some(content => content.parts?.some(part => part.functionResponse?.name === pending.callId))
          : body.messages?.some(item => item.role === "user" && Array.isArray(item.content)
            && item.content.some(part => part.type === "tool_result" && part.tool_use_id === pending.callId));
  }

  private chatResponse(provider: ProviderWire, response: ServerResponse, body: ModelRequest, action: FakeThreadAction, calls: ToolCall[]) {
    if (provider === "opencode") this.openCodeResponse(response, fillSummaryTemplate(body, action), calls);
    else if (provider === "claude") this.claudeResponse(response, body.model ?? "claude-sonnet-4-6", action, calls);
    else if (provider === "gemini") this.geminiResponse(response, wrapSummaryTags(body, action), calls);
    else throw new Error("Codex responses carry their own tool wire.");
  }

  private openCodeResponse(response: ServerResponse, action: FakeThreadAction, calls: ToolCall[]) {
    const id = `chatcmpl_${randomUUID()}`;
    const chunk = (delta: object, finish_reason: string | null = null) => event({
      id, object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: "fake",
      choices: [{ index: 0, delta, finish_reason }],
    });
    response.write(chunk({ role: "assistant" }));
    if (action.reasoning !== undefined) response.write(chunk({ reasoning_content: action.reasoning }));
    if (action.hold) return;
    if (action.text !== undefined) response.write(chunk({ content: action.text }));
    for (const [index, call] of calls.entries()) response.write(chunk({
      tool_calls: [{
        index, id: call.id, type: "function",
        function: { name: call.name, arguments: JSON.stringify(call.arguments) },
      }],
    }));
    response.write(chunk({}, calls.length ? "tool_calls" : "stop"));
    response.write("data: [DONE]\n\n");
  }

  private claudeResponse(response: ServerResponse, model: string, action: FakeThreadAction, calls: ToolCall[]) {
    const emit = (value: object) => response.write(event(value, (value as { type: string }).type));
    emit({
      type: "message_start",
      message: {
        id: `msg_${randomUUID()}`, type: "message", role: "assistant", content: [], model,
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 0 },
      },
    });
    let index = 0;
    if (action.reasoning !== undefined) {
      emit({ type: "content_block_start", index, content_block: { type: "thinking", thinking: "" } });
      emit({ type: "content_block_delta", index, delta: { type: "thinking_delta", thinking: action.reasoning } });
      if (action.hold) return;
      emit({ type: "content_block_stop", index });
      index++;
    }
    if (action.text !== undefined) {
      emit({ type: "content_block_start", index, content_block: { type: "text", text: "" } });
      emit({ type: "content_block_delta", index, delta: { type: "text_delta", text: action.text } });
      emit({ type: "content_block_stop", index });
      index++;
    }
    for (const call of calls) {
      emit({
        type: "content_block_start", index,
        content_block: { type: "tool_use", id: call.id, name: call.name, input: {} },
      });
      emit({
        type: "content_block_delta", index,
        delta: { type: "input_json_delta", partial_json: JSON.stringify(call.arguments) },
      });
      emit({ type: "content_block_stop", index });
      index++;
    }
    emit({
      type: "message_delta",
      delta: { stop_reason: calls.length ? "tool_use" : "end_turn", stop_sequence: null },
      usage: { output_tokens: 1 },
    });
    emit({ type: "message_stop" });
  }

  private geminiResponse(response: ServerResponse, action: FakeThreadAction, calls: ToolCall[]) {
    const prompt = action.contextTokens ?? 1;
    const chunk = (parts: object[], finishReason?: string) => response.write(event({
      candidates: [{ content: { role: "model", parts }, ...(finishReason ? { finishReason } : {}) }],
      ...(finishReason ? { usageMetadata: { promptTokenCount: prompt, candidatesTokenCount: 1, totalTokenCount: prompt + 1 } } : {}),
    }));
    if (action.reasoning !== undefined) chunk([{ text: action.reasoning, thought: true }]);
    if (action.hold) return;
    chunk([
      ...(action.text !== undefined ? [{ text: action.text }] : []),
      ...calls.map(call => ({ functionCall: { name: call.name, args: call.arguments } })),
    ], "STOP");
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    await new Promise<void>((resolve, reject) => this.server.close(error => error ? reject(error) : resolve()));
  }
}
