/*
 * Exports:
 * - mcpServers: daemon-configured external MCP servers, their transport and standing allow-all flag.
 * - mcpServerHttp: the URL of each streamable-HTTP server.
 * - mcpServerPackages: the Workbench-installed npm package and pinned version of each npm server.
 * - mcpServerCommands: the program each cli server runs.
 * - mcpServerLaunchArgs/mcpServerLaunchEnv: ordered arguments and sealed environment variables of each stdio (npm or cli) server.
 * - mcpServerProjects: the daemon project a project-scoped server belongs to.
 * - mcpThreadServers: server URLs agents connected for their current turn, with the user's approval.
 * - mcpServerAllowed: individually allowed tools per server (including `wb`).
 * - mcpEventSubscriptions/mcpEventFeeds/mcpEventReceipts: threads' standing event subscriptions with their wake filters, delivery
 *   details and pause state, each upstream feed's cursor, and received events from storage until delivery (kept a day after for dedupe).
 * - mcpEventNotices: subscriptions the user removed, paused or resumed and events filters let threads sleep through, until their
 *   thread's next input.
 * - mcpServerAuth: optional per-server credential header, sealed per device and user.
 * - mcpServerOAuthClients/mcpServerOAuthTokens/mcpServerOAuthPending: OAuth sign-in registration and sealed tokens, each bound to its
 *   issuing authorization server, and started sign-ins awaiting their callback with the discovery they started against.
 * - mcpDownloads: files a thread owns until it settles, by kind: downloads, kept results, spilled output, attached uploads.
 * - mcpServerSchemaHistory: MCP server settings and download schema.
 */
import {
  blob, booleanInteger, check, defineTable, enumText, evolveTable, integer, literal, primaryKey, sql, text, unique,
  type SelectRow, type SqlFragment, type TableDefinition,
} from "workbench-shared/database/schema/schema-definition";
import {
  addColumns, createTable, defineSubsystemHistory, defineTableHistory, rebuildTable, retireTableHistory, sqlData, tableVersion,
} from "workbench-shared/database/schema/schema-history";
import releases from "workbench-shared/workbench/database/schema/releases";

const servers = defineTable("mcp_servers", {
  id: text().primaryKey(),
  name: text().notNull().unique(),
  url: text().notNull(),
  allow_all: booleanInteger().notNull(),
  created_at: integer().notNull().nonNegative(),
});

const tools = defineTable("mcp_server_tools", {
  server_id: text().notNull().references(servers.name, "id", { onDelete: "CASCADE" }),
  tool_name: text().notNull(),
}, table => ({ constraints: [primaryKey([table.server_id, table.tool_name])] }));

const auth = defineTable("mcp_server_auth", {
  server_id: text().primaryKey().references(servers.name, "id", { onDelete: "CASCADE" }),
  header_name: text().notNull(),
  nonce: blob().notNull(),
  ciphertext: blob().notNull(),
  updated_at: integer().notNull().nonNegative(),
});

const serversV2 = evolveTable(servers, { drop: ["url"], add: { transport: enumText("http", "npm").notNull() } });

const http = defineTable("mcp_server_http", {
  server_id: text().primaryKey().references(servers.name, "id", { onDelete: "CASCADE" }),
  url: text().notNull(),
});

/** A stdio server Workbench installs from npm under its data root; `version` is the requested one until the first install pins it. */
const packages = defineTable("mcp_server_packages", {
  server_id: text().primaryKey().references(servers.name, "id", { onDelete: "CASCADE" }),
  package: text().notNull(),
  version: text().notNull(),
});

const packageArgs = defineTable("mcp_server_package_args", {
  server_id: text().notNull().references(packages.name, "server_id", { onDelete: "CASCADE" }),
  position: integer().notNull().nonNegative(),
  value: text().notNull(),
}, table => ({ constraints: [primaryKey([table.server_id, table.position])] }));

/** One environment variable of a stdio server's process, sealed like the header credential. */
const packageEnv = defineTable("mcp_server_package_env", {
  server_id: text().notNull().references(packages.name, "server_id", { onDelete: "CASCADE" }),
  name: text().notNull(),
  nonce: blob().notNull(),
  ciphertext: blob().notNull(),
  updated_at: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.server_id, table.name])] }));

