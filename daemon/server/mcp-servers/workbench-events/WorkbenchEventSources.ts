/*
 * Exports:
 * - WORKBENCH_EVENT_SOURCES: every event Workbench offers as server `wb`: timers, thread completion, new or accumulated feedback, Git
 *   arc proposals and sandboxed scripts.
 * - default WorkbenchEventSources: Workbench's own events as an in-process MCP events server: validates and normalises subscribe
 *   arguments, presents them for permission requests, says which events coalesce, and streams each subscription from its source,
 *   resolving unexpired former names so subscriptions stored before a rename keep streaming.
 */
import type { McpServerEventsPort } from "../McpServerConnection";
import feedbackEventSource from "./feedback-event-source";
import proposalsEventSource from "./proposal-event-source";
import scriptEventSource from "./script-event-source";
import threadsDoneEventSource from "./thread-event-source";
import timerEventSource from "./timer-event-source";
import type { WorkbenchEventEnvironment, WorkbenchEventSource } from "./workbench-event-source";

export const WORKBENCH_EVENT_SOURCES: readonly WorkbenchEventSource[] = [
  timerEventSource, threadsDoneEventSource, feedbackEventSource, proposalsEventSource, scriptEventSource,
];

export default class WorkbenchEventSources {
  readonly #sources: ReadonlyMap<string, WorkbenchEventSource>;

  constructor(private readonly environment: WorkbenchEventEnvironment, sources: readonly WorkbenchEventSource[] = WORKBENCH_EVENT_SOURCES) {
    this.#sources = new Map(sources.map(source => [source.type.name, source]));
  }

  /** Subscribe arguments as stored, validated by their source; throws why when an event is unknown or its arguments are invalid. */
  accept(event: string, args: Record<string, unknown>, caller: { threadId: string }) {
    return this.#source(event).accept(args, caller, this.environment.now());
  }

  /** What accepted arguments mean to the person approving the subscription; null when the event says it all. */
  present(event: string, args: Record<string, unknown>) {
    return this.#source(event).present(args);
  }

  /** Whether a thread's undelivered events of this type collapse into the newest and a count; false for unknown events. */
  coalesces(event: string) {
    return this.#find(event)?.coalesces ?? false;
  }

  /** The events surface for subscriptions made from one folder (daemon project). */
  port(projectId: string | null): McpServerEventsPort {
    return {
      heartbeats: false,
      list: async () => [...this.#sources.values()].map(source => source.type),
      poll: async () => { throw new Error("Workbench events are pushed, never polled."); },
      stream: async (request, listener, signal) => {
        await this.#source(request.name).stream(request.arguments, { projectId, cursor: request.cursor, listener, signal }, this.environment);
      },
    };
  }

  #find(event: string) {
    const now = this.environment.now();
    return this.#sources.get(event) ?? [...this.#sources.values()]
      .find(source => source.formerNames.some(former => former.name === event && now < Date.parse(former.until)));
  }

  #source(event: string) {
    const source = this.#find(event);
    if (!source) throw new Error(`Workbench offers no event named ${event}. List them with mcp_events on server wb.`);
    return source;
  }
}
