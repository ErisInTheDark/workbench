/*
 * No production exports. Tests protect the MCP server allow boundary (only allowed, currently offered tools are
 * forwarded), link requests and downloads limited to links the server sent, credential sealing, OAuth sign-in over real transport
 * (codes redeemed only at the issuer the sign-in started at, credentials stored bound to it),
 * per-server failure isolation, settings validation, npm servers' background install, version pinning, arguments, sealed
 * environment, kept install failures and install removal, project-scoped visibility and caller identity, stdio launch folders,
 * project release and reload, approved per-turn thread servers, approved agent-registered cli servers, and event subscriptions:
 * asked unless the asking thread holds a grant, webhook-only events refused, project servers held open, and cleared by the user; disposal closes
 * servers without waiting on event deliveries.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import http from "node:http";
import test from "node:test";
import Database from "better-sqlite3";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { compileWorkbenchDatabaseStatement, type WorkbenchDatabaseRow } from "workbench-shared/database/workbench-database-statements";
import { renderCreateTable } from "workbench-shared/database/schema/schema-definition";
import {
  mcpServerAuth, mcpServerCommands, mcpServerHttp, mcpServerLaunchArgs, mcpServerLaunchEnv, mcpServerOAuthClients, mcpServerOAuthPending,
  mcpServerOAuthTokens, mcpServerPackages, mcpServerProjects, mcpServers, mcpServerAllowed, mcpThreadServers,
  mcpEventSubscriptions, mcpEventFeeds, mcpEventReceipts, mcpEventNotices,
} from "../lib/workbench/database/schema/mcp-server-schema";
import type {
  McpEventRequest, McpEventStreamListener, McpServerConnectionPort, McpServerEndpoint, McpServerEventsPort, McpServerLaunch, McpServerTool,
} from "./McpServerConnection";
import type { McpPackageSource, McpPackageState } from "./McpPackageInstaller";
import WorkbenchMcpServerController, { type McpPermissionAsk, type WorkbenchMcpServerOptions } from "./WorkbenchMcpServerController";
import { installMcpSdkDiagnostics } from "./mcp-sdk-diagnostics";
import type { ThreadGrant, ThreadGrantSubject } from "workbench-shared/workbench/thread/thread-grants";

const tool = (name: string, description = `${name} tool`): McpServerTool => ({ name, description, inputSchema: { type: "object" } });

/** Thread grants as the facts feature keeps them, in memory. */
function memoryGrants() {
  const held = new Map<string, ThreadGrant[]>();
  return {
    read: async (threadId: string) => held.get(threadId) ?? [],
    record: async (threadId: string, subject: ThreadGrantSubject) => {
      held.set(threadId, [...held.get(threadId) ?? [], { id: `${held.size}`, subject, grantedAt: 1, revokedAt: null }]);
    },
    revokeAll: (threadId: string) => held.set(threadId, (held.get(threadId) ?? []).map(grant => ({ ...grant, revokedAt: 2 }))),
  };
}
const approve = async () => "approve" as const;
const decide = (yes: boolean) => yes ? "approve" as const : "deny" as const;
/** An ask that fails the test if a call reaches the user. */
const unasked: McpPermissionAsk = async () => { throw new Error("the user should not be asked"); };

class FakeServer {
  tools: McpServerTool[] = [];
  failure: Error | null = null;
  readonly endpoints: McpServerEndpoint[] = [];
  /** Processes started for a stdio server, as the controller launched them. */
  readonly launches: McpServerLaunch[] = [];
  readonly calls: string[] = [];
  /** The `_meta` each call carried, in call order. */
  readonly metas: (Record<string, unknown> | undefined)[] = [];
  result: CallToolResult | null = null;
  respond: ((name: string, args: Record<string, unknown>) => CallToolResult) | null = null;
  /** Calls run until their signal aborts. */
  hangs = false;
  closed = 0;
  /** The events extension, when this server speaks it. */
  events: McpServerEventsPort | undefined;

  constructor(public reportedName: string | null = null) {}

  connect(endpoint: McpServerEndpoint): McpServerConnectionPort {
    this.endpoints.push(endpoint);
    return {
      ...this.events ? { events: this.events } : {},
      listTools: async () => {
        if (this.failure) throw this.failure;
        return this.tools;
      },
      serverName: async () => {
        if (this.failure) throw this.failure;
        return this.reportedName;
      },
      callTool: async (name, args, signal, meta): Promise<CallToolResult> => {
        this.calls.push(name);
        this.metas.push(meta);
        if (this.hangs) {
          return await new Promise((_resolve, reject) => {
            if (signal.aborted) reject(signal.reason);
            signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          });
        }
        return this.respond?.(name, args) ?? this.result ?? { content: [{ type: "text", text: `ran ${name}` }] };
      },
      close: async () => { this.closed += 1; },
    };
  }
}

/** A stdio endpoint's port, resolving its launch on first use the way a real connection does when it connects. */
function launched(endpoint: Extract<McpServerEndpoint, { transport: "stdio" }>, servers: Record<string, FakeServer>): McpServerConnectionPort {
  const port = endpoint.launch().then(launch => {
    const server = servers[launch.command];
    if (!server) throw new Error(`No fake server for ${launch.command}`);
    server.launches.push(launch);
    return server.connect(endpoint);
  });
  const events = async () => {
    const connected = (await port).events;
    if (!connected) throw new Error("no events");
    return connected;
  };
  return {
    listTools: async () => (await port).listTools(),
    serverName: async () => (await port).serverName(),
    callTool: async (name, args, signal, meta) => (await port).callTool(name, args, signal, meta),
    events: {
      list: async signal => (await events()).list(signal),
      poll: async (request, signal) => (await events()).poll(request, signal),
      stream: async (request, listener, signal) => (await events()).stream(request, listener, signal),
    },
    close: async () => { await (await port.catch(() => null))?.close(); },
  };
}

/** Fake HTTP servers are addressed by the first label of their URL's hostname; stdio ones by their launch command. */
function setup(servers: Record<string, FakeServer>) {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  const tables = Object.fromEntries([
    mcpServers, mcpServerHttp, mcpServerPackages, mcpServerCommands, mcpServerLaunchArgs, mcpServerLaunchEnv, mcpServerProjects,
    mcpServerAllowed, mcpServerAuth, mcpServerOAuthClients, mcpServerOAuthTokens, mcpServerOAuthPending, mcpThreadServers,
    mcpEventSubscriptions, mcpEventFeeds, mcpEventReceipts, mcpEventNotices,
  ].map(table => [table.name, table] as const));
  for (const table of Object.values(tables)) database.exec(renderCreateTable(table));
  const port: WorkbenchMcpServerOptions["database"] = {
    query: async <Row extends WorkbenchDatabaseRow>(query: Parameters<WorkbenchMcpServerOptions["database"]["query"]>[0]) => {
      const compiled = compileWorkbenchDatabaseStatement(tables, query);
      return database.prepare(compiled.sql).all(...compiled.parameters) as Row[];
    },
    executeTransaction: async statements => database.transaction(() => {
      let changes = 0;
      for (const statement of statements) {
        const compiled = compileWorkbenchDatabaseStatement(tables, statement);
        changes += database.prepare(compiled.sql).run(...compiled.parameters).changes;
      }
      return { changes };
    })(),
  };
  const create = (options: Partial<WorkbenchMcpServerOptions> = {}) => new WorkbenchMcpServerController({
    database: port, readDeviceIdentity: async () => "device-a", user: () => "chiri",
    connect: endpoint => {
      if (endpoint.transport === "stdio") return launched(endpoint, servers);
      const server = servers[new URL(endpoint.url).hostname.split(".")[0]!];
      if (!server) throw new Error(`No fake server for ${endpoint.url}`);
      return server.connect(endpoint);
    },
    ...options,
  });
  return { create, database, port, close: () => database.close() };
}

/** Single-flight installs that land at 1.4.2 and launch as the fake stdio server named `local`, like McpPackageInstaller. */
class FakePackages {
  readonly installs: string[] = [];
  readonly removals: string[] = [];
  failure: Error | null = null;
  readonly #installed = new Set<string>();
  readonly #flights = new Map<string, Promise<void>>();
  readonly #failures = new Map<string, string>();
  #gate: Promise<void> | null = null;
  readonly #launchWaiters: (() => void)[] = [];