const serversV3 = evolveTable(serversV2, { drop: ["transport"], add: { transport: enumText("http", "npm", "cli").notNull() } });

/** The program a cli server runs; its arguments and environment live in the shared launch tables. */
const commands = defineTable("mcp_server_commands", {
  server_id: text().primaryKey().references(servers.name, "id", { onDelete: "CASCADE" }),
  command: text().notNull(),
});

/** Ordered arguments of a stdio (npm or cli) server's process. */
const launchArgs = defineTable("mcp_server_launch_args", {
  server_id: text().notNull().references(servers.name, "id", { onDelete: "CASCADE" }),
  position: integer().notNull().nonNegative(),
  value: text().notNull(),
}, table => ({ constraints: [primaryKey([table.server_id, table.position])] }));

/** One sealed environment variable of a stdio (npm or cli) server's process. */
const launchEnv = defineTable("mcp_server_launch_env", {
  server_id: text().notNull().references(servers.name, "id", { onDelete: "CASCADE" }),
  name: text().notNull(),
  nonce: blob().notNull(),
  ciphertext: blob().notNull(),
  updated_at: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.server_id, table.name])] }));

/** The one daemon project whose threads see a project-scoped server; servers without a row serve every project. */
const projects = defineTable("mcp_server_projects", {
  server_id: text().primaryKey().references(servers.name, "id", { onDelete: "CASCADE" }),
  project_id: text().notNull(),
});

/** An MCP server URL a thread's agent connected with the user's approval; removed when that thread's turn ends. */
const threadServers = defineTable("mcp_thread_servers", {
  thread_id: text().notNull(),
  name: text().notNull(),
  url: text().notNull(),
  created_at: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.thread_id, table.name])] }));

const serverHistory = defineTableHistory({
  current: serversV3,
  versions: [
    tableVersion({ schemaVersion: releases.mcpServers.version, table: servers, migration: createTable(servers) }),
    tableVersion({
      schemaVersion: releases.mcpServerPackages.version,
      table: serversV2,
      migration: [
        sqlData(["INSERT INTO mcp_server_http (server_id, url) SELECT id, url FROM mcp_servers"]),
        rebuildTable({
          from: servers, to: serversV2,
          map: ({ expression }) => ({ transport: expression.text`'http'` as SqlFragment<SelectRow<typeof serversV2>["transport"]> }),
        }),
      ],
    }),
    tableVersion({ schemaVersion: releases.mcpProjectServers.version, table: serversV3, migration: rebuildTable({ from: serversV2, to: serversV3 }) }),
  ],
});
const httpHistory = defineTableHistory({
  current: http,
  versions: [tableVersion({ schemaVersion: releases.mcpServerPackages.version, table: http, migration: createTable(http) })],
});
const packageHistory = defineTableHistory({
  current: packages,
  versions: [
    tableVersion({ schemaVersion: releases.mcpServerPackages.version, table: packages, migration: createTable(packages) }),
    // npm arguments and environment move to the launch tables cli servers share, before the package tables retire.
    tableVersion({
      schemaVersion: releases.mcpProjectServers.version, table: packages,
      migration: sqlData([
        "INSERT INTO mcp_server_launch_args (server_id, position, value) SELECT server_id, position, value FROM mcp_server_package_args",
        "INSERT INTO mcp_server_launch_env (server_id, name, nonce, ciphertext, updated_at) SELECT server_id, name, nonce, ciphertext, updated_at FROM mcp_server_package_env",
      ]),
    }),
  ],
});
const packageArgsHistory = retireTableHistory(defineTableHistory({
  current: packageArgs,
  versions: [tableVersion({ schemaVersion: releases.mcpServerPackages.version, table: packageArgs, migration: createTable(packageArgs) })],
}), releases.mcpProjectServers.version);
const packageEnvHistory = retireTableHistory(defineTableHistory({
  current: packageEnv,
  versions: [tableVersion({ schemaVersion: releases.mcpServerPackageEnv.version, table: packageEnv, migration: createTable(packageEnv) })],
}), releases.mcpProjectServers.version);
const created = <Table extends TableDefinition>(table: Table, schemaVersion: number = releases.mcpProjectServers.version) => defineTableHistory({
  current: table,
  versions: [tableVersion({ schemaVersion, table, migration: createTable(table) })],
});
const commandHistory = created(commands);
const launchArgsHistory = created(launchArgs);
const launchEnvHistory = created(launchEnv);
const projectHistory = created(projects);
const threadServerHistory = created(threadServers);
// Tool picks move to the allowed table, which every allow kind shares, before this table retires.
const toolHistory = retireTableHistory(defineTableHistory({
  current: tools,
  versions: [
    tableVersion({ schemaVersion: releases.mcpServers.version, table: tools, migration: createTable(tools) }),
    tableVersion({
      schemaVersion: releases.mcpEvents.version, table: tools,
      migration: sqlData(["INSERT INTO mcp_server_allowed (server_id, kind, name) SELECT server_id, 'tool', tool_name FROM mcp_server_tools"]),
    }),
  ],
}), releases.mcpEventsRetiredTables.version);

