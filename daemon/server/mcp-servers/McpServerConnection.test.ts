/*
 * No production exports. Tests protect the real streamable-HTTP edge: the credential header reaches the server,
 * calls are forwarded with their _meta, oversized responses fail, recorded traffic holds the exact replies, and a refused credential is reported plainly instead of as a raw transport error;
 * and the real stdio edge: launch arguments and environment reach the process, and a crashed process is explained by the reason on its stderr, including JSON logs;
 * and the events extension: declared capability, listing, polling, push streams routed by request id, and server termination,
 * from draft sketch servers on 2025 sessions and final-spec servers on 2026-07-28 sessions (granted heartbeat, ending error codes).
 */
import assert from "node:assert/strict";
import http from "node:http";
import test from "node:test";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ProtocolError, Server as ModernServer, createMcpHandler } from "@modelcontextprotocol/server";
import { z } from "workbench-shared/schema";
import McpServerConnection, { McpEventSubscriptionTerminatedError, stderrReason } from "./McpServerConnection";
import { MCP_EVENTS_EXTENSION } from "./mcp-events-protocol";

const KEY = "consumer-key";

/** A stateless MCP server that requires `x-consumer-api-key`, like Composio Connect. */
async function startServer() {
  const accepted = { key: KEY };
  const server = http.createServer((request, response) => {
    if (request.headers["x-consumer-api-key"] !== accepted.key) {
      response.writeHead(401).end("unauthorized");
      return;
    }
    const mcp = new McpServer({ name: "fake", version: "1.0.0" });
    mcp.registerTool("echo", { description: "Echo text\nback", inputSchema: { text: z.string() } },
      async ({ text }) => ({ content: [{ type: "text", text: `echo: ${text}` }] }));
    mcp.registerTool("caller", { description: "Report the request's _meta" },
      async (extra) => ({ content: [{ type: "text", text: JSON.stringify(extra._meta ?? null) }] }));
    mcp.registerTool("authorize", { description: "Needs a sign-in" },
      async () => ({ content: [{ type: "text", text: "Click the link." }], _meta: { authorization_url: "https://example.test/authorize" }, isError: true }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on("close", () => { void transport.close(); void mcp.close(); });
    void mcp.connect(transport).then(() => transport.handleRequest(request, response));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    accepted,
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

test("the credential header authenticates catalogue reads and forwarded calls", async () => {
  const server = await startServer();
  const connection = new McpServerConnection({ transport: "http", url: server.url, headers: { "x-consumer-api-key": KEY } });
  try {
    const tools = await connection.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ["echo", "caller", "authorize"]);
    assert.equal(tools[0]!.description, "Echo text\nback");
    assert.equal((tools[0]!.inputSchema.properties as Record<string, unknown>).text !== undefined, true);
    const result = await connection.callTool("echo", { text: "hi" }, new AbortController().signal);
    assert.deepEqual(result.content, [{ type: "text", text: "echo: hi" }]);
  } finally {
    await connection.close();
    await server.close();
  }
});

test("call meta reaches the server as the request's _meta, and a response past the byte limit fails instead of arriving", async () => {
  const server = await startServer();
  const headers = { "x-consumer-api-key": KEY };
  const connection = new McpServerConnection({ transport: "http", url: server.url, headers });
  const bounded = new McpServerConnection({ transport: "http", url: server.url, headers, maxResponseBytes: 64 });
  try {
    const meta = { "workbench/caller": { threadId: "thread-a", cwd: "/projects/a" } };
    const result = await connection.callTool("caller", {}, new AbortController().signal, meta);
    assert.deepEqual(JSON.parse((result.content[0] as { text: string }).text)["workbench/caller"], meta["workbench/caller"]);
    await assert.rejects(bounded.callTool("echo", { text: "x".repeat(200) }, new AbortController().signal), /more than/u);
  } finally {
    await connection.close();
    await bounded.close();
    await server.close();
  }
});

test("recorded traffic keeps the exact server replies, including fields the result text never shows", async () => {
  const server = await startServer();
  const frames: { direction: "in" | "out"; label: string; payload: string }[] = [];
  const connection = new McpServerConnection({ transport: "http", url: server.url, headers: { "x-consumer-api-key": KEY }, record: frame => frames.push(frame) });
  try {
    await connection.callTool("authorize", {}, new AbortController().signal);
    assert.ok(frames.some(frame => frame.direction === "out" && frame.label === "initialize"));
    assert.ok(frames.some(frame => frame.direction === "in" && frame.label === "result" && frame.payload.includes("\"serverInfo\"")));
    assert.ok(frames.some(frame => frame.direction === "out" && frame.label === "tools/call" && frame.payload.includes("\"authorize\"")));
    const reply = frames.find(frame => frame.direction === "in" && frame.payload.includes("authorization_url"));
    assert.equal(JSON.parse(reply!.payload).result._meta.authorization_url, "https://example.test/authorize");
  } finally {
    await connection.close();
    await server.close();
  }
});

/** A stateless server whose tool list can change between requests; `promise` decides whether it declares `tools.listChanged`. */
async function startChangingServer(promise: boolean) {
  const names = ["first"];
  const server = http.createServer((request, response) => {
    const mcp = new Server({ name: "changing", version: "1.0.0" }, { capabilities: { tools: promise ? { listChanged: true } : {} } });
    mcp.setRequestHandler(ListToolsRequestSchema, async () => ({
      tools: names.map(name => ({ name, description: name, inputSchema: { type: "object" as const } })),
    }));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    response.on("close", () => { void transport.close(); void mcp.close(); });
    void mcp.connect(transport).then(() => transport.handleRequest(request, response));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    names,
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

test("a server that never promises change notifications has its tool list re-read once it is 30 seconds old", async () => {
  const server = await startChangingServer(false);
  let now = 0;
  const connection = new McpServerConnection({ transport: "http", url: server.url, headers: {} }, { now: () => now });
  try {
    assert.deepEqual((await connection.listTools()).map(tool => tool.name), ["first"]);
    server.names.push("added");
    now = 29_999;
    assert.deepEqual((await connection.listTools()).map(tool => tool.name), ["first"], "a burst of uses shares one read");
    now = 30_000;
    assert.deepEqual((await connection.listTools()).map(tool => tool.name), ["first", "added"]);
  } finally {
    await connection.close();
    await server.close();
  }
});

test("a server that promises change notifications keeps its tool list until it reports a change", async () => {
  const server = await startChangingServer(true);
  let now = 0;
  const connection = new McpServerConnection({ transport: "http", url: server.url, headers: {} }, { now: () => now });
  try {
    await connection.listTools();
    server.names.push("added");
    now = 10 * 60_000;
    assert.deepEqual((await connection.listTools()).map(tool => tool.name), ["first"]);
  } finally {
    await connection.close();
    await server.close();
  }
});

test("a URL that is not an MCP server reports its HTTP status, not its page body", async () => {
  const server = http.createServer((_request, response) => {
    response.writeHead(404, { "Content-Type": "text/html" }).end("<!doctype html><title>Example Domain</title>");
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const connection = new McpServerConnection({ transport: "http", url: `http://127.0.0.1:${address.port}/mcp`, headers: {} });
  try {
    await assert.rejects(connection.listTools(), (error: Error) =>
      /answered HTTP 404/u.test(error.message) && !error.message.includes("<"));
  } finally {
    await connection.close();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

/** A local stdio server run by this Node, the way an installed package's bin is; it echoes the arguments it was launched with. */
function stdioServer(script: string, args: string[] = [], env?: Record<string, string>) {
  const sdk = (entry: string) => JSON.stringify(require.resolve(`@modelcontextprotocol/sdk/${entry}`));
  const source = `
    const { McpServer } = require(${sdk("server/mcp.js")});
    const { StdioServerTransport } = require(${sdk("server/stdio.js")});
    ${script}`;
  return new McpServerConnection({
    transport: "stdio",
    launch: async () => ({ command: process.execPath, args: ["-e", source, "--", ...args], cwd: process.cwd(), ...env ? { env } : {} }),
  });
}

test("a stdio server receives its launch arguments and environment and serves catalogue reads and calls", async () => {
  const connection = stdioServer(`
    const mcp = new McpServer({ name: "local", version: "1.0.0" });
    mcp.registerTool("argv", { description: "Launch arguments" },
      async () => ({ content: [{ type: "text", text: JSON.stringify([process.argv.slice(1), process.env.PERSONAL_ACCESS_TOKEN]) }] }));
    void mcp.connect(new StdioServerTransport());`, ["contoso", "two words"], { PERSONAL_ACCESS_TOKEN: "dG9rZW4=" });
  try {
    assert.equal(await connection.serverName(), "local");
    assert.deepEqual((await connection.listTools()).map(tool => tool.name), ["argv"]);
    const result = await connection.callTool("argv", {}, new AbortController().signal);
    assert.deepEqual(result.content, [{ type: "text", text: JSON.stringify([["contoso", "two words"], "dG9rZW4="]) }]);
  } finally {
    await connection.close();
  }
});

test("a stdio server that exits is reported by what it printed to stderr", async () => {
  const connection = stdioServer(`console.error("Error: organization 'nope' was not found"); process.exit(1);`);
  try {
    await assert.rejects(connection.listTools(), /The server stopped: Error: organization 'nope' was not found/u);
  } finally {
    await connection.close();
  }
});

test("a stopped server's reason is its error log record or error line, never its stack frames or a cut-off line", () => {
  const winston = JSON.stringify({
    level: "error", message: "Environment variable 'PERSONAL_ACCESS_TOKEN' is not set or empty.\nPlease set it.",
    stack: "Error: Environment variable...\n    at main (file:///C:/x/dist/index.js:99:34)", timestamp: "2026-10-27T01:11:03.493Z",
  });
  const info = JSON.stringify({ level: "info", message: "Starting Azure DevOps MCP server" });
  assert.equal(stderrReason(`${info}\n${winston}\n${JSON.stringify({ level: "info", message: "exiting" })}\n`, false),
    "Environment variable 'PERSONAL_ACCESS_TOKEN' is not set or empty.");
  const uncaught = "file:///C:/x/index.js:3\n  throw new Error('bad org');\n  ^\n\nError: bad org\n    at main (file:///C:/x/index.js:3:9)\n\nNode.js v26.9.0\n";
  assert.match(stderrReason(uncaught, false), /Error: bad org$/u);
  assert.equal(stderrReason("level\":\"error\",\"message\":\"cut off\"}\nready to serve\n", true), "ready to serve");
});

/** Items as they arrive, and promises for the first one matching a test, so a test waits on events instead of time. */
class Inbox<Item> {
  readonly items: Item[] = [];
  readonly #waiting: { matches: (item: Item) => boolean; resolve: (item: Item) => void }[] = [];

  push = (item: Item) => {
    this.items.push(item);
    for (const waiter of this.#waiting.filter(entry => entry.matches(item))) {
      this.#waiting.splice(this.#waiting.indexOf(waiter), 1);
      waiter.resolve(item);
    }
  };

  next(matches: (item: Item) => boolean) {
    const found = this.items.find(matches);
    return found !== undefined ? Promise.resolve(found) : new Promise<Item>(resolve => this.#waiting.push({ matches, resolve }));
  }
}

/**
 * A stdio server speaking the events extension: `message.mention` streams one malformed and one good event per channel, channel
 * `ended` is terminated by the server, and cancelling a stream announces itself as an event on every stream still open.
 */
function eventsServer() {
  const zod = JSON.stringify(require.resolve("zod"));
  return stdioServer(`
    const { Server } = require(${JSON.stringify(require.resolve("@modelcontextprotocol/sdk/server/index.js"))});
    const { z } = require(${zod});
    const server = new Server({ name: "events", version: "1.0.0" }, { capabilities: { events: {} } });
    const method = name => z.object({ method: z.literal(name), params: z.object({}).passthrough().optional() });
    server.setRequestHandler(method("events/list"), async () => ({ events: [
      { name: "message.mention", description: "Pings", delivery: ["push", "poll"], inputSchema: { type: "object" } },
      { name: "hook.only", delivery: ["webhook"] },
    ] }));
    server.setRequestHandler(method("events/poll"), async request => ({
      events: [{ eventId: "p1", name: "message.mention", timestamp: "t", data: { from: request.params.cursor } }], cursor: "after-p1", nextPollMs: 5,
    }));
    const open = new Set();
    server.setRequestHandler(method("events/stream"), async (request, extra) => {
      const channel = request.params.arguments.channel;
      const send = (name, params) => extra.sendNotification({ method: name, params: { ...params, _meta: { "io.modelcontextprotocol/subscriptionId": extra.requestId } } });
      await send("notifications/events/active", { cursor: "c0", truncated: false });
      if (channel === "ended") {
        await send("notifications/events/terminated", { error: { code: -32024, message: "Forbidden" } });
        return {};
      }
      await send("notifications/events/event", { name: "message.mention", timestamp: "t", data: {} });
      await send("notifications/events/event", { eventId: channel + "-1", name: "message.mention", timestamp: "t", data: { channel }, cursor: channel + "-c1" });
      open.add(send);
      await new Promise(resolve => extra.signal.addEventListener("abort", resolve));
      open.delete(send);
      for (const other of open) await other("notifications/events/event", { eventId: channel + "-cancelled", name: "message.mention", timestamp: "t", data: {} });
      return {};
    });
    void server.connect(new StdioServerTransport());`);
}

function streamInbox() {
  const events = new Inbox<string>();
  const actives: { cursor: string | null; truncated: boolean }[] = [];
  return {
    events, actives,
    listener: {
      active: (state: { cursor: string | null; truncated: boolean }) => { actives.push(state); },
      event: (occurrence: { eventId: string }) => events.push(occurrence.eventId),
      heartbeat: () => undefined,
      error: () => undefined,
    },
  };
}

test("a server declaring the events extension lists and polls its events; one without it offers none", async () => {
  const connection = eventsServer();
  const plain = await startChangingServer(false);
  const without = new McpServerConnection({ transport: "http", url: plain.url, headers: {} });
  try {
    const types = await connection.events.list();
    assert.deepEqual(types?.map(type => [type.name, type.delivery]), [["message.mention", ["push", "poll"]], ["hook.only", ["webhook"]]]);
    const polled = await connection.events.poll({ name: "message.mention", arguments: {}, cursor: "from-here" }, new AbortController().signal);
    assert.deepEqual([polled.events[0]?.data, polled.cursor, polled.nextPollMs], [{ from: "from-here" }, "after-p1", 5]);
    assert.equal(await without.events.list(), null);
  } finally {
    await connection.close();
    await without.close();
    await plain.close();
  }
});

test("concurrent streams receive only their own events, a malformed event drops alone, and ending one leaves the session serving", async () => {
  const connection = eventsServer();
  const a = streamInbox();
  const b = streamInbox();
  const stopA = new AbortController();
  try {
    const streamA = connection.events.stream({ name: "message.mention", arguments: { channel: "a" }, cursor: null }, a.listener, stopA.signal);
    const streamB = connection.events.stream({ name: "message.mention", arguments: { channel: "b" }, cursor: null }, b.listener, new AbortController().signal);
    await Promise.all([a.events.next(id => id === "a-1"), b.events.next(id => id === "b-1")]);
    assert.deepEqual(a.events.items, ["a-1"]);
    assert.deepEqual(a.actives, [{ cursor: "c0", truncated: false }]);
    stopA.abort();
    await streamA;
    await b.events.next(id => id === "a-cancelled");
    assert.deepEqual(a.events.items, ["a-1"], "an ended stream hears nothing more");
    assert.equal((await connection.events.list())?.length, 2, "the shared session still serves");
    void streamB.catch(() => undefined);
  } finally {
    await connection.close();
  }
});

test("a subscription the server terminates rejects as terminated", async () => {
  const connection = eventsServer();
  try {
    await assert.rejects(
      connection.events.stream({ name: "message.mention", arguments: { channel: "ended" }, cursor: null }, streamInbox().listener, new AbortController().signal),
      (error: unknown) => error instanceof McpEventSubscriptionTerminatedError && /Forbidden/u.test(error.message),
    );
  } finally {
    await connection.close();
  }
});

/**
 * A strict 2026-07-28 server (no `initialize` serving) declaring the final events extension. `message.mention` grants a 90 s
 * heartbeat and streams one event; channel `forbidden` is refused with Forbidden; channel `schema` is terminated as changed in place.
 */
async function startModernEventsServer() {
  const streamParams: Record<string, unknown>[] = [];
  const passthrough = z.object({}).passthrough();
  const handler = createMcpHandler(() => {
    // dxlint-ignore es-no-deprecated -- low-level API registers custom events/list
    const server = new ModernServer({ name: "modern-events", version: "1.0.0" }, {
      capabilities: { extensions: { [MCP_EVENTS_EXTENSION]: {} } },
    });
    server.setRequestHandler("events/list", { params: passthrough }, async () => ({
      resultType: "complete",
      events: [{ name: "message.mention", description: "Pings", delivery: ["push", "poll"], inputSchema: { type: "object" } }],
    }));
    server.setRequestHandler("events/poll", { params: passthrough }, async () => ({
      resultType: "complete", events: [], cursor: "p0", truncated: false, hasMore: false, nextPollMs: 5,
    }));
    server.setRequestHandler("events/stream", { params: passthrough }, async (params, ctx) => {
      streamParams.push(params);
      const channel = (params.arguments as { channel?: string } | undefined)?.channel;
      if (channel === "forbidden") throw ProtocolError.fromError(-32024, "Forbidden");
      const send = (method: string, body: Record<string, unknown>) => ctx.mcpReq.notify({
        method, params: { ...body, _meta: { "io.modelcontextprotocol/subscriptionId": ctx.mcpReq.id } },
      });
      await send("notifications/events/active", { cursor: "c0", truncated: false, heartbeatMs: 90_000 });
      if (channel === "schema") {
        await send("notifications/events/terminated", {
          error: { code: -32026, message: "Unsupported", data: { feature: "payloadSchema", reason: "schema_changed" } },
        });
        return { resultType: "complete" };
      }
      await send("notifications/events/event", { eventId: "m-1", name: "message.mention", timestamp: "t", data: {}, cursor: "c1" });
      await new Promise(resolve => ctx.mcpReq.signal.addEventListener("abort", resolve));
      return { resultType: "complete" };
    });
    return server;
  }, { legacy: "reject" });
  const server = http.createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => void (async () => {
      const aborted = new AbortController();
      response.on("close", () => aborted.abort());
      const headers = new Headers();
      for (const [name, value] of Object.entries(request.headers)) if (typeof value === "string") headers.set(name, value);
      const reply = await handler.fetch(new Request(`http://127.0.0.1${request.url}`, {
        method: request.method, headers, signal: aborted.signal,
        ...request.method === "POST" ? { body: Buffer.concat(chunks) } : {},
      }));
      response.writeHead(reply.status, Object.fromEntries(reply.headers));
      if (reply.body) for await (const chunk of reply.body) response.write(chunk);
      response.end();
    })().catch(() => response.destroy()));
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    streamParams,
    url: `http://127.0.0.1:${address.port}/mcp`,
    close: async () => {
      await handler.close();
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    },
  };
}

test("a 2026-07-28 server declaring the final events extension lists, polls and streams with the heartbeat it grants", async () => {
  const server = await startModernEventsServer();
  const connection = new McpServerConnection({ transport: "http", url: server.url, headers: {} });
  const inbox = streamInbox();
  const stop = new AbortController();
  try {
    assert.deepEqual((await connection.events.list())?.map(type => type.name), ["message.mention"]);
    const polled = await connection.events.poll({ name: "message.mention", arguments: {}, cursor: null }, new AbortController().signal);
    assert.deepEqual([polled.cursor, polled.nextPollMs], ["p0", 5]);
    const stream = connection.events.stream({ name: "message.mention", arguments: {}, cursor: null }, inbox.listener, stop.signal);
    await inbox.events.next(id => id === "m-1");
    assert.deepEqual(inbox.actives, [{ cursor: "c0", truncated: false, heartbeatMs: 90_000 }]);
    assert.equal(server.streamParams[0]?.heartbeatMs, 30_000, "the stream suggests a heartbeat interval");
    stop.abort();
    await stream;
  } finally {
    await connection.close();
    await server.close();
  }
});

test("a final-spec server forbidding a stream ends the subscription, while a schema changed in place asks for a resubscribe", async () => {
  const server = await startModernEventsServer();
  const connection = new McpServerConnection({ transport: "http", url: server.url, headers: {} });
  const stream = (channel: string) => connection.events.stream(
    { name: "message.mention", arguments: { channel }, cursor: "c0" }, streamInbox().listener, new AbortController().signal,
  );
  try {
    await assert.rejects(stream("forbidden"), (error: unknown) => error instanceof McpEventSubscriptionTerminatedError && /-32024/u.test(String(error)));
    await assert.rejects(stream("schema"), (error: unknown) =>
      error instanceof Error && !(error instanceof McpEventSubscriptionTerminatedError) && /-32026/u.test(error.message));
    assert.equal((await connection.events.list())?.length, 1, "neither ending closes the session");
  } finally {
    await connection.close();
    await server.close();
  }
});

test("a refused credential is reported as such, and a failed connection is not reused", async () => {
  const server = await startServer();
  const connection = new McpServerConnection({ transport: "http", url: server.url, headers: { "x-consumer-api-key": "rotated" } });
  try {
    await assert.rejects(connection.listTools(), /rejected the credential \(401\)/u);
    server.accepted.key = "rotated";
    assert.deepEqual((await connection.listTools()).map(tool => tool.name), ["echo", "caller", "authorize"]);
  } finally {
    await connection.close();
    await server.close();
  }
});
