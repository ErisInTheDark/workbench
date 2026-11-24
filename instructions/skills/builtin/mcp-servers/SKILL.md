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
Workbench speaks the MCP events extension (SEP-3415), push and poll only; webhook-only event types cannot be subscribed.
- Declare `capabilities.extensions["io.modelcontextprotocol/events"]: {}`; TS SDK v2: `new Server(info, { capabilities: { tools: {}, extensions: { "io.modelcontextprotocol/events": {} } } })` with 3-argument `setRequestHandler(method, { params }, handler)` for these methods. Draft-sketch `capabilities: { events: {} }` still works. On 2026-07-28 sessions every result carries `resultType: "complete"`.
- `events/list` -> `{ events: [{ name, description, delivery: ["push", "poll"], inputSchema, payloadSchema }] }`. Read fresh on every use.
- `events/stream` params `{ name, arguments, cursor, heartbeatMs }`; keep request open until `signal` aborts. Notifications, each with `_meta["io.modelcontextprotocol/subscriptionId"]` = request id:
  - `notifications/events/active` `{ cursor, truncated, heartbeatMs }` first; grant `heartbeatMs` (suggested 30 s); subscribe succeeds only after it
  - `notifications/events/event` `{ eventId, name, timestamp, data, cursor }`; `data` object up to 1 MiB
  - `notifications/events/heartbeat` `{ cursor }` every granted interval; 3 intervals of silence (60 s without a grant) reconnects
  - `notifications/events/terminated` `{ error }` ends subscription for good, except `-32026` with `data.reason: "schema_changed"`, which resubscribes
- Refuse a stream or poll with `-32024` (Forbidden) or `-32023` (NotFound) to end its subscription; other errors retry with backoff.
- `events/poll` params `{ name, arguments, cursor }` -> `{ events, cursor, truncated, hasMore, nextPollMs }`; floor 1 s.
- Cursors: return replayable ones (such as source message ids); Workbench resends last cursor on reconnect, so a cursor lets server replay events missed during reloads and daemon sleep. `cursor: null` = no replay. Same `eventId` twice is dropped.
- `truncated: true` tells threads events may be missing.
- Event text reaches agents untrusted; filter senders server-side (such as an allowlist of who may ping a bot).
- Users see and remove a thread's subscriptions from its status row; the agent hears of a removal at its next input.