const allowedV1 = defineTable("mcp_server_allowed", {
  server_id: text().notNull().references(servers.name, "id", { onDelete: "CASCADE" }),
  kind: enumText("tool", "event").notNull(),
  name: text().notNull(),
}, table => ({ constraints: [primaryKey([table.server_id, table.kind, table.name])] }));
const allowedV2 = defineTable("mcp_server_allowed", {
  server_id: text().notNull(),
  kind: enumText("tool", "event").notNull(),
  name: text().notNull(),
}, table => ({ constraints: [primaryKey([table.server_id, table.kind, table.name])] }));
/**
 * A tool agents may call on one server. Server `wb` (Workbench's own events) has no server row, so nothing references the server
 * table: removing a server deletes its rows itself. Events subscribed without asking were per-server rows here; they became grants
 * of the thread that asked, and the old rows were dropped rather than kept as standing permission nobody granted a thread.
 */
const allowed = defineTable("mcp_server_allowed", {
  server_id: text().notNull(),
  kind: enumText("tool").notNull(),
  name: text().notNull(),
}, table => ({ constraints: [primaryKey([table.server_id, table.kind, table.name])] }));
const allowedHistory = defineTableHistory({
  current: allowed,
  versions: [
    tableVersion({ schemaVersion: releases.mcpEvents.version, table: allowedV1, migration: createTable(allowedV1) }),
    tableVersion({ schemaVersion: releases.mcpWorkbenchEvents.version, table: allowedV2, migration: rebuildTable({ from: allowedV1, to: allowedV2 }) }),
    tableVersion({
      schemaVersion: releases.threadGrants.version, table: allowed,
      migration: [sqlData(["DELETE FROM mcp_server_allowed WHERE kind = 'event'"]), rebuildTable({ from: allowedV2, to: allowed })],
    }),
  ],
});

const eventSubscriptionsV1 = defineTable("mcp_event_subscriptions", {
  id: text().primaryKey(),
  server_id: text().notNull().references(servers.name, "id", { onDelete: "CASCADE" }),
  folder_project_id: text(),
  thread_id: text().notNull(),
  event_name: text().notNull(),
  arguments: text().notNull(),
  feed_key: text().notNull(),
  delivery: enumText("push", "poll").notNull(),
  max_per_hour: integer().notNull().nonNegative(),
  created_at: integer().notNull().nonNegative(),
}, table => ({ constraints: [unique([table.thread_id, table.feed_key])] }));
const eventSubscriptionsV2 = defineTable("mcp_event_subscriptions", {
  id: text().primaryKey(),
  server_id: text().notNull(),
  folder_project_id: text(),
  thread_id: text().notNull(),
  event_name: text().notNull(),
  arguments: text().notNull(),
  feed_key: text().notNull(),
  delivery: enumText("push", "poll").notNull(),
  max_per_hour: integer().notNull().nonNegative(),
  keep_awake: booleanInteger().notNull().default(0),
  filter: text(),
  created_at: integer().notNull().nonNegative(),
}, table => ({ constraints: [unique([table.thread_id, table.feed_key])] }));
const eventSubscriptionsV3 = evolveTable(eventSubscriptionsV2, { add: { delivery_details: text() } });
/**
 * A thread's standing subscription to one server event with its canonical arguments JSON; `feed_key` names the upstream feed it shares
 * with every subscription of the same server, folder, event and arguments. Like allowed rows, server `wb` has no server row to reference.
 * `filter` is a command run as the thread on each batch, which exit 0 lets the thread sleep through. `delivery_details` is the
 * subscriber's own text delivered with each batch, editable while subscribed. `title` is the subscriber's short name for it, and
 * `event_description` the event's description as the user approved it, so later views need no server; both are null on older rows.
 */
