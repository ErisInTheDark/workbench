/*
 * Exports:
 * - default proposalsEventSource: `proposals`, one event per Git arc proposal proposed or accepted in the subscriber's project, skipping
 *   the subscriber's own unless it lists itself.
 */
import { z } from "workbench-shared/schema";
import { defineWorkbenchEventSource, untilAborted, type WorkbenchEventThread } from "./workbench-event-source";

const ProposalStatusSchema = z.enum(["proposed", "committed"]);

const ProposalsArgumentsSchema = z.object({
  status: z.array(ProposalStatusSchema).min(1).default(["proposed", "committed"])
    .describe("Which transitions fire: proposed, committed (accepted), or both."),
  threads: z.array(z.string().min(1)).min(1).max(50).optional().describe("Only these threads' proposals; default every other thread's."),
  /** Set at subscribe time, so the subscriber's own proposals are skipped unless it lists itself. */
  subscriber: z.string().min(1).optional(),
}).strict();

type Status = z.infer<typeof ProposalStatusSchema>;

function statuses(thread: WorkbenchEventThread) {
  return new Map(thread.proposals.map(proposal => [proposal.proposalId, proposal.status] as const));
}

export default defineWorkbenchEventSource({
  name: "proposals",
  description: "Fires for each Git arc proposal proposed or accepted in this project while subscribed. Skips this thread's own unless listed in threads.",
  arguments: ProposalsArgumentsSchema,
  payload: z.object({
    threadId: z.string(), threadTitle: z.string(), proposalId: z.string(), status: ProposalStatusSchema,
    title: z.string().nullable(), commitSha: z.string().nullable(),
  }),
  normalize: (args, caller) => ({ ...args, subscriber: caller.threadId }),
  stream: async (args, { projectId, cursor, listener, signal }, environment) => {
    if (projectId === null) throw new Error("proposals needs a thread inside a project.");
    const watched = (threadId: string) => args.threads ? args.threads.includes(threadId) : threadId !== args.subscriber;
    const seen = new Map<string, Map<string, Status>>();
    // Until the baseline is read, a thread's first sighting is part of it; after, an unseen thread is new and all its proposals are.
    let baselined = false;
    const observe = (thread: WorkbenchEventThread, announce: boolean) => {
      if (thread.projectId !== projectId) return;
      const previous = seen.get(thread.threadId) ?? (baselined ? new Map<string, Status>() : null);
      seen.set(thread.threadId, statuses(thread));
      if (!announce || !baselined || !previous || !watched(thread.threadId)) return;
      for (const proposal of thread.proposals) {
        if (previous.get(proposal.proposalId) === proposal.status || !args.status.includes(proposal.status)) continue;
        listener.event({
          eventId: `${proposal.proposalId}:${proposal.status}`, name: "proposals", timestamp: new Date(environment.now()).toISOString(),
          cursor: null,
          data: {
            threadId: thread.threadId, threadTitle: thread.title, proposalId: proposal.proposalId, status: proposal.status,
            title: proposal.summary?.title ?? null, commitSha: proposal.summary?.committedSha ?? null,
          },
        });
      }
    };
    // Every proposal standing at subscribe time is the baseline; only later transitions fire.
    const stop = environment.threadChanges(thread => observe(thread, true));
    try {
      for (const thread of await environment.projectThreads(projectId)) {
        if (!seen.has(thread.threadId)) observe(thread, false);
      }
      baselined = true;
      listener.active({ cursor, truncated: false });
      await untilAborted(signal);
    } finally {
      stop();
    }
  },
});
