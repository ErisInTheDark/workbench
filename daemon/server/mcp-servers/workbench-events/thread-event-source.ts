/*
 * Exports:
 * - WorkbenchThreadRestState: how a thread came to rest, or `working` while it may still continue by itself.
 * - threadRestState: one lifecycle's rest state; interrupted turns and usage-limited failures resume by themselves, so they still work.
 * - default threadsDoneEventSource: `threads.done`, one event once any or all of some local threads are at rest, already or later, then ends.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchThreadLifecycle } from "workbench-shared/workbench/thread/thread-state";
import { McpEventSubscriptionCompletedError } from "../McpServerConnection";
import { defineWorkbenchEventSource, untilAborted, type WorkbenchEventThread } from "./workbench-event-source";

const REST_STATES = ["completed", "blocked", "needsInput", "needsAttention", "failed", "stopped", "settled", "gone"] as const;
export type WorkbenchThreadRestState = typeof REST_STATES[number] | "working";

export function threadRestState(lifecycle: WorkbenchThreadLifecycle | null): WorkbenchThreadRestState {
  if (!lifecycle) return "gone";
  if (lifecycle.settled) return "settled";
  switch (lifecycle.kind) {
    case "working": return "working";
    case "completed": return "completed";
    case "stopped": return "stopped";
    case "needsAttention":
      switch (lifecycle.reason) {
        case "agentBlocked": return "blocked";
        case "pendingInput": return "needsInput";
        case "interrupted": return "working";
        case "providerFailed": return lifecycle.resumeAt === undefined ? "failed" : "working";
        default: return "needsAttention";
      }
  }
}

const ThreadsDoneArgumentsSchema = z.object({
  threads: z.array(z.string().min(1)).min(1).max(50).describe("Thread ids on this daemon to watch."),
  mode: z.enum(["any", "all"]).default("any").describe("Fire once any one, or all, of them are at rest."),
}).strict();

export default defineWorkbenchEventSource({
  name: "threads.done",
  description: "Fires once any or all of these threads on this daemon are at rest (completed, blocked, needing input or attention, failed, stopped, settled or gone), including already, then ends. Interrupted and usage-limited turns still count as working, since they resume by themselves.",
  present: args => ({ threads: args.threads }),
  arguments: ThreadsDoneArgumentsSchema,
  payload: z.object({
    mode: z.enum(["any", "all"]),
    threads: z.array(z.object({ threadId: z.string(), title: z.string().nullable(), state: z.enum([...REST_STATES, "working"]) })),
  }),
  stream: async (args, { cursor, listener, signal }, environment) => {
    const known = new Map<string, WorkbenchEventThread | null>();
    const done = Promise.withResolvers<void>();
    const check = () => {
      const states = args.threads.map(threadId => threadRestState(known.get(threadId)?.lifecycle ?? null));
      if (args.mode === "any" ? states.some(state => state !== "working") : states.every(state => state !== "working")) done.resolve();
    };
    // Changes that land while the first reads run are kept, since they are newer.
    const stop = environment.threadChanges(thread => {
      if (!args.threads.includes(thread.threadId)) return;
      known.set(thread.threadId, thread);
      check();
    });
    try {
      await Promise.all(args.threads.map(async threadId => {
        const thread = await environment.thread(threadId);
        if (!known.has(threadId)) known.set(threadId, thread);
      }));
      listener.active({ cursor, truncated: false });
      check();
      await Promise.race([done.promise, untilAborted(signal)]);
    } finally {
      stop();
    }
    if (signal.aborted) return;
    const firedAt = new Date(environment.now()).toISOString();
    listener.event({
      eventId: `threads.done:${args.mode}:${args.threads.join(",")}`, name: "threads.done", timestamp: firedAt, cursor: null,
      data: {
        mode: args.mode,
        threads: args.threads.map(threadId => {
          const thread = known.get(threadId) ?? null;
          return { threadId, title: thread?.title ?? null, state: threadRestState(thread?.lifecycle ?? null) };
        }),
      },
    });
    throw new McpEventSubscriptionCompletedError("The watched threads came to rest.");
  },
});