const eventSubscriptionsV4 = evolveTable(eventSubscriptionsV3, { add: { title: text(), event_description: text() } });
/**
 * `paused` while the user paused it. `hold_while_paused`: the subscriber asked to keep events that arrive while paused for its
 * resume; otherwise they drop.
 */
const eventSubscriptions = evolveTable(eventSubscriptionsV4, {
  add: { paused: booleanInteger().notNull().default(0), hold_while_paused: booleanInteger().notNull().default(0) },
});

/** How far one upstream feed has delivered: the last cursor its server sent, null when it never sent one. */
const eventFeeds = defineTable("mcp_event_feeds", {
  feed_key: text().primaryKey(),
  cursor: text(),
  updated_at: integer().notNull().nonNegative(),
});

/**
 * One event received for one subscription: `pending` until sent to its thread, `dispatching` while sent, then `delivered`, which
 * stays a day to drop repeats a reconnect replays.
 */
const eventReceipts = defineTable("mcp_event_receipts", {
  subscription_id: text().notNull().references(eventSubscriptions.name, "id", { onDelete: "CASCADE" }),
  event_id: text().notNull(),
  state: enumText("pending", "dispatching", "delivered").notNull(),
  occurred_at: text().notNull(),
  data: text().notNull(),
  received_at: integer().notNull().nonNegative(),
}, table => ({ constraints: [primaryKey([table.subscription_id, table.event_id])] }));

const eventRemovalNotices = defineTable("mcp_event_removal_notices", {
  id: text().primaryKey(),
  thread_id: text().notNull(),
  server_name: text().notNull(),
  event_name: text().notNull(),
  arguments: text().notNull(),
  created_at: integer().notNull().nonNegative(),
});
const eventNoticesV2 = evolveTable(eventRemovalNotices, {
  add: { kind: enumText("removed", "sleptThrough").notNull().default("removed"), detail: text() },
});
/**
 * What a thread's next input must tell it about its subscriptions, kept until then; no kind wakes the thread. `removed`, `paused`,
 * `resumed`: the user removed, paused or resumed a subscription. `sleptThrough`: its filter let the thread sleep through events, which
 * `detail` holds with the filter's verdict; kept apart from receipts so they outlive the subscription.
 */
const eventNotices = evolveTable(eventNoticesV2, {
  drop: ["kind"],
  add: { kind: enumText("removed", "paused", "resumed", "sleptThrough").notNull().default("removed") },
});

