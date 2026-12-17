/*
 * Exports:
 * - formatMcpEventListing: agent-facing text of a server's event types (delivery, argument schema, whether the calling thread's grant
 *   subscribes without asking) and the calling thread's subscriptions to it, each with its short id, title, settings and pause.
 */
import { WorkbenchThreadEventSubscription } from "workbench-shared/workbench/thread/thread-event-subscription";
import type { McpEventType } from "./mcp-events-protocol";
import type { McpEventSubscription } from "./McpServerEvents";
import { formatMcpInputSchema } from "./mcp-input-schema-text";

export function formatMcpEventListing(input: {
  server: string;
  types: readonly McpEventType[];
  /** Events the calling thread's grants let it subscribe to without asking. */
  allowed: readonly string[];
  subscriptions: readonly McpEventSubscription[];
}) {
  const usable = (type: McpEventType) => type.delivery.includes("push") || type.delivery.includes("poll");
  const types = input.types.map(type => [
    `## ${type.name}${input.allowed.includes(type.name) ? " (granted: subscribes without asking)" : ""}${usable(type) ? "" : " (webhook only; cannot subscribe)"}`,
    ...type.description ? [type.description] : [],
    `Arguments: ${formatMcpInputSchema(type.inputSchema)}`,
  ].join("\n"));
  const subscriptions = input.subscriptions.map(subscription => [
    `- id ${WorkbenchThreadEventSubscription.shortId(subscription.id)}${subscription.title === null ? "" : ` ${JSON.stringify(subscription.title)}`}: `,
    `${subscription.event} ${subscription.arguments}, up to ${subscription.maxPerHour}/hour`,
    ...subscription.keepAwake ? [", keeps the daemon awake"] : [],
    ...subscription.holdWhilePaused ? [", holds events while paused"] : [],
    ...subscription.paused ? [", paused by the user"] : [],
    ...subscription.filter === null ? [] : [`, filter ${JSON.stringify(subscription.filter)}`],
    ...subscription.deliveryDetails === null ? [] : [`\n  delivery details: ${subscription.deliveryDetails.replace(/\n/gu, "\n  ")}`],
  ].join(""));
  return [
    `# ${input.server} events`,
    ...types.length ? types : ["It offers no events."],
    subscriptions.length ? `This thread's subscriptions:\n${subscriptions.join("\n")}` : "This thread has no subscriptions here.",
  ].join("\n\n") + "\n";
}
