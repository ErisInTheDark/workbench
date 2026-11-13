---
name: mcp-servers
description: Use when writing, adding or debugging a custom MCP server for Workbench, including servers whose events wake threads.
---

<!-- Kept out of always-loaded instructions: few threads build servers. tools.md owns when agents use MCP tools; command definitions own what each does. -->

## Adding
- User adds servers on the MCP settings card: streamable-HTTP URL, npm package or command line; global or one project. There they enable tools, set sealed environment variables (stdio) or an API key header or OAuth sign-in (HTTP).
- Server you wrote: `mcp_register` its stdio command line; `mcp_reload` after each code change. HTTP server you started: `mcp_connect`, this thread only, until turn ends.
- Secrets never go in command lines or code: ask the user to add them as environment variables on the server card.

## Runtime contract
- Stdio servers run from the caller's project folder when project-scoped, home when global; one process per server and folder, shared by its threads. Project servers stop when no thread there is working, unless an event subscription holds them; only subscriptions set to keep awake stop an idle daemon sleeping.
- Project-scoped calls carry `_meta["workbench/caller"]` = `{ threadId, cwd }`; key per-thread state on it. Global servers never receive it: design them stateless across threads.
- Results: prefer structured content for data. Workbench spills oversized results to a file. Return https links for files and sign-in pages; agents fetch them with `mcp_download` or `mcp_authorize`.
- Custom transcript rendering for a server's calls: skill with MCP matchers and components; load `skill-extensions`.

## Events
Workbench speaks draft ext-events (modelcontextprotocol/ext-events), push and poll only; webhook-only event types cannot be subscribed.
- Declare `capabilities: { events: {} }`; TS SDK: `new Server(info, { capabilities: { tools: {}, events: {} } })` with zod request schemas for these methods.
- `events/list` -> `{ events: [{ name, description, delivery: ["push", "poll"], inputSchema, payloadSchema }] }`. Read fresh on every use.
- `events/stream` params `{ name, arguments, cursor }`; keep request open until `signal` aborts. Notifications, each with `_meta["io.modelcontextprotocol/subscriptionId"]` = request id:
  - `notifications/events/active` `{ cursor, truncated }` first; subscribe succeeds only after it
  - `notifications/events/event` `{ eventId, name, timestamp, data, cursor }`; `data` object up to 1 MiB
  - `notifications/events/heartbeat` `{ cursor }` at least every 30 s; 60 s silence reconnects
  - `notifications/events/terminated` `{ error }` ends subscription for good
- `events/poll` params `{ name, arguments, cursor }` -> `{ events, cursor, truncated, hasMore, nextPollMs }`; floor 1 s.
- Cursors: return replayable ones (such as source message ids); Workbench resends last cursor on reconnect, so a cursor lets server replay events missed during reloads and daemon sleep. `cursor: null` = no replay. Same `eventId` twice is dropped.
- `truncated: true` tells threads events may be missing.
- Event text reaches agents untrusted; filter senders server-side (such as an allowlist of who may ping a bot).
- Users see and remove a thread's subscriptions from its status row; the agent hears of a removal at its next input.