const eventSubscriptionHistory = defineTableHistory({
  current: eventSubscriptions,
  versions: [
    tableVersion({ schemaVersion: releases.mcpEvents.version, table: eventSubscriptionsV1, migration: createTable(eventSubscriptionsV1) }),
    tableVersion({
      schemaVersion: releases.mcpWorkbenchEvents.version, table: eventSubscriptionsV2,
      migration: rebuildTable({ from: eventSubscriptionsV1, to: eventSubscriptionsV2 }),
    }),
    tableVersion({
      schemaVersion: releases.mcpEventDeliveryDetails.version, table: eventSubscriptionsV3,
      migration: addColumns({ from: eventSubscriptionsV2, to: eventSubscriptionsV3, columns: ["delivery_details"] }),
    }),
    tableVersion({
      schemaVersion: releases.mcpEventTitles.version, table: eventSubscriptionsV4,
      migration: addColumns({ from: eventSubscriptionsV3, to: eventSubscriptionsV4, columns: ["title", "event_description"] }),
    }),
    tableVersion({
      schemaVersion: releases.mcpEventPause.version, table: eventSubscriptions,
      // Missing another server's event (a mention) matters; missing a tick of Workbench's own timers and polls does not.
      migration: [
        addColumns({ from: eventSubscriptionsV4, to: eventSubscriptions, columns: ["paused", "hold_while_paused"] }),
        sqlData(["UPDATE mcp_event_subscriptions SET hold_while_paused = 1 WHERE server_id <> 'wb'"]),
      ],
    }),
  ],
});
const eventNoticeHistory = defineTableHistory({
  current: eventNotices,
  versions: [
    tableVersion({ schemaVersion: releases.mcpEventRemovalNotices.version, table: eventRemovalNotices, migration: createTable(eventRemovalNotices) }),
    tableVersion({
      schemaVersion: releases.mcpWorkbenchEvents.version, table: eventNoticesV2,
      migration: addColumns({ from: eventRemovalNotices, to: eventNoticesV2, columns: ["kind", "detail"] }),
    }),
    tableVersion({ schemaVersion: releases.mcpEventPause.version, table: eventNotices, migration: rebuildTable({ from: eventNoticesV2, to: eventNotices }) }),
  ],
});
const eventFeedHistory = created(eventFeeds, releases.mcpEvents.version);
const eventReceiptHistory = created(eventReceipts, releases.mcpEvents.version);
const authHistory = defineTableHistory({
  current: auth,
  versions: [tableVersion({ schemaVersion: releases.mcpServers.version, table: auth, migration: createTable(auth) })],
});

/** The dynamically registered client for the redirect URI of its latest sign-in. */
const oauthClientsV1 = defineTable("mcp_server_oauth_clients", {
  server_id: text().primaryKey().references(servers.name, "id", { onDelete: "CASCADE" }),
  redirect_uri: text().notNull(),
  client_id: text().notNull(),
  secret_nonce: blob(),
  secret_ciphertext: blob(),
});

const oauthTokensV1 = defineTable("mcp_server_oauth_tokens", {
  server_id: text().primaryKey().references(servers.name, "id", { onDelete: "CASCADE" }),
  token_type: text().notNull(),
  access_nonce: blob().notNull(),
  access_ciphertext: blob().notNull(),
  refresh_nonce: blob(),
  refresh_ciphertext: blob(),
  expires_at: integer().nonNegative(),
  scope: text(),
  updated_at: integer().notNull().nonNegative(),
});

/** One started sign-in awaiting its provider callback, keyed by its OAuth state. */
const oauthPendingV1 = defineTable("mcp_server_oauth_pending", {
  state: text().primaryKey(),
  server_id: text().notNull().references(servers.name, "id", { onDelete: "CASCADE" }),
  redirect_uri: text().notNull(),
  verifier_nonce: blob().notNull(),
  verifier_ciphertext: blob().notNull(),
  created_at: integer().notNull().nonNegative(),
});

// `issuer` binds a registration or token set to the authorization server that issued it (null: saved before binding existed);
// `discovery_state` is the JSON discovery a started sign-in's callback must exchange its code against.
const oauthClients = evolveTable(oauthClientsV1, { add: { issuer: text() } });
const oauthTokens = evolveTable(oauthTokensV1, { add: { issuer: text() } });
const oauthPending = evolveTable(oauthPendingV1, { add: { discovery_state: text() } });

function oauthHistory<From extends TableDefinition, To extends TableDefinition>(from: From, to: To, column: string) {
  return defineTableHistory({
    current: to,
    versions: [
      tableVersion({ schemaVersion: releases.mcpServerOAuth.version, table: from, migration: createTable(from) }),
      tableVersion({ schemaVersion: releases.mcpOAuthIssuers.version, table: to, migration: addColumns({ from, to, columns: [column] }) }),
    ],
  });
}
const oauthClientHistory = oauthHistory(oauthClientsV1, oauthClients, "issuer");
const oauthTokenHistory = oauthHistory(oauthTokensV1, oauthTokens, "issuer");
const oauthPendingHistory = oauthHistory(oauthPendingV1, oauthPending, "discovery_state");

