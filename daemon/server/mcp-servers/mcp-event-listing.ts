/*
 * Exports:
 * - formatMcpEventListing: agent-facing text of a server's event types (delivery, argument schema, always-allowed) and the calling
 *   thread's subscriptions to it.
 */
import type { McpEventType } from "./mcp-events-protocol";
import type { McpEventSubscription } from "./McpServerEvents";
import { formatMcpInputSchema } from "./mcp-input-schema-text";

export function formatMcpEventListing(input: {
  server: string;
  types: readonly McpEventType[];
  allowed: readonly string[];
  subscriptions: readonly McpEventSubscription[];
}) {
  const usable = (type: McpEventType) => type.delivery.includes("push") || type.delivery.includes("poll");
  const types = input.types.map(type => [
    `## ${type.name}${input.allowed.includes(type.name) ? " (always allowed)" : ""}${usable(type) ? "" : " (webhook only; cannot subscribe)"}`,
    ...type.description ? [type.description] : [],
    `Arguments: ${formatMcpInputSchema(type.inputSchema)}`,
  ].join("\n"));
  const subscriptions = input.subscriptions.map(subscription =>
    `- ${subscription.event} ${subscription.arguments}, up to ${subscription.maxPerHour}/hour`);
  return [
    `# ${input.server} events`,
    ...types.length ? types : ["It offers no events."],
    subscriptions.length ? `This thread's subscriptions:\n${subscriptions.join("\n")}` : "This thread has no subscriptions here.",
  ].join("\n\n") + "\n";
}
