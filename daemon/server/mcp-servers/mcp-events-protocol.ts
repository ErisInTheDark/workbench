/*
 * Exports:
 * - MCP_EVENTS_*: method names of the MCP events extension (SEP-3415), its capability key and its stream correlation key;
 *   `events/list` is read fresh on every use, so `notifications/events/list_changed` needs no handling. Servers built on the
 *   draft sketch, which declared a top-level `capabilities.events`, speak the same methods.
 * - MCP_EVENTS_ERROR_CODES: the extension's error codes a client branches on.
 * - MCP_EVENTS_HEARTBEAT_SUGGESTION_MS: the heartbeat interval a push stream asks for; the server grants its own.
 * - McpEventDelivery: a delivery mode an event type offers; Workbench uses push and poll, never webhook.
 * - McpEventType/McpEventsListResultSchema: one listed event type and an `events/list` page.
 * - McpEventOccurrence/McpEventOccurrenceSchema: one event as a poll reply or push notification carries it.
 * - McpEventsPollResultSchema: an `events/poll` reply.
 * - McpEventStreamNotificationSchemas: zod schemas of the push notifications an `events/stream` request receives.
 * - McpEventsStreamResultSchema: the empty final frame of a stream.
 * - MCP_EVENT_DATA_MAX_BYTES: the largest event payload accepted; larger occurrences are dropped as malformed.
 */
import { z } from "workbench-shared/schema";

export const MCP_EVENTS_EXTENSION = "io.modelcontextprotocol/events";
export const MCP_EVENTS_LIST = "events/list";
export const MCP_EVENTS_POLL = "events/poll";
export const MCP_EVENTS_STREAM = "events/stream";
export const MCP_EVENTS_ACTIVE = "notifications/events/active";
export const MCP_EVENTS_EVENT = "notifications/events/event";
export const MCP_EVENTS_HEARTBEAT = "notifications/events/heartbeat";
export const MCP_EVENTS_ERROR = "notifications/events/error";
export const MCP_EVENTS_TERMINATED = "notifications/events/terminated";
/** Every push notification names its stream's request id under this `_meta` key. */
export const MCP_EVENTS_SUBSCRIPTION_META = "io.modelcontextprotocol/subscriptionId";
export const MCP_EVENT_DATA_MAX_BYTES = 1_048_576;
export const MCP_EVENTS_ERROR_CODES = Object.freeze({ notFound: -32023, forbidden: -32024, unsupported: -32026 });
export const MCP_EVENTS_HEARTBEAT_SUGGESTION_MS = 30_000;

const cursor = z.string().max(4096).nullable().optional().transform(value => value ?? null);
const meta = z.object({ [MCP_EVENTS_SUBSCRIPTION_META]: z.union([z.string(), z.number()]) }).passthrough();
const errorShape = z.object({ code: z.number().int(), message: z.string().max(2000), data: z.unknown().optional() });

export const McpEventDeliverySchema = z.enum(["poll", "push", "webhook"]);
export type McpEventDelivery = z.infer<typeof McpEventDeliverySchema>;

const McpEventTypeSchema = z.object({
  name: z.string().min(1).max(256),
  description: z.string().max(8192).optional().transform(value => value ?? ""),
  delivery: z.array(z.string()).transform(modes => modes.flatMap(mode => {
    const parsed = McpEventDeliverySchema.safeParse(mode);
    return parsed.success ? [parsed.data] : [];
  })),
  inputSchema: z.record(z.string(), z.unknown()).optional().transform(value => value ?? {}),
  payloadSchema: z.record(z.string(), z.unknown()).optional().transform(value => value ?? {}),
});
export type McpEventType = z.infer<typeof McpEventTypeSchema>;

export const McpEventsListResultSchema = z.object({
  events: z.array(McpEventTypeSchema),
  nextCursor: z.string().optional(),
}).passthrough();

export const McpEventOccurrenceSchema = z.object({
  eventId: z.string().min(1).max(1024),
  name: z.string().min(1).max(256),
  timestamp: z.string().max(64),
  data: z.record(z.string(), z.unknown()),
  cursor,
}).passthrough().refine(occurrence => Buffer.byteLength(JSON.stringify(occurrence.data), "utf8") <= MCP_EVENT_DATA_MAX_BYTES, {
  message: "Event data is too large.",
});
export type McpEventOccurrence = z.infer<typeof McpEventOccurrenceSchema>;

export const McpEventsPollResultSchema = z.object({
  events: z.array(McpEventOccurrenceSchema),
  cursor,
  truncated: z.boolean().optional().transform(value => value ?? false),
  hasMore: z.boolean().optional().transform(value => value ?? false),
  nextPollMs: z.number().int().nonnegative().optional(),
}).passthrough();

export const McpEventsStreamResultSchema = z.object({}).passthrough();

export const McpEventStreamNotificationSchemas = {
  active: z.object({
    method: z.literal(MCP_EVENTS_ACTIVE),
    params: z.object({
      cursor,
      truncated: z.boolean().optional().transform(value => value ?? false),
      heartbeatMs: z.number().int().positive().optional(),
      _meta: meta,
    }).passthrough(),
  }),
  event: z.object({
    method: z.literal(MCP_EVENTS_EVENT),
    // Checked per occurrence by the receiver, so one malformed event drops alone instead of failing the notification handler.
    params: z.object({ _meta: meta }).passthrough(),
  }),
  heartbeat: z.object({ method: z.literal(MCP_EVENTS_HEARTBEAT), params: z.object({ cursor, _meta: meta }).passthrough() }),
  error: z.object({ method: z.literal(MCP_EVENTS_ERROR), params: z.object({ error: errorShape, _meta: meta }).passthrough() }),
  terminated: z.object({ method: z.literal(MCP_EVENTS_TERMINATED), params: z.object({ error: errorShape, _meta: meta }).passthrough() }),
} as const;