/** One file an agent downloaded from a link an MCP server sent; it lives until its thread settles. */
const downloads = defineTable("mcp_downloads", {
  id: text().primaryKey(),
  thread_id: text().notNull(),
  directory: text().notNull(),
  created_at: integer().notNull().nonNegative(),
});
/**
 * One file a thread owns until it settles: a download, a kept tool result (by its name), spilled tool output, or a file the user
 * attached. Before kinds had a column they rode in id prefixes (`kept-<name>-<uuid>`, `spill-<uuid>`).
 */
const threadFiles = defineTable("mcp_downloads", {
  id: text().primaryKey(),
  thread_id: text().notNull(),
  directory: text().notNull(),
  created_at: integer().notNull().nonNegative(),
  kind: enumText("download", "kept", "spill", "upload").notNull(),
  kept_name: text(),
}, table => ({
  constraints: [check(sql`(${table.kind} = ${literal("kept")}) = (${table.kept_name} IS NOT NULL)`)],
}));
const downloadHistory = defineTableHistory({
  current: threadFiles,
  versions: [
    tableVersion({ schemaVersion: releases.mcpDownloads.version, table: downloads, migration: createTable(downloads) }),
    tableVersion({
      schemaVersion: releases.attachedFiles.version,
      table: threadFiles,
      migration: rebuildTable({
        from: downloads, to: threadFiles,
        map: ({ from, expression }) => ({
          kind: expression.text`CASE WHEN ${from.id} LIKE 'kept-%' THEN 'kept' WHEN ${from.id} LIKE 'spill-%' THEN 'spill'
            ELSE 'download' END` as SqlFragment<SelectRow<typeof threadFiles>["kind"]>,
          kept_name: expression.text`CASE WHEN ${from.id} LIKE 'kept-%' THEN substr(${from.id}, 6, length(${from.id}) - 42)
            ELSE NULL END`,
        }),
      }),
    }),
  ],
});

export const mcpServers = serverHistory.current;
export const mcpServerHttp = httpHistory.current;
export const mcpServerPackages = packageHistory.current;
export const mcpServerCommands = commandHistory.current;
export const mcpServerLaunchArgs = launchArgsHistory.current;
export const mcpServerLaunchEnv = launchEnvHistory.current;
export const mcpServerProjects = projectHistory.current;
export const mcpThreadServers = threadServerHistory.current;
export const mcpServerAllowed = allowedHistory.current;
export const mcpEventSubscriptions = eventSubscriptionHistory.current;
export const mcpEventFeeds = eventFeedHistory.current;
export const mcpEventReceipts = eventReceiptHistory.current;
export const mcpEventNotices = eventNoticeHistory.current;
export const mcpServerAuth = authHistory.current;
export const mcpServerOAuthClients = oauthClientHistory.current;
export const mcpServerOAuthTokens = oauthTokenHistory.current;
export const mcpServerOAuthPending = oauthPendingHistory.current;
export const mcpDownloads = downloadHistory.current;
// Within one release, operations run in this order: transport tables exist before the server rebuild copies into them (102), the
// launch tables exist before the package table's copy into them, which runs before the retired package tables drop (104), and the
// allowed table exists before the tool table copies into it (120).
export const mcpServerSchemaHistory = defineSubsystemHistory([
  httpHistory, commandHistory, launchArgsHistory, launchEnvHistory, projectHistory, packageHistory, packageArgsHistory, packageEnvHistory,
  serverHistory, allowedHistory, toolHistory, authHistory, oauthClientHistory, oauthTokenHistory, oauthPendingHistory, downloadHistory,
  threadServerHistory, eventSubscriptionHistory, eventFeedHistory, eventReceiptHistory, eventNoticeHistory,
]);