  /** Holds installs until the returned release is called. */
  hold() {
    let release!: () => void;
    this.#gate = new Promise(resolve => { release = resolve; });
    return () => { this.#gate = null; release(); };
  }

  state = (serverId: string): McpPackageState => {
    if (this.#installed.has(serverId)) return { state: "installed" };
    if (this.#flights.has(serverId)) return { state: "installing" };
    const failure = this.#failures.get(serverId);
    return failure === undefined ? { state: "missing" } : { state: "failed", detail: failure };
  };

  install = (serverId: string, source: Pick<McpPackageSource, "package" | "version">) => {
    void this.#install(serverId, source).catch(() => undefined);
  };

  /** Resolves when the next launch has joined or started its install. */
  nextLaunch() {
    return new Promise<void>(resolve => { this.#launchWaiters.push(resolve); });
  }

  launch = async (serverId: string, source: McpPackageSource) => {
    const install = this.#installed.has(serverId) ? null : this.#install(serverId, source);
    for (const resolve of this.#launchWaiters.splice(0)) resolve();
    await install;
    return { launch: { command: "local", args: [...source.args] }, version: "1.4.2" };
  };

  remove = async (serverId: string) => { this.removals.push(serverId); this.#installed.delete(serverId); };

  #install(serverId: string, source: Pick<McpPackageSource, "package" | "version">) {
    const running = this.#flights.get(serverId);
    if (running) return running;
    this.#failures.delete(serverId);
    this.installs.push(`${source.package}@${source.version}`);
    const gate = this.#gate;
    const flight = (async () => {
      await gate;
      if (this.failure) throw this.failure;
      this.#installed.add(serverId);
    })().catch((error: Error) => {
      this.#failures.set(serverId, error.message);
      throw error;
    }).finally(() => { this.#flights.delete(serverId); });
    this.#flights.set(serverId, flight);
    return flight;
  }
}

const signal = () => new AbortController().signal;
const headersOf = (endpoint: McpServerEndpoint | undefined) => endpoint?.transport === "http" ? endpoint.headers : null;

test("configured-only reads do not contact servers; a targeted live read checks only that server", async () => {
  const drive = new FakeServer("drive");
  const docs = new FakeServer("docs");
  const { create, close } = setup({ drive, docs });
  try {
    const owner = create();
    await owner.update({ action: "add", url: "https://drive.example/mcp" });
    await owner.update({ action: "add", url: "https://docs.example/mcp" });
    const fresh = create();
    drive.endpoints.length = 0;
    docs.endpoints.length = 0;
    const inventory = await fresh.read({ configuredOnly: true });
    assert.deepEqual(inventory.servers.map(server => server.catalog.status), ["pending", "pending"]);
    assert.equal(drive.endpoints.length + docs.endpoints.length, 0);

    const id = inventory.servers[1]!.id;
    const checked = await fresh.read({ id });
    assert.deepEqual(checked.servers.map(server => server.id), [id]);
    assert.equal(checked.servers[0]?.catalog.status, "ready");
    assert.equal(drive.endpoints.length, 0);
    assert.equal(docs.endpoints.length, 1);
  } finally { close(); }
});

test("concurrent targeted reads allocate distinct reported names across the full inventory", async () => {
  const drive = new FakeServer("shared");
  const docs = new FakeServer("shared");
  drive.failure = docs.failure = new Error("Not signed in yet");
  const { create, close } = setup({ drive, docs });
  const owner = create();
  try {
    await owner.update({ action: "add", url: "https://drive.example/mcp" });
    await owner.update({ action: "add", url: "https://docs.example/mcp" });
    const inventory = await owner.read({ configuredOnly: true });
    drive.failure = docs.failure = null;
    const checked = await Promise.all(inventory.servers.map(server => owner.read({ id: server.id })));
    const names = checked.map(snapshot => snapshot.servers[0]!.name);
    assert.equal(new Set(names).size, 2);
    assert.ok(names.every(name => name.startsWith("shared")));
    assert.deepEqual((await owner.read({ configuredOnly: true })).servers.map(server => server.name), names);
  } finally { await owner.dispose(); close(); }
});

test("only allowed tools the server currently offers are forwarded; allow-all covers tools added later", async () => {
  const drive = new FakeServer("drive");
  drive.tools = [tool("SEARCH"), tool("EXECUTE")];
  const { create, close } = setup({ drive });
  try {
    const owner = create();
    const { servers: [server] } = await owner.update({ action: "add", url: "https://drive.example/mcp" });
    const id = server!.id;
    await assert.rejects(owner.call({ server: "drive", tool: "SEARCH", arguments: {} }, null, unasked, signal()), /not enabled/u);

    await owner.update({ action: "setTools", id, tools: ["SEARCH", "GONE"] });
    assert.deepEqual(await owner.call({ server: "drive", tool: "SEARCH", arguments: { q: "x" } }, null, unasked, signal()), { text: "ran SEARCH\n", isError: false });
    await assert.rejects(owner.call({ server: "drive", tool: "EXECUTE", arguments: {} }, null, unasked, signal()), /not enabled/u);
    await assert.rejects(owner.call({ server: "drive", tool: "GONE", arguments: {} }, null, unasked, signal()), /does not offer/u);

    await owner.update({ action: "setAllowAll", id, allowAll: true });
    drive.tools = [...drive.tools, tool("LATER")];
    assert.equal((await owner.call({ server: "drive", tool: "LATER", arguments: {} }, null, unasked, signal())).isError, false);
    assert.deepEqual(drive.calls, ["SEARCH", "LATER"]);

    // Individual picks survive allow-all, so turning it off restores them.
    await owner.update({ action: "setAllowAll", id, allowAll: false });
    await assert.rejects(owner.call({ server: "drive", tool: "LATER", arguments: {} }, null, unasked, signal()), /not enabled/u);
    assert.deepEqual((await owner.read()).servers[0]?.allowedTools, ["GONE", "SEARCH"]);
  } finally { close(); }
});

test("the credential reaches the server but never the snapshot or storage in plain text, and is unusable on another device", async () => {
  const drive = new FakeServer("drive");
  drive.tools = [tool("SEARCH")];
  const { create, database, close } = setup({ drive });
  try {
    const { servers: [added] } = await create().update({ action: "add", url: "https://drive.example/mcp" });
    const snapshot = await create().update({
      action: "setAuth", id: added!.id, auth: { header: "x-consumer-api-key", value: "secret-key" },
    });
    assert.equal(JSON.stringify(snapshot).includes("secret-key"), false);
    assert.deepEqual(snapshot.servers[0]?.auth, { kind: "header", header: "x-consumer-api-key" });
    await create().read({ id: added!.id });
    assert.deepEqual(headersOf(drive.endpoints.at(-1)), { "x-consumer-api-key": "secret-key" });
    const stored = database.prepare("SELECT ciphertext FROM mcp_server_auth").get() as { ciphertext: Buffer };
    assert.equal(stored.ciphertext.toString("utf8").includes("secret-key"), false);

    await create().read();
    assert.deepEqual(headersOf(drive.endpoints.at(-1)), { "x-consumer-api-key": "secret-key" });
    const connections = drive.endpoints.length;
    const elsewhere = await create({ readDeviceIdentity: async () => "device-b" }).read();
    assert.equal(elsewhere.servers[0]?.catalog.status, "error");
    assert.equal(drive.endpoints.length, connections);
  } finally { close(); }
});

test("one unreachable server is reported without hiding the others", async () => {
  const drive = new FakeServer("drive");
  const docs = new FakeServer("docs");
  drive.failure = new Error("connect ECONNREFUSED");
  docs.tools = [tool("READ_DOC", "Read a document\nwith detail")];
  const { create, close } = setup({ drive, docs });
  try {
    const owner = create();
    await owner.update({ action: "add", url: "https://drive.example/mcp" });
    const { servers } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setAllowAll", id: servers.find(server => server.name === "docs")!.id, allowAll: true });
    assert.deepEqual((await owner.read()).servers.map(server => server.catalog.status), ["error", "ready"]);
    const listing = await owner.listTools({}, null, signal());
    assert.match(listing, /^docs\/READ_DOC: Read a document$/mu);
    // Unreachable when added, so it is named after its hostname.
    assert.match(listing, /^drive\.example: unavailable \(connect ECONNREFUSED\)$/mu);
  } finally { close(); }
});

test("a query returns ranked allowed matches with input schemas; without one, every allowed tool is listed briefly", async () => {
  const docs = new FakeServer("docs");
  docs.tools = [tool("UPLOAD", "Upload a file, then search it"), tool("SEARCH_FILES", "Find files by name"), tool("HIDDEN", "Search everything")];
  const { create, close } = setup({ docs });
  try {
    const owner = create();
    const { servers: [server] } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setTools", id: server!.id, tools: ["SEARCH_FILES", "UPLOAD"] });
    assert.equal(await owner.listTools({}, null, signal()), "docs/UPLOAD: Upload a file, then search it\ndocs/SEARCH_FILES: Find files by name\n");
    const matches = await owner.listTools({ query: "search" }, null, signal());
    assert.match(matches, /^docs\/SEARCH_FILES\nFind files by name\nInput: \{\}\n\ndocs\/UPLOAD\n/u);
    assert.equal(matches.includes("HIDDEN"), false);
  } finally { close(); }
});

test("an npm server is listed as installing at once; its own check waits, pins the version and takes the reported name", async () => {
  const local = new FakeServer("Azure DevOps MCP Server");
  local.tools = [tool("list_projects")];
  const packages = new FakePackages();
  const { create, close } = setup({ local });
  const owner = create({ packages });
  try {
    const release = packages.hold();
    const args = ["contoso", "--authentication", "pat"];
    const added = await owner.update({ action: "addPackage", package: "@azure-devops/mcp", args });
    // Named after its package until it reports a name, never after a hostless "URL".
    assert.deepEqual(added.servers.map(server => [server.name, server.source, server.catalog]),
      [["azure-devops-mcp", { kind: "npm", package: "@azure-devops/mcp", version: "latest", args }, { status: "installing" }]]);
    const id = added.servers[0]!.id;
    assert.deepEqual((await owner.read({ configuredOnly: true })).servers[0]?.catalog, { status: "installing" });
    assert.deepEqual((await owner.update({ action: "setAllowAll", id, allowAll: true })).servers[0]?.catalog, { status: "installing" },
      "other settings changes never wait on the install");

    const joined = packages.nextLaunch();
    const checked = owner.read({ id });
    await joined;
    release();
    const [ready] = (await checked).servers;
    assert.deepEqual([ready?.name, ready?.source, ready?.catalog.status],
      ["azure-devops-mcp-server", { kind: "npm", package: "@azure-devops/mcp", version: "1.4.2", args }, "ready"]);
    assert.deepEqual(packages.installs, ["@azure-devops/mcp@latest"]);
    assert.deepEqual(local.launches.map(launch => launch.args), [args]);
    assert.equal((await owner.call({ server: "azure-devops-mcp-server", tool: "list_projects", arguments: {} }, null, unasked, signal())).isError, false);
  } finally { await owner.dispose(); close(); }
});

test("npm arguments and sealed environment relaunch the server; neither appears in the snapshot and removal drops every row", async () => {
  const local = new FakeServer("local");
  const packages = new FakePackages();
  const { create, database, close } = setup({ local });
  const owner = create({ packages, homeDirectory: () => "/home/chiri" });
  const count = (table: string) => (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
  try {
    const { servers: [added] } = await owner.update({ action: "addPackage", package: "local-server", version: "1.4.2", args: ["contoso"] });
    const id = added!.id;
    await owner.read({ id });
    await owner.updateEnv({ id, upserts: [{ key: "PERSONAL_ACCESS_TOKEN", value: "dG9rZW4=" }, { key: "ORG", value: "x" }], removals: [] });
    await owner.updateEnv({ id, upserts: [], removals: ["ORG"] });
    assert.deepEqual(await owner.readEnv({ id }), { entries: [{ key: "PERSONAL_ACCESS_TOKEN", value: "dG9rZW4=" }] });
    const stored = database.prepare("SELECT ciphertext FROM mcp_server_launch_env").get() as { ciphertext: Buffer };
    assert.equal(stored.ciphertext.toString("utf8").includes("dG9rZW4="), false);

    const snapshot = await owner.update({ action: "setArgs", id, args: ["fabrikam", "two words"] });
    assert.equal(JSON.stringify(snapshot).includes("dG9rZW4="), false);
    await owner.read({ id });
    assert.deepEqual(local.launches.at(-1), {
      command: "local", args: ["fabrikam", "two words"], cwd: "/home/chiri", env: { PERSONAL_ACCESS_TOKEN: "dG9rZW4=" },
    }, "a global npm server runs from home, never its install directory");
    const elsewhere = await create({ packages, readDeviceIdentity: async () => "device-b" }).read({ id });
    assert.match(elsewhere.servers[0]?.catalog.status === "error" ? elsewhere.servers[0].catalog.detail : "", /PERSONAL_ACCESS_TOKEN can't be read/u);
    await assert.rejects(owner.update({ action: "setAuth", id, auth: { header: "authorization", value: "Bearer t" } }), /runs locally/u);

    await owner.update({ action: "remove", id });
    assert.deepEqual(packages.removals, [id]);
    for (const table of ["mcp_servers", "mcp_server_packages", "mcp_server_launch_args", "mcp_server_launch_env"]) assert.equal(count(table), 0, table);
  } finally { await owner.dispose(); close(); }
});

test("a failed npm install keeps the server with npm's reason, unchanged by later reads, until Retry installs again", async () => {
  const local = new FakeServer("local");
  const packages = new FakePackages();
  const { create, close } = setup({ local });
  const owner = create({ packages });
  try {
    packages.failure = new Error("npm couldn't install missing@latest: code E404");
    const release = packages.hold();
    const { servers: [added] } = await owner.update({ action: "addPackage", package: "missing", args: [] });
    const id = added!.id;
    const joined = packages.nextLaunch();
    const checked = owner.read({ id });
    await joined;
    release();
    assert.deepEqual((await checked).servers[0]?.catalog, { status: "error", detail: "npm couldn't install missing@latest: code E404" });
    assert.deepEqual((await owner.read()).servers[0]?.catalog, { status: "error", detail: "npm couldn't install missing@latest: code E404" });
    assert.equal(packages.installs.length, 1);

    packages.failure = null;
    const retry = packages.hold();
    assert.deepEqual((await owner.update({ action: "refresh", id })).servers[0]?.catalog, { status: "installing" });
    const rejoined = packages.nextLaunch();
    const rechecked = owner.read({ id });
    await rejoined;
    retry();
    assert.equal((await rechecked).servers[0]?.catalog.status, "ready");
    assert.equal(packages.installs.length, 2);
    const { servers } = await owner.update({ action: "add", url: "https://local.example/mcp" });
    const remote = servers.find(server => server.source.kind === "http")!;
    await assert.rejects(owner.update({ action: "setArgs", id: remote.id, args: [] }), /remote server/u);
  } finally { await owner.dispose(); close(); }
});

test("invalid settings store nothing; removal closes the connection and drops every row", async () => {
  const drive = new FakeServer("drive");
  drive.tools = [tool("SEARCH")];
  const { create, database, close } = setup({ drive });
  try {
    const owner = create();
    await assert.rejects(owner.update({ action: "add", url: "file:///etc/passwd" }));
    assert.deepEqual((await owner.read()).servers, []);

    const { servers: [server] } = await owner.update({ action: "add", url: "https://drive.example/mcp" });
    await assert.rejects(owner.update({ action: "setAuth", id: server!.id, auth: { header: "Content-Type", value: "x" } }));
    assert.equal((await owner.read()).servers[0]?.auth, null);
    await owner.update({ action: "setAuth", id: server!.id, auth: { header: "authorization", value: "Bearer t" } });
    await owner.update({ action: "setTools", id: server!.id, tools: ["SEARCH"] });
    await owner.update({ action: "remove", id: server!.id });
    assert.equal(drive.closed > 0, true);
    for (const table of ["mcp_servers", "mcp_server_allowed", "mcp_server_auth"]) {
      assert.equal((database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count, 0);
    }
  } finally { close(); }
});

test("disabled tools are hidden by default and listed in their own section only when asked", async () => {
  const docs = new FakeServer("docs");
  docs.tools = [tool("SEARCH_FILES", "Find files by name"), tool("DELETE_FILE", "Delete a file")];
  const { create, close } = setup({ docs });
  try {
    const owner = create();
    const { servers: [server] } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setTools", id: server!.id, tools: ["SEARCH_FILES"] });
    assert.equal(await owner.listTools({}, null, signal()), "docs/SEARCH_FILES: Find files by name\n");
    const withDisabled = await owner.listTools({ includeDisabled: true }, null, signal());
    assert.equal(withDisabled, [
      "docs/SEARCH_FILES: Find files by name",
      "",
      "Disabled (call one to ask the user to allow it):",
      "docs/DELETE_FILE: Delete a file",
      "",
    ].join("\n"));
    assert.equal(withDisabled.match(/call one to ask the user/u)?.length, 1, "the attempt hint appears once");
    await assert.rejects(owner.call({ server: "docs", tool: "DELETE_FILE", arguments: {} }, null, unasked, signal()), /not enabled/u);
  } finally { close(); }
});

test("a disabled tool attempt asks the user: approve runs once, always enables, deny runs nothing", async () => {
  const docs = new FakeServer("docs");
  docs.tools = [tool("SEARCH_FILES", "Find files"), tool("DELETE_FILE", "Delete a file")];
  const { create, close } = setup({ docs });
  try {
    const owner = create();
    const { servers: [server] } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setTools", id: server!.id, tools: ["SEARCH_FILES"] });
    const caller = { threadId: "thread-1", cwd: "C:/project", projectId: null };
    const asked: Array<{ server: string; tool: string; description: string; callArguments: string | undefined }> = [];
    const answer = (decision: "approve" | "always" | "deny"): McpPermissionAsk => async subject => {
      assert.equal(subject.kind, "mcpTool");
      if (subject.kind === "mcpTool") {
        assert.equal(subject.title, null);
        asked.push({ server: subject.server, tool: subject.tool, description: subject.description, callArguments: subject.callArguments });
      }
      return decision;
    };
    const attempt = (decision: "approve" | "always" | "deny") =>
      owner.call({ server: "docs", tool: "DELETE_FILE", arguments: { path: "a.txt" } }, caller, answer(decision), signal());

    assert.deepEqual(await attempt("deny"), { text: "The user denied running docs/DELETE_FILE.\n", isError: true });
    assert.deepEqual(docs.calls, [], "a denied call never runs");
    assert.deepEqual((await owner.read()).servers[0]?.allowedTools, ["SEARCH_FILES"], "a denial enables nothing");

    assert.deepEqual(await attempt("approve"), { text: "ran DELETE_FILE\n", isError: false });
    assert.deepEqual(docs.calls, ["DELETE_FILE"]);
    assert.deepEqual((await owner.read()).servers[0]?.allowedTools, ["SEARCH_FILES"], "approving once enables nothing");
    assert.equal((await attempt("deny")).isError, true, "a later call asks again");
    assert.deepEqual(docs.calls, ["DELETE_FILE"], "the denied second call never ran");

    assert.deepEqual(await attempt("always"), { text: "ran DELETE_FILE\n", isError: false });
    assert.deepEqual((await owner.read()).servers[0]?.allowedTools, ["DELETE_FILE", "SEARCH_FILES"], "always allows the tool in settings");
    assert.deepEqual(await owner.call({ server: "docs", tool: "DELETE_FILE", arguments: {} }, null, unasked, signal()),
      { text: "ran DELETE_FILE\n", isError: false }, "an enabled tool runs without asking");

    await assert.rejects(owner.call({ server: "docs", tool: "NOPE", arguments: {} }, caller, answer("approve"), signal()), /does not offer/u);
    assert.equal(asked.length, 4, "unoffered and enabled tools never reach the user");
    assert.deepEqual(asked[0], {
      server: "docs", tool: "DELETE_FILE", description: "Delete a file", callArguments: JSON.stringify({ path: "a.txt" }, null, 2),
    });
  } finally { close(); }
});

test("a call's timeout runs only once it is forwarded, past the user's decision, and answers as a failed call", async () => {
  const docs = new FakeServer("docs");
  docs.tools = [tool("SEARCH_FILES", "Find files"), tool("DELETE_FILE", "Delete a file")];
  docs.hangs = true;
  const { create, close } = setup({ docs });
  try {
    const deadlines: Array<{ timeoutMs: number; controller: AbortController }> = [];
    const owner = create({
      deadline: timeoutMs => {
        const controller = new AbortController();
        deadlines.push({ timeoutMs, controller });
        return controller.signal;
      },
    });
    const { servers: [server] } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setTools", id: server!.id, tools: ["SEARCH_FILES"] });
    const caller = { threadId: "thread-1", cwd: "C:/project", projectId: null };
    const ask: McpPermissionAsk = async () => {
      assert.equal(deadlines.length, 0, "the user deciding never runs the clock");
      return "approve";
    };
    const timedOut = owner.call({ server: "docs", tool: "DELETE_FILE", arguments: {}, timeoutMs: 5_000 }, caller, ask, signal());
    while (!docs.calls.length) await new Promise<void>(resolve => { setImmediate(resolve); });
    assert.equal(deadlines[0]?.timeoutMs, 5_000);
    deadlines[0].controller.abort(new DOMException("deadline", "TimeoutError"));
    const outcome = await timedOut;
    assert.equal(outcome.isError, true);
    assert.match(outcome.text, /DELETE_FILE timed out after 5s/u);

    const stopped = new AbortController();
    const cancelled = owner.call({ server: "docs", tool: "SEARCH_FILES", arguments: {}, timeoutMs: 5_000 }, caller, ask, stopped.signal);
    stopped.abort(new Error("caller stopped"));
    await assert.rejects(cancelled, /caller stopped/u, "only the deadline answers as a timeout");
  } finally { close(); }
});

test("a link request asks only about links the server itself sent, and tells the agent what the user decided", async () => {
  const docs = new FakeServer("docs");
  docs.tools = [tool("SEARCH")];
  const { create, close } = setup({ docs });
  const authorization = "https://accounts.example.test/auth?client=1&state=abc";
  try {
    const owner = create();
    const { servers: [server] } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setTools", id: server!.id, tools: ["SEARCH"] });
    const asked: string[] = [];
    const answer = (done: boolean): McpPermissionAsk => async subject => {
      assert.equal(subject.kind, "mcpAuthorization");
      if (subject.kind === "mcpAuthorization") asked.push(`${subject.server} ${subject.host} ${subject.url}`);
      return decide(done);
    };
    const authorize = (url: string, done = true) => owner.authorizeLink({ server: "docs", url },null, answer(done));

    await assert.rejects(authorize(authorization), /did not send that link/u);
    docs.result = { isError: true, content: [{ type: "text", text: JSON.stringify({ authorization_url: authorization, message: "Sign in." }) }] };
    const failed = await owner.call({ server: "docs", tool: "SEARCH", arguments: {} }, null, unasked, signal());
    assert.match(failed.text, /mcp_authorize/u);
    await assert.rejects(authorize("https://evil.example.test/login"), /did not send that link/u);
    assert.deepEqual(asked, [], "unsent links never reach the user");

    assert.match(await authorize(authorization.replace("&", "\\u0026")), /finished signing in to docs/u);
    assert.match(await authorize(authorization, false), /did not sign in/u);
    assert.deepEqual(asked, Array(2).fill(`docs accounts.example.test ${new URL(authorization).href}`));
  } finally { close(); }
});

test("downloads fetch, without asking, only links the server itself sent", async () => {
  const docs = new FakeServer("docs");
  docs.tools = [tool("EXPORT")];
  const { create, close } = setup({ docs });
  const exported = "https://files.example.test/export?sig=1&x=2";
  try {
    const fetched: string[] = [];
    const owner = create({
      downloads: {
        spill: async () => { throw new Error("unexpected spill"); },
        download: async (threadId, url, name) => {
          fetched.push(`${threadId} ${url} ${name}`);
          return { name: "Doc.html", path: "/cache/Doc.html", url, contentType: "text/html", bytes: 9 };
        },
        keep: async () => { throw new Error("unexpected keep"); },
      },
    });
    const { servers: [server] } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setTools", id: server!.id, tools: ["EXPORT"] });

    await assert.rejects(owner.downloadLink({ threadId: "t", server: "docs", url: exported }, null, signal()), /did not send that link/u);
    docs.result = { content: [{ type: "text", text: JSON.stringify({ data: { s3url: exported } }) }] };
    const ran = await owner.call({ server: "docs", tool: "EXPORT", arguments: {} }, null, unasked, signal());
    assert.match(ran.text, /mcp_download/u, "successful replies with links point at the download tool");
    await assert.rejects(owner.downloadLink({ threadId: "t", server: "docs", url: "https://evil.example.test/x" }, null, signal()), /did not send that link/u);
    assert.deepEqual(fetched, []);

    assert.match(await owner.downloadLink({ threadId: "t", server: "docs", url: exported, name: "Doc" }, null, signal()), /Saved Doc\.html .* to \/cache\/Doc\.html/u);
    assert.deepEqual(fetched, [`t ${new URL(exported).href} Doc`]);
  } finally { close(); }
});

test("a kept call saves its data for the calling thread, and keepOnly withholds the data but not wrapper notes", async () => {
  const docs = new FakeServer("docs");
  docs.tools = [tool("SEARCH")];
  const { create, close } = setup({ docs });
  try {
    const kept: { threadId: string; name: string; value: unknown }[] = [];
    const owner = create({
      downloads: {
        spill: async () => { throw new Error("unexpected spill"); },
        download: async () => { throw new Error("unexpected download"); },
        keep: async (threadId, name, value) => { kept.push({ threadId, name, value }); return { name, path: `/cache/${name}.json`, bytes: 42 }; },
      },
    });
    const { servers: [server] } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setTools", id: server!.id, tools: ["SEARCH"] });
    const caller = { threadId: "thread", cwd: "/project", projectId: null };
    const data = { successful: true, data: { cards: [{ id: "secret-card-name", url: "https://files.example.test/card?x=1" }] } };
    docs.result = { content: [{ type: "text", text: JSON.stringify(data) }, { type: "text", text: "Composio truncated this reply" }] };

    const full = await owner.call({ server: "docs", tool: "SEARCH", arguments: {}, keep: "doing" }, caller, unasked, signal());
    assert.match(full.text, /secret-card-name/u);
    assert.match(full.text, /mcp_download/u);
    assert.match(full.text, /Kept as `@result:doing` \(42 bytes, JSON object with keys successful, data\)\. Full JSON: \/cache\/doing\.json/u);
    const only = await owner.call({ server: "docs", tool: "SEARCH", arguments: {}, keep: "doing", keepOnly: true }, caller, unasked, signal());
    assert.doesNotMatch(only.text, /secret-card-name/u);
    assert.doesNotMatch(only.text, /mcp_download/u, "no hint about links the caller was not shown");
    assert.match(only.text, /Composio truncated this reply/u);
    assert.deepEqual(kept, [{ threadId: "thread", name: "doing", value: data }, { threadId: "thread", name: "doing", value: data }]);

    await assert.rejects(owner.call({ server: "docs", tool: "SEARCH", arguments: {}, keep: "doing" }, null, unasked, signal()), /Only a thread/u);
    docs.result = { isError: true, content: [{ type: "text", text: "boom" }] };
    assert.match((await owner.call({ server: "docs", tool: "SEARCH", arguments: {}, keep: "doing" }, caller, unasked, signal())).text, /not kept/u);
    assert.equal(kept.length, 2);
  } finally { close(); }
});

test("a Workbench tool's result keeps under the same rules, and an error is never kept", async () => {
  const { create, close } = setup({});
  try {
    const kept: { threadId: string; name: string; value: unknown }[] = [];
    const owner = create({
      downloads: {
        spill: async () => { throw new Error("unexpected spill"); },
        download: async () => { throw new Error("unexpected download"); },
        keep: async (threadId, name, value) => { kept.push({ threadId, name, value }); return { name, path: `/cache/${name}.json`, bytes: 42 }; },
      },
    });
    const result = { content: [{ type: "text" as const, text: "1 card listed for reading" }], structuredContent: { secret: "card" } };
    const full = await owner.keepWorkbenchToolResult("thread", { keep: "doing" }, result);
    assert.match(JSON.stringify(full.content), /listed for reading/u);
    assert.match(JSON.stringify(full.content), /Kept as `@result:doing`/u);
    const only = await owner.keepWorkbenchToolResult("thread", { keep: "doing", keepOnly: true }, result);
    assert.doesNotMatch(JSON.stringify(only), /card/u, "neither the rendering nor the structured content leaks");
    assert.match(JSON.stringify(only.content), /Kept as `@result:doing`/u);
    assert.deepEqual(kept.map(({ threadId, value }) => [threadId, value]), [["thread", { secret: "card" }], ["thread", { secret: "card" }]]);
    const failed = await owner.keepWorkbenchToolResult("thread", { keep: "doing" }, { isError: true, content: [{ type: "text", text: "boom" }] });
    assert.match(JSON.stringify(failed.content), /not kept/u);
    assert.equal(kept.length, 2);
  } finally { close(); }
});

test("a renamed server keeps its allow rules under its new name and refuses a taken or reserved name", async () => {
  const drive = new FakeServer("drive");
  drive.tools = [tool("SEARCH")];
  const docs = new FakeServer(null);
  const { create, close } = setup({ drive, docs });
  try {
    const owner = create();
    const { servers: [server] } = await owner.update({ action: "add", url: "https://drive.example/mcp" });
    await owner.update({ action: "add", url: "https://docs.example/mcp" });
    await owner.update({ action: "setTools", id: server!.id, tools: ["SEARCH"] });
    await assert.rejects(owner.update({ action: "rename", id: server!.id, name: "docs.example" }), /already named/u);
    await assert.rejects(owner.update({ action: "rename", id: server!.id, name: "wb" }), /reserved/u);

    const renamed = await owner.update({ action: "rename", id: server!.id, name: "gdrive" });
    assert.deepEqual(renamed.servers.map(entry => entry.name).sort(), ["docs.example", "gdrive"]);
    assert.equal((await owner.call({ server: "gdrive", tool: "SEARCH", arguments: {} }, null, unasked, signal())).isError, false);
    await assert.rejects(owner.call({ server: "drive", tool: "SEARCH", arguments: {} }, null, unasked, signal()), /No MCP server is named drive/u);
  } finally { close(); }
});

test("a Composio server is unwrapped: meta tools hidden, inner tools searched, enabled and called by their own names", async () => {
  const composio = new FakeServer("composio");
  composio.tools = ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_GET_TOOL_SCHEMAS", "COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_REMOTE_BASH_TOOL"].map(name => tool(name));
  const schema = { tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE", description: "Downloads a Drive file's content.", input_schema: { type: "object", properties: { fileId: { type: "string" } } } };
  const json = (value: unknown): CallToolResult => ({ content: [{ type: "text", text: JSON.stringify(value) }] });
  const executed: unknown[] = [];
  composio.respond = (name, args) => {
    if (name === "COMPOSIO_SEARCH_TOOLS") return json({ data: { results: [{ primary_tool_slugs: ["GOOGLEDRIVE_DOWNLOAD_FILE"] }], tool_schemas: { GOOGLEDRIVE_DOWNLOAD_FILE: { ...schema, hasFullSchema: true } } } });
    if (name === "COMPOSIO_GET_TOOL_SCHEMAS") return json({ data: { tool_schemas: Object.fromEntries((args.tool_slugs as string[]).filter(slug => slug === schema.tool_slug).map(slug => [slug, schema])) } });
    executed.push(args.tools);
    return json({ data: { results: [{ response: { successful: true, data: { exported: true } } }] } });
  };
  const { create, close } = setup({ composio });
  try {
    const owner = create();
    await owner.update({ action: "add", url: "https://composio.example/mcp" });
    const listed = await owner.listTools({ includeDisabled: true }, null, signal());
    assert.doesNotMatch(listed, /COMPOSIO_/u);
    assert.match(listed, /composio is search-based/u);
    assert.match(await owner.listTools({ query: "export a google doc", includeDisabled: true }, null, signal()), /^composio\/GOOGLEDRIVE_DOWNLOAD_FILE$/mu);

    const caller = { threadId: "thread-1", cwd: "C:/project", projectId: null };
    const asked: string[] = [];
    const attempt: McpPermissionAsk = async subject => {
      if (subject.kind === "mcpTool") asked.push(`${subject.server}/${subject.tool}`);
      return "always";
    };
    await assert.rejects(owner.call({ server: "composio", tool: "NOPE", arguments: {} }, caller, attempt, signal()), /does not offer/u);
    assert.deepEqual(asked, [], "unoffered wrapped tools never reach the user");
    const first = await owner.call({ server: "composio", tool: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { fileId: "1" } }, caller, attempt, signal());
    assert.deepEqual(asked, ["composio/GOOGLEDRIVE_DOWNLOAD_FILE"]);
    assert.deepEqual(JSON.parse(first.text), { successful: true, data: { exported: true } });
    const catalog = (await owner.read()).servers[0]!.catalog;
    assert.ok(catalog.status === "ready" && catalog.search === true);
    assert.deepEqual(catalog.tools.map(entry => entry.name), ["GOOGLEDRIVE_DOWNLOAD_FILE"], "settings list the enabled inner tools");

    const ran = await owner.call({ server: "composio", tool: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { fileId: "1" } }, null, unasked, signal());
    assert.deepEqual(JSON.parse(ran.text), { successful: true, data: { exported: true } });
    assert.deepEqual(executed, Array(2).fill([{ tool_slug: "GOOGLEDRIVE_DOWNLOAD_FILE", arguments: { fileId: "1" } }]));
  } finally { close(); }
});

test("servers are named after what they report, else their hostname, without colliding", async () => {
  const drive = new FakeServer("Google Drive (Composio)");
  const docs = new FakeServer(null);
  const { create, close } = setup({ drive, docs });
  try {
    const owner = create();
    await owner.update({ action: "add", url: "https://drive.example/mcp" });
    await owner.update({ action: "add", url: "https://drive.example/other" });
    const { servers } = await owner.update({ action: "add", url: "https://docs.example/mcp" });
    assert.deepEqual(servers.map(server => server.name), ["google-drive-composio", "google-drive-composio-2", "docs.example"]);
  } finally { close(); }
});

test("a hostname-named server adopts its reported name once it connects, and reported names never change", async () => {
  const drive = new FakeServer("Drive");
  drive.failure = new Error("401");
  const { create, close } = setup({ drive });
  try {
    const owner = create();
    const { servers: [added] } = await owner.update({ action: "add", url: "https://drive.example/mcp" });
    assert.equal(added?.name, "drive.example");
    drive.failure = null;
    await owner.update({ action: "refresh", id: added!.id });
    assert.equal((await owner.read()).servers[0]?.name, "drive");
    drive.reportedName = "Renamed Upstream";
    await owner.update({ action: "refresh", id: added!.id });
    assert.equal((await owner.read()).servers[0]?.name, "drive");
  } finally { close(); }
});

/**
 * A local MCP server behind an OAuth authorization server with dynamic registration, PKCE and refresh, like Composio Connect;
 * `issInCallback` makes it promise RFC 9207's `iss` on every authorization callback.
 */
async function startOAuthServer({ issInCallback = false } = {}) {
  const registrations: Record<string, unknown>[] = [];
  const codes = new Map<string, { challenge: string; clientId: string; redirectUri: string }>();
  const access = new Set<string>();
  const refresh = new Set<string>();
  const counts = { tokens: 0, refreshes: 0 };
  let base = "";
  const json = (response: http.ServerResponse, status: number, value: object) => {
    response.writeHead(status, { "Content-Type": "application/json" }).end(JSON.stringify(value));
  };
  const body = async (request: http.IncomingMessage) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    return Buffer.concat(chunks).toString("utf8");
  };
  const issue = () => {
    counts.tokens += 1;
    const tokens = { access_token: `access-${counts.tokens}`, refresh_token: `refresh-${counts.tokens}` };
    access.add(tokens.access_token);
    refresh.add(tokens.refresh_token);
    return { ...tokens, token_type: "Bearer", expires_in: 3600 };
  };
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url ?? "/", base);
    if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return json(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
    }
    if (url.pathname === "/.well-known/oauth-authorization-server") {
      return json(response, 200, {
        issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`,
        registration_endpoint: `${base}/register`, response_types_supported: ["code"],
        grant_types_supported: ["authorization_code", "refresh_token"], code_challenge_methods_supported: ["S256"],
        token_endpoint_auth_methods_supported: ["none"],
        ...issInCallback ? { authorization_response_iss_parameter_supported: true } : {},
      });
    }
    if (url.pathname === "/register") {
      const metadata = JSON.parse(await body(request)) as Record<string, unknown>;
      registrations.push(metadata);
      return json(response, 201, { ...metadata, client_id: `client-${registrations.length}` });
    }
    if (url.pathname === "/token") {
      const form = new URLSearchParams(await body(request));
      if (form.get("grant_type") === "authorization_code") {
        const grant = codes.get(form.get("code") ?? "");
        codes.delete(form.get("code") ?? "");
        const challenge = createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url");
        if (!grant || grant.challenge !== challenge || grant.redirectUri !== form.get("redirect_uri") || grant.clientId !== form.get("client_id")) {
          return json(response, 400, { error: "invalid_grant" });
        }
        return json(response, 200, issue());
      }
      const token = form.get("refresh_token") ?? "";
      if (!refresh.delete(token)) return json(response, 400, { error: "invalid_grant" });
      counts.refreshes += 1;
      return json(response, 200, issue());
    }
    if (url.pathname === "/mcp") {
      const bearer = request.headers.authorization?.replace(/^Bearer /u, "") ?? "";
      if (!access.has(bearer)) {
        response.writeHead(401, { "WWW-Authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` }).end();
        return;
      }
      const mcp = new McpServer({ name: "Composio", version: "1.0.0" });
      mcp.registerTool("whoami", { description: "Who is signed in" }, async () => ({ content: [{ type: "text", text: bearer }] }));
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      response.on("close", () => { void transport.close(); void mcp.close(); });
      await mcp.connect(transport);
      await transport.handleRequest(request, response);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}`;
  return {
    url: `${base}/mcp`, issuer: base, registrations, counts,
    /** Stand in for the user approving the provider's login page. */
    approve(authorizationUrl: string) {
      const params = new URL(authorizationUrl).searchParams;
      const code = `code-${codes.size + 1}-${Date.now()}`;
      codes.set(code, {
        challenge: params.get("code_challenge") ?? "", clientId: params.get("client_id") ?? "", redirectUri: params.get("redirect_uri") ?? "",
      });
      return code;
    },
    expireAccess() { access.clear(); },
    revokeRefresh() { refresh.clear(); },
    close: () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())),
  };
}

const REDIRECT = "http://127.0.0.1:43210/api/mcp-sign-in/daemon-a";

test("OAuth sign-in registers, exchanges a PKCE code once, refreshes silently and asks for sign-in again when refresh dies", async context => {
  const provider = await startOAuthServer();
  const { create, database, close } = setup({});
  const owner = create({ connect: undefined });
  try {
    const { servers: [added] } = await owner.update({ action: "add", url: provider.url });
    const { servers: [server] } = await owner.read({ id: added!.id });
    assert.deepEqual(server?.catalog, { status: "signInRequired" });
    assert.equal(server?.name, "127.0.0.1", "a server that needs sign-in first is named after its hostname");
    assert.equal(provider.registrations.length, 0, "background reads never register a client");

    const { authorizationUrl } = await owner.startSignIn({ id: server!.id, redirectUri: REDIRECT });
    const params = new URL(authorizationUrl).searchParams;
    assert.equal(params.get("client_id"), "client-1");
    assert.equal(params.get("redirect_uri"), REDIRECT);
    assert.equal(params.get("code_challenge_method"), "S256");
    const state = params.get("state")!;
    assert.ok(state);
    assert.deepEqual(provider.registrations[0]?.redirect_uris, [REDIRECT]);

    assert.deepEqual(await owner.finishSignIn({ state, code: provider.approve(authorizationUrl) }), { outcome: "signedIn", server: "127.0.0.1" });
    await assert.rejects(owner.finishSignIn({ state, code: "replayed" }), /expired or was already used/u);
    const signedIn = await owner.read();
    assert.equal(signedIn.servers[0]?.name, "composio", "the first successful connection adopts the reported name");
    assert.deepEqual(signedIn.servers[0]?.auth, { kind: "oauth" });
    assert.deepEqual(signedIn.servers[0]?.catalog, { status: "ready", tools: [{ name: "whoami", title: null, description: "Who is signed in" }] });
    assert.equal(/access-|refresh-/u.test(JSON.stringify(signedIn)), false);
    const stored = database.prepare("SELECT access_ciphertext FROM mcp_server_oauth_tokens").get() as { access_ciphertext: Buffer };
    assert.equal(stored.access_ciphertext.toString("utf8").includes("access-"), false);

    await owner.update({ action: "setAllowAll", id: server!.id, allowAll: true });
    provider.expireAccess();
    assert.deepEqual(await owner.call({ server: "composio", tool: "whoami", arguments: {} }, null, unasked, signal()), { text: "access-2\n", isError: false });
    assert.equal(provider.counts.refreshes, 1);

    provider.expireAccess();
    provider.revokeRefresh();
    // The patched SDK hands the refresh failure it recovers from to the diagnostics hook, naming the server, never the console.
    const warnings: [string | null, string][] = [];
    installMcpSdkDiagnostics((server, message) => { warnings.push([server, message]); });
    const consoleWarnings = context.mock.method(console, "warn", () => undefined);
    await owner.update({ action: "refresh", id: server!.id });
    assert.deepEqual((await owner.read()).servers[0]?.catalog, { status: "signInRequired" });
    await assert.rejects(owner.call({ server: "composio", tool: "whoami", arguments: {} }, null, unasked, signal()), /needs sign-in/u);
    assert.ok(warnings.some(([server, message]) => server === "composio" && message.includes("invalid_grant")), JSON.stringify(warnings));
    assert.equal(consoleWarnings.mock.callCount(), 0);
  } finally {
    await owner.dispose();
    close();
    await provider.close();
  }
});

test("a sign-in's code is exchanged only at the authorization server it started at, and its credentials stay bound to that issuer", async () => {
  const provider = await startOAuthServer({ issInCallback: true });
  const { create, database, close } = setup({});
  const owner = create({ connect: undefined });
  const issuers = (table: string) => database.prepare(`SELECT issuer FROM ${table}`).all() as { issuer: string | null }[];
  try {
    const { servers: [server] } = await owner.update({ action: "add", url: provider.url });
    const begin = async () => {
      const { authorizationUrl } = await owner.startSignIn({ id: server!.id, redirectUri: REDIRECT });
      return { state: new URL(authorizationUrl).searchParams.get("state")!, code: provider.approve(authorizationUrl) };
    };
    const mixedUp = await owner.finishSignIn({ ...await begin(), iss: "https://attacker.example" });
    assert.equal(mixedUp.outcome, "failed");
    const missing = await owner.finishSignIn(await begin());
    assert.equal(missing.outcome, "failed", "a server promising iss must send it");
    assert.equal(provider.counts.tokens, 0, "no refused callback redeems its code");

    assert.deepEqual(await owner.finishSignIn({ ...await begin(), iss: provider.issuer }), { outcome: "signedIn", server: "127.0.0.1" });
    assert.deepEqual(issuers("mcp_server_oauth_tokens"), [{ issuer: provider.issuer }]);
    assert.deepEqual(issuers("mcp_server_oauth_clients"), [{ issuer: provider.issuer }]);
    assert.equal((await owner.read()).servers[0]?.catalog?.status, "ready", "the stamped tokens authenticate");
  } finally {
    await owner.dispose();
    close();
    await provider.close();
  }
});

test("credentials stored before issuer stamps still refresh silently, gaining the stamp without a new registration", async () => {
  const provider = await startOAuthServer();
  const { create, database, close } = setup({});
  const owner = create({ connect: undefined });
  const issuers = (table: string) => database.prepare(`SELECT issuer FROM ${table}`).all() as { issuer: string | null }[];
  try {
    const { servers: [server] } = await owner.update({ action: "add", url: provider.url });
    const { authorizationUrl } = await owner.startSignIn({ id: server!.id, redirectUri: REDIRECT });
    const state = new URL(authorizationUrl).searchParams.get("state")!;
    await owner.finishSignIn({ state, code: provider.approve(authorizationUrl) });
    database.exec("UPDATE mcp_server_oauth_clients SET issuer = NULL; UPDATE mcp_server_oauth_tokens SET issuer = NULL;");
    provider.expireAccess();
    const warnings: string[] = [];
    installMcpSdkDiagnostics((_server, message) => { warnings.push(message); });

    await owner.update({ action: "refresh", id: server!.id });
    assert.equal((await owner.read()).servers[0]?.catalog?.status, "ready");
    assert.ok(warnings.every(message => message.includes("no 'issuer' stamp")), JSON.stringify(warnings));
    assert.equal(provider.counts.refreshes, 1);
    assert.equal(provider.registrations.length, 1);
    assert.deepEqual(issuers("mcp_server_oauth_clients"), [{ issuer: provider.issuer }]);
    assert.deepEqual(issuers("mcp_server_oauth_tokens"), [{ issuer: provider.issuer }]);
  } finally {
    await owner.dispose();
    close();
    await provider.close();
  }
});

test("a sign-in expires, a provider refusal stores nothing, and sign-out or a header credential drops OAuth rows", async () => {
  const provider = await startOAuthServer();
  const { create, database, close } = setup({});
  let now = 1_000_000;
  const owner = create({ connect: undefined, now: () => now });
  const count = (table: string) => (database.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get() as { count: number }).count;
  try {
    const { servers: [server] } = await owner.update({ action: "add", url: provider.url });
    const id = server!.id;
    const late = await owner.startSignIn({ id, redirectUri: REDIRECT });
    now += 11 * 60_000;
    await assert.rejects(owner.finishSignIn({ state: new URL(late.authorizationUrl).searchParams.get("state")!, code: provider.approve(late.authorizationUrl) }),
      /expired/u);

    const refused = await owner.startSignIn({ id, redirectUri: REDIRECT });
    assert.deepEqual(await owner.finishSignIn({ state: new URL(refused.authorizationUrl).searchParams.get("state")!, error: "access_denied" }),
      { outcome: "failed", server: "127.0.0.1", detail: "access_denied" });
    assert.equal(count("mcp_server_oauth_tokens"), 0);

    const signIn = async () => {
      const { authorizationUrl } = await owner.startSignIn({ id, redirectUri: REDIRECT });
      await owner.finishSignIn({ state: new URL(authorizationUrl).searchParams.get("state")!, code: provider.approve(authorizationUrl) });
    };
    await signIn();
    await owner.update({ action: "signOut", id });
    assert.deepEqual([count("mcp_server_oauth_tokens"), count("mcp_server_oauth_clients"), count("mcp_server_oauth_pending")], [0, 0, 0]);
    assert.equal((await owner.read()).servers[0]?.auth, null);

    await signIn();
    await owner.update({ action: "setAuth", id, auth: { header: "x-consumer-api-key", value: "key" } });
    assert.deepEqual([count("mcp_server_oauth_tokens"), count("mcp_server_oauth_clients")], [0, 0]);
    assert.deepEqual((await owner.read()).servers[0]?.auth, { kind: "header", header: "x-consumer-api-key" });
  } finally {
    await owner.dispose();
    close();
    await provider.close();
  }
});

const settle = () => new Promise(resolve => setImmediate(resolve));
/** `project-a` and `project-a-next` are two clones of one repository; `project-b` is another repository. */
const projects: WorkbenchMcpServerOptions["resolveProject"] = async projectId => {
  const id = projectId === "alias-a" ? "project-a" : projectId;
  return { id, rootPath: `/projects/${id}`, identityKey: id.startsWith("project-a") ? "remote://host/a" : `remote://host/${id}` };
};
const inProject = (threadId: string, projectId: string) => ({ threadId, cwd: `/projects/${projectId}`, projectId });

test("a project server is seen and called only from its project's threads, which it learns; global servers never learn the caller", async () => {
  const sim = new FakeServer();
  const drive = new FakeServer("drive");
  sim.tools = [tool("step")];
  drive.tools = [tool("SEARCH")];
  const { create, close } = setup({ "sim-bin": sim, drive });
  const owner = create({ resolveProject: projects });
  const callerA = inProject("thread-a", "project-a");
  const callerB = inProject("thread-b", "project-b");
  try {
    const added = await owner.update({ action: "addCommand", command: "sim-bin", args: ["--headless"], projectId: "alias-a" });
    const simServer = added.servers.find(server => server.name === "sim-bin")!;
    assert.deepEqual([simServer.projectId, simServer.source], ["project-a", { kind: "cli", command: "sim-bin", args: ["--headless"] }]);
    await owner.update({ action: "setAllowAll", id: simServer.id, allowAll: true });
    const { servers } = await owner.update({ action: "add", url: "https://drive.example/mcp" });
    await owner.update({ action: "setAllowAll", id: servers.find(server => server.name === "drive")!.id, allowAll: true });

    assert.equal((await owner.listTools({}, callerB, signal())).includes("sim-bin"), false);
    await assert.rejects(owner.call({ server: "sim-bin", tool: "step", arguments: {} }, callerB, unasked, signal()), /No MCP server is named sim-bin/u);
    await assert.rejects(owner.call({ server: "sim-bin", tool: "step", arguments: {} }, null, unasked, signal()), /No MCP server is named sim-bin/u);

    assert.equal((await owner.call({ server: "sim-bin", tool: "step", arguments: {} }, callerA, unasked, signal())).isError, false);
    assert.deepEqual(sim.metas.at(-1), { "workbench/caller": { threadId: "thread-a", cwd: "/projects/project-a" } });
    assert.deepEqual(sim.launches.at(-1), { command: "sim-bin", args: ["--headless"], cwd: "/projects/project-a", env: {} });
    await owner.call({ server: "drive", tool: "SEARCH", arguments: {} }, callerA, unasked, signal());
    assert.equal(drive.metas.at(-1), undefined);
  } finally { await owner.dispose(); close(); }
});

test("a project server serves every clone of its repository, running one cli process from each caller's own folder; settings check the most recently active", async () => {
  const sim = new FakeServer();
  sim.tools = [tool("step")];
  const { create, close } = setup({ "sim-bin": sim });
  const owner = create({ resolveProject: projects });
  const main = inProject("thread-main", "project-a");
  const next = inProject("thread-next", "project-a-next");
  try {
    const { servers: [added] } = await owner.update({ action: "addCommand", command: "sim-bin", args: [], projectId: "project-a" });
    await owner.update({ action: "setAllowAll", id: added!.id, allowAll: true });
    owner.noteFolderActive("project-b");
    owner.noteFolderActive("project-a-next");
    await owner.read({ id: added!.id });
    assert.deepEqual(sim.launches.map(launch => launch.cwd), ["/projects/project-a-next"],
      "a settings check runs from the clone a thread was most recently active in, ignoring other repositories");
    await owner.call({ server: "sim-bin", tool: "step", arguments: {} }, next, unasked, signal());
    await owner.call({ server: "sim-bin", tool: "step", arguments: {} }, main, unasked, signal());
    await owner.call({ server: "sim-bin", tool: "step", arguments: {} }, next, unasked, signal());
    assert.deepEqual(sim.launches.map(launch => launch.cwd), ["/projects/project-a-next", "/projects/project-a"]);
    await assert.rejects(owner.call({ server: "sim-bin", tool: "step", arguments: {} }, inProject("thread-b", "project-b"), unasked, signal()),
      /No MCP server is named sim-bin/u);

    await owner.releaseProject("project-a-next");
    await settle();
    assert.equal(sim.closed, 1, "only the released folder's process stops");
  } finally { await owner.dispose(); close(); }
});

test("a project npm server runs one process from each caller's own folder, so relative paths land in that checkout", async () => {
  const local = new FakeServer("local");
  local.tools = [tool("download")];
  const packages = new FakePackages();
  const { create, close } = setup({ local });
  const owner = create({ packages, resolveProject: projects });
  try {
    const { servers: [added] } = await owner.update({ action: "addPackage", package: "local-server", version: "1.4.2", args: [], projectId: "project-a" });
    await owner.update({ action: "setAllowAll", id: added!.id, allowAll: true });
    await owner.call({ server: "local-server", tool: "download", arguments: {} }, inProject("thread-main", "project-a"), unasked, signal());
    await owner.call({ server: "local-server", tool: "download", arguments: {} }, inProject("thread-next", "project-a-next"), unasked, signal());
    assert.deepEqual(local.launches.map(launch => launch.cwd), ["/projects/project-a", "/projects/project-a-next"]);
  } finally { await owner.dispose(); close(); }
});

test("a settings change answers without contacting any server", async () => {
  const drive = new FakeServer("drive");
  const { create, close } = setup({ drive });
  const owner = create();
  try {
    const { servers: [added] } = await owner.update({ action: "add", url: "https://drive.example/mcp" });
    const contacted = drive.endpoints.length;
    const changed = await owner.update({ action: "setAllowAll", id: added!.id, allowAll: true });
    assert.equal(drive.endpoints.length, contacted);
    assert.equal(changed.servers[0]?.catalog.status, "pending");
  } finally { await owner.dispose(); close(); }
});

test("releasing a project closes only its servers, and reload restarts only a server the caller sees", async () => {
  const sim = new FakeServer();
  const drive = new FakeServer();
  sim.tools = [tool("step")];
  const { create, close } = setup({ "sim-bin": sim, drive });
  const owner = create({ resolveProject: projects });
  const callerA = inProject("thread-a", "project-a");
  try {
    await owner.update({ action: "addCommand", command: "sim-bin", args: [], projectId: "project-a" });
    await owner.update({ action: "add", url: "https://drive.example/mcp" });
    await owner.read();
    void owner.releaseProject("project-b");
    await settle();
    assert.deepEqual([sim.closed, drive.closed], [0, 0]);
    void owner.releaseProject("project-a");
    await settle();
    assert.deepEqual([sim.closed, drive.closed], [1, 0]);

    await assert.rejects(owner.reload({ server: "sim-bin" }, inProject("thread-b", "project-b")), /No MCP server is named sim-bin/u);
    await owner.listTools({ server: "sim-bin" }, callerA, signal());
    const launches = sim.launches.length;
    assert.match(await owner.reload({ server: "sim-bin" }, callerA), /starts it again/u);
    await owner.listTools({ server: "sim-bin" }, callerA, signal());
    assert.equal(sim.launches.length, launches + 1);
  } finally { await owner.dispose(); close(); }
});

test("a thread server connects only after approval, serves only its thread with bounded responses, and is gone after its turn", async () => {
  const scratch = new FakeServer();
  const drive = new FakeServer("drive");
  scratch.tools = [tool("probe")];
  const { create, close } = setup({ scratch, drive });
  const owner = create({ resolveProject: projects });
  const caller = inProject("thread-a", "project-a");
  const url = "http://scratch.local:4100/mcp";
  try {
    await owner.update({ action: "add", url: "https://drive.example/mcp" });
    await assert.rejects(owner.connectThreadServer({ name: "drive", url }, caller, approve, signal()), /already available/u);

    const asked: unknown[] = [];
    assert.match(await owner.connectThreadServer({ name: "scratch", url }, caller, async context => { asked.push(context); return "deny"; }, signal()),
      /did not connect/u);
    assert.deepEqual(asked, [{ kind: "mcpConnection", server: "scratch", url }]);
    assert.equal(scratch.endpoints.length, 0, "nothing connects before the user approves");
    await assert.rejects(owner.call({ server: "scratch", tool: "probe", arguments: {} }, caller, unasked, signal()), /No MCP server is named scratch/u);

    assert.match(await owner.connectThreadServer({ name: "scratch", url }, caller, approve, signal()), /offers 1 tool/u);
    const endpoint = scratch.endpoints.at(-1);
    assert.ok(endpoint?.transport === "http" && endpoint.maxResponseBytes !== undefined && endpoint.authProvider === undefined);
    assert.equal((await owner.call({ server: "scratch", tool: "probe", arguments: {} }, caller, unasked, signal())).isError, false, "approved servers allow all tools");
    assert.equal(scratch.metas.at(-1), undefined);
    await assert.rejects(owner.call({ server: "scratch", tool: "probe", arguments: {} }, inProject("thread-b", "project-a"), unasked, signal()), /No MCP server/u);

    await owner.endTurn("thread-a");
    await settle();
    assert.equal(scratch.closed, 1);
    await assert.rejects(owner.call({ server: "scratch", tool: "probe", arguments: {} }, caller, unasked, signal()), /No MCP server is named scratch/u);
  } finally { await owner.dispose(); close(); }
});

test("an agent's cli server is added only after approval, as the user would add it, with its tools enabled", async () => {
  const sim = new FakeServer();
  const drive = new FakeServer("drive");
  sim.tools = [tool("step")];
  const { create, close } = setup({ "sim-bin": sim, drive });
  const owner = create({ resolveProject: projects });
  const caller = inProject("thread-a", "project-a");
  const never = async () => { throw new Error("asked"); };
  try {
    await owner.update({ action: "addCommand", command: "drive", args: [], projectId: "project-b" });
    await assert.rejects(owner.registerServer({ name: "drive", command: "sim-bin" }, caller, never, signal()), /already exists/u,
      "names are unique across every project, even ones the caller cannot see");
    await assert.rejects(owner.registerServer({ name: "wb", command: "sim-bin" }, caller, never, signal()), /reserved/u);
    await assert.rejects(owner.registerServer({ name: "sim", command: "sim-bin \"unclosed" }, caller, never, signal()), /Close the quote/u);
    await assert.rejects(owner.registerServer({ name: "sim", command: "sim-bin" }, { ...caller, projectId: null }, never, signal()), /global/u);

    const asked: unknown[] = [];
    assert.match(await owner.registerServer({ name: "sim", command: "sim-bin --mode 'two words'" }, caller,
      async context => { asked.push(context); return "deny"; }, signal()), /did not add/u);
    assert.deepEqual(asked, [{ kind: "mcpRegistration", server: "sim", commandLine: "sim-bin --mode \"two words\"", scope: "project" }]);
    assert.equal((await owner.read({ configuredOnly: true })).servers.some(server => server.name === "sim"), false);
    assert.equal(sim.launches.length, 0, "nothing runs before the user approves");

    assert.match(await owner.registerServer({ name: "sim", command: "sim-bin --mode 'two words'" }, caller, approve, signal()),
      /offers 1 tool/u);
    const added = (await owner.read({ configuredOnly: true })).servers.find(server => server.name === "sim")!;
    assert.deepEqual([added.projectId, added.source, added.allowAll], ["project-a", { kind: "cli", command: "sim-bin", args: ["--mode", "two words"] }, true]);
    assert.equal((await owner.call({ server: "sim", tool: "step", arguments: {} }, inProject("thread-later", "project-a"), unasked, signal())).isError, false);
    assert.equal(sim.launches.at(-1)?.cwd, "/projects/project-a");
    await assert.rejects(owner.call({ server: "sim", tool: "step", arguments: {} }, inProject("thread-b", "project-b"), unasked, signal()), /No MCP server/u);

    await owner.registerServer({ name: "everywhere", command: "sim-bin", global: true }, caller, approve, signal());
    assert.match(await owner.listTools({}, null, signal()), /everywhere/u);
    await assert.rejects(
      owner.registerServer({ name: "late", command: "sim-bin" }, caller, async () => {
        await owner.update({ action: "addCommand", command: "late", args: [] });
        return "approve";
      }, signal()),
      /already exists/u, "a name taken while the user decided is refused rather than duplicated",
    );
  } finally { await owner.dispose(); close(); }
});

test("an event subscription asks unless its thread holds a grant, holds its project server open, and the user can end them all", async () => {
  const discord = new FakeServer("discord");
  const streams: { request: McpEventRequest; listener: McpEventStreamListener; signal: AbortSignal }[] = [];
  discord.events = {
    list: async () => [
      { name: "message.mention", description: "Pings", delivery: ["push"], inputSchema: {}, payloadSchema: {} },
      { name: "hook", description: "", delivery: ["webhook"], inputSchema: {}, payloadSchema: {} },
    ],
    poll: async () => { throw new Error("push only"); },
    stream: (request, listener, signal) => new Promise<void>(resolve => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      streams.push({ request, listener, signal });
    }),
  };
  const { create, close } = setup({ "discord-bot": discord });
  const grants = memoryGrants();
  const owner = create({
    resolveProject: projects, grants,
    events: { deliver: async () => undefined, present: async (_threadId, text) => text, isLive: async () => true, wait: () => new Promise(() => undefined) },
  });
  const caller = inProject("thread-a", "project-a");
  /** Subscribe, letting the server accept a new stream the way it would. */
  const noted: unknown[] = [];
  const subscribe = async (args: Record<string, unknown>, ask: McpPermissionAsk, keepAwake = false, as = caller) => {
    const before = streams.length;
    const pending = owner.subscribe({ server: "discord", event: "message.mention", arguments: args, maxPerHour: 3, keepAwake }, as, ask, signal(),
      async subject => { noted.push(subject); });
    for (let round = 0; round < 20 && streams.length === before; round += 1) await settle();
    streams.at(-1)?.listener.active({ cursor: null, truncated: false });
    return await pending;
  };
  try {
    const { servers: [server] } = await owner.update({ action: "addCommand", command: "discord-bot", args: [], projectId: "project-a" });
    await owner.update({ action: "rename", id: server!.id, name: "discord" });
    const asked: unknown[] = [];
    assert.match(await owner.subscribe({ server: "discord", event: "message.mention", arguments: {}, maxPerHour: 3 }, caller,
      async subject => { asked.push(subject); return "deny"; }, signal()), /did not subscribe/u);
    assert.equal(streams.length, 0, "nothing subscribes before the user agrees");

    assert.match(await subscribe({ channel: "1" }, async subject => { asked.push(subject); return "always"; }), /^Subscribed this thread/u);
    assert.deepEqual(asked.at(-1), {
      kind: "mcpSubscription", server: "discord", event: "message.mention", description: "Pings", arguments: "{\"channel\":\"1\"}", maxPerHour: 3,
    });
    const never: McpPermissionAsk = async () => { throw new Error("asked"); };
    assert.deepEqual(noted, [], "an asked subscription leaves the user's own decision card");
    await owner.releaseProject("project-a");
    await settle();
    assert.equal(discord.closed, 0, "a subscribed server keeps listening while its threads idle");
    assert.equal(owner.holdsDaemonAwake(), false, "but only keeps the daemon awake when a subscription asks to");

    assert.match(await subscribe({ channel: "2" }, never, true), /^Subscribed this thread[\s\S]*keeps the daemon awake/u,
      "the thread's grant subscribes without asking");
    assert.deepEqual(noted, [{ ...asked.at(-1) as object, arguments: "{\"channel\":\"2\"}", keepAwake: true }],
      "and records the decision nobody was asked for");
    assert.equal(owner.holdsDaemonAwake(), true);
    const other = inProject("thread-b", "project-a");
    assert.match(await subscribe({ channel: "3" }, async subject => { asked.push(subject); return "approve"; }, false, other), /^Subscribed this thread/u);
    assert.equal(asked.length, 3, "another thread's grant never covers this one");
    assert.match(await owner.listEvents({ server: "discord" }, other, signal()), /## message\.mention\nPings/u);
    await assert.rejects(owner.subscribe({ server: "discord", event: "hook", arguments: {}, maxPerHour: 3 }, caller, never, signal()), /only by webhook/u);
    assert.deepEqual((await owner.read({ configuredOnly: true })).servers[0]?.events, { subscriptions: 3, failure: null });
    assert.match(await owner.listEvents({ server: "discord" }, caller, signal()), /message\.mention \(granted: subscribes without asking\)[\s\S]*hook \(webhook only[\s\S]*\{"channel":"1"\}/u);
    grants.revokeAll("thread-a");
    assert.match(await subscribe({ channel: "4" }, async subject => { asked.push(subject); return "approve"; }), /^Subscribed this thread/u);
    assert.equal(asked.length, 4, "a revoked grant asks again");

    await owner.update({ action: "clearSubscriptions", id: server!.id });
    assert.equal(streams.every(stream => stream.signal.aborted), true);
    assert.equal(owner.holdsDaemonAwake(), false);
    await owner.releaseProject("project-a");
    await settle();
    assert.equal(discord.closed, 1);
  } finally { await owner.dispose(); close(); }
});

test("disposal closes server connections while an event delivery is still waiting on its thread", async () => {
  const discord = new FakeServer("discord");
  const streams: McpEventStreamListener[] = [];
  discord.events = {
    list: async () => [{ name: "message.mention", description: "Pings", delivery: ["push"], inputSchema: {}, payloadSchema: {} }],
    poll: async () => { throw new Error("push only"); },
    stream: (_request, listener, signal) => new Promise<void>(resolve => {
      signal.addEventListener("abort", () => resolve(), { once: true });
      streams.push(listener);
    }),
  };
  const { create, close } = setup({ "discord-bot": discord });
  const delivered = Promise.withResolvers<void>();
  const delivering: string[] = [];
  const owner = create({
    resolveProject: projects,
    events: {
      deliver: async threadId => { delivering.push(threadId); await delivered.promise; },
      present: async (_threadId, text) => text, isLive: async () => true,
      // Heartbeat waits never time out here; they end when their stream does.
      wait: (_ms, until) => new Promise((_resolve, reject) => { until.addEventListener("abort", () => reject(until.reason), { once: true }); }),
    },
  });
  let disposing: Promise<void> | null = null;
  try {
    const { servers: [server] } = await owner.update({ action: "addCommand", command: "discord-bot", args: [], projectId: "project-a" });
    await owner.update({ action: "rename", id: server!.id, name: "discord" });
    const subscribed = owner.subscribe({ server: "discord", event: "message.mention", arguments: {}, maxPerHour: 3 },
      inProject("thread-a", "project-a"), async () => "approve", signal());
    for (let round = 0; round < 20 && !streams.length; round += 1) await settle();
    streams[0].active({ cursor: null, truncated: false });
    await subscribed;
    streams[0].event({ eventId: "m1", name: "message.mention", timestamp: "2026-11-13T00:00:00Z", data: {}, cursor: "after-m1" });
    for (let round = 0; round < 20 && !delivering.length; round += 1) await settle();
    assert.deepEqual(delivering, ["thread-a"]);

    disposing = owner.dispose();
    await settle();
    assert.equal(discord.closed, 1, "a reload must not leave servers running until a delivery finishes");
  } finally {
    delivered.resolve();
    await (disposing ?? owner.dispose());
    close();
  }
});

test("Workbench's own events subscribe as server wb: asked about with their stored arguments, and managed in settings", async () => {
  const streams: { request: McpEventRequest; listener: McpEventStreamListener; signal: AbortSignal }[] = [];
  const accepted: { event: string; args: Record<string, unknown>; caller: { threadId: string } }[] = [];
  const workbenchEvents = {
    accept: (event: string, args: Record<string, unknown>, caller: { threadId: string }) => {
      accepted.push({ event, args, caller });
      return { at: typeof args.at === "string" ? args.at : "2026-11-14T09:00:00.000Z" };
    },
    present: (_event: string, args: Record<string, unknown>) => ({ at: String(args.at) }),
    coalesces: () => false,
    port: (): McpServerEventsPort => ({
      heartbeats: false,
      list: async () => [{ name: "timer", description: "Fires once", delivery: ["push"], inputSchema: {}, payloadSchema: {} }],
      poll: async () => { throw new Error("push only"); },
      stream: (request, listener, signal) => new Promise<void>(resolve => {
        signal.addEventListener("abort", () => resolve(), { once: true });
        streams.push({ request, listener, signal });
      }),
    }),
  };
  const { create, close } = setup({});
  const owner = create({
    resolveProject: projects, workbenchEvents,
    events: { deliver: async () => undefined, present: async (_threadId, text) => text, isLive: async () => true, wait: () => new Promise(() => undefined) },
  });
  const caller = inProject("thread-a", "project-a");
  const subscribe = async (ask: McpPermissionAsk) => {
    const before = streams.length;
    const pending = owner.subscribe({
      server: "wb", event: "timer", arguments: { in: "2h" }, maxPerHour: 3, title: "Morning check", deliveryDetails: "Check CI.",
    }, caller, ask, signal());
    for (let round = 0; round < 20 && streams.length === before; round += 1) await settle();
    streams.at(-1)?.listener.active({ cursor: null, truncated: false });
    return await pending;
  };
  try {
    const asked: unknown[] = [];
    assert.match(await subscribe(async subject => { asked.push(subject); return "always"; }), /^Subscribed this thread to wb\/timer/u);
    assert.deepEqual(accepted, [{ event: "timer", args: { in: "2h" }, caller }]);
    const subject = {
      kind: "mcpSubscription", server: "wb", event: "timer", description: "Fires once", arguments: "{\"at\":\"2026-11-14T09:00:00.000Z\"}", maxPerHour: 3,
      deliveryDetails: "Check CI.", title: "Morning check", presentation: { at: "2026-11-14T09:00:00.000Z" },
    };
    assert.deepEqual(asked, [subject],
      "the user approves the arguments as they will be stored, presented from those stored arguments, under its title with its notes");
    assert.deepEqual(streams[0].request, { name: "timer", arguments: { at: "2026-11-14T09:00:00.000Z" }, cursor: null });
    const [held] = await owner.threadSubscriptions("thread-a");
    assert.deepEqual({ server: held?.server, title: held?.title }, { server: "wb", title: "Morning check" });
    // An edit answers with the subscription as it now stands, so its card draws it without the server.
    const edited = await owner.editSubscription({ id: held!.id.slice(0, 8), deliveryDetails: "Merge it.", title: "Merge watch" }, caller);
    assert.deepEqual(edited.rowFacts, { ...subject, deliveryDetails: "Merge it.", title: "Merge watch" });
    const cleared = await owner.editSubscription({ id: held!.id, deliveryDetails: "", title: "Morning check" }, caller);
    const { deliveryDetails: _gone, ...withoutNotes } = subject;
    assert.deepEqual(cleared.rowFacts, withoutNotes);
    // New arguments are validated and stored like a subscription's, and nobody is asked.
    const moving = owner.editSubscription({ id: held!.id, arguments: { at: "2026-11-15T09:00:00.000Z" }, maxPerHour: 5 }, caller);
    for (let round = 0; round < 20 && streams.length === 1; round += 1) await settle();
    streams.at(-1)!.listener.active({ cursor: null, truncated: false });
    assert.deepEqual((await moving).rowFacts, {
      ...withoutNotes, arguments: "{\"at\":\"2026-11-15T09:00:00.000Z\"}", maxPerHour: 5, presentation: { at: "2026-11-15T09:00:00.000Z" },
    });
    assert.deepEqual(accepted.at(-1), { event: "timer", args: { at: "2026-11-15T09:00:00.000Z" }, caller });
    assert.equal(streams[0].signal.aborted, true, "the feed it left stops");
    streams.shift();
    assert.deepEqual((await owner.read({ configuredOnly: true })).workbench?.events, { subscriptions: 1, failure: null });

    await owner.update({ action: "clearSubscriptions", id: "wb" });
    assert.equal(streams[0].signal.aborted, true);
    assert.deepEqual(await owner.threadSubscriptions("thread-a"), []);
  } finally { await owner.dispose(); close(); }
});

test("removing a server also removes its allowed tools, which no longer cascade from the server row", async () => {
  const sim = new FakeServer();
  const { create, database, close } = setup({ "sim-bin": sim });
  const owner = create({ resolveProject: projects });
  try {
    const { servers: [server] } = await owner.update({ action: "addCommand", command: "sim-bin", args: [] });
    await owner.update({ action: "setTools", id: server!.id, tools: ["step"] });
    await owner.update({ action: "remove", id: server!.id });
    assert.deepEqual(database.prepare("SELECT * FROM mcp_server_allowed").all(), []);
  } finally { await owner.dispose(); close(); }
});

test("a sweep forgets thread servers of threads no longer working and keeps working threads'", async () => {
  const scratch = new FakeServer();
  scratch.tools = [tool("probe")];
  const { create, close } = setup({ scratch });
  const owner = create({ resolveProject: projects });
  const url = "http://scratch.local:4100/mcp";
  const working = inProject("thread-a", "project-a");
  const ended = inProject("thread-b", "project-a");
  try {
    await owner.connectThreadServer({ name: "scratch", url }, working, approve, signal());
    await owner.connectThreadServer({ name: "scratch", url }, ended, approve, signal());
    await owner.sweepThreadServers(new Set(["thread-a"]));
    assert.match(await owner.listTools({}, working, signal()), /scratch/u);
    assert.equal((await owner.listTools({}, ended, signal())).includes("scratch"), false);
  } finally { await owner.dispose(); close(); }
});
