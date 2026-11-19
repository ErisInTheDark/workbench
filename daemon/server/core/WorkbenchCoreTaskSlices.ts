/*
 * Exports:
 * - default createWorkbenchCoreTaskSlices: build the task slice owner on the core generation's database, subagents, Git arc ingress
 *   and thread state, and observe its runs' lifecycles until `stop`.
 */
import { logProcess } from "workbench-shared/process/process-log";
import { WorkbenchThreadIdSchema, WorkbenchTurnIdSchema, type ProjectId, type WorkbenchThreadId } from "workbench-shared/workbench/identity";
import type { ThreadRuntime } from "workbench-shared/workbench/thread/thread-state";
import type { ThreadSummaryFacts } from "workbench-shared/workbench/thread/thread-summary";
import { isWorkbenchTaskSlicePending } from "workbench-shared/workbench/thread/thread-task-slice";
import type { DaemonDatabaseRegistration } from "../daemon-runtime-objects";
import type WorkbenchGitArcFeature from "../git/WorkbenchGitArcFeature";
import type WorkbenchSubagentFeature from "../subagents/WorkbenchSubagentFeature";
import WorkbenchTaskSliceController from "../thread/WorkbenchTaskSliceController";
import type WorkbenchThreadStateController from "../thread/WorkbenchThreadStateController";
import type WorkbenchCoreThreadLookup from "./WorkbenchCoreThreadLookup";

/** Reading a stop scans one session log; a stalled read must not hold the agent's slice call. */
const LATEST_STOP_TIMEOUT_MS = 10_000;

async function expectOk(response: Response, fallback: string) {
  if (response.ok) return;
  const failure = await response.json().catch(() => null) as { error?: unknown } | null;
  throw new Error(typeof failure?.error === "string" ? failure.error : fallback);
}

export default function createWorkbenchCoreTaskSlices(ports: {
  database: DaemonDatabaseRegistration;
  lookup: WorkbenchCoreThreadLookup;
  gitArc: Pick<WorkbenchGitArcFeature, "executeRequest" | "checkActiveClaimPaths">;
  subagents: Pick<WorkbenchSubagentFeature, "handleRequest" | "listRelationships">;
  threadState: Pick<WorkbenchThreadStateController, "handleRequest" | "reportTaskSliceWait" | "subscribe">;
  stopThread(threadId: WorkbenchThreadId): Promise<void>;
  publishRuntime(threadId: string, change: Partial<ThreadRuntime>): void;
  setSummaryFacts(threadId: string, facts: ThreadSummaryFacts): void;
}) {
  const { lookup } = ports;
  const children = async (parentThreadId: WorkbenchThreadId, projectId: ProjectId) =>
    (await ports.subagents.listRelationships(projectId)).subagents.filter(record => record.parentThreadId === parentThreadId);
  const controller = new WorkbenchTaskSliceController({
    store: command => ports.database.executeTaskSlices(command),
    owner: async threadId => {
      const [identity, entry, harness] = await Promise.all([lookup.identity(threadId), lookup.entry(threadId), lookup.harness(threadId)]);
      if (!identity || entry?.entryKind !== "thread" || !harness) return null;
      const thread = await lookup.provider(harness).threads.read(identity.threadId, { background: true });
      return { threadId: identity.threadId, projectId: identity.projectId, cwd: thread.cwd };
    },
    changed: (threadId, taskSlices) => {
      ports.setSummaryFacts(threadId, { pendingTaskSliceCount: taskSlices.filter(isWorkbenchTaskSlicePending).length });
      ports.publishRuntime(threadId, { taskSlices });
    },
    latestStop: async threadId => {
      const harness = await lookup.harness(threadId);
      return harness ? await lookup.provider(harness).threads.latestStop?.(threadId, AbortSignal.timeout(LATEST_STOP_TIMEOUT_MS)) ?? null : null;
    },
    uncoveredClaims: async (owner, absolutePaths) =>
      (await ports.gitArc.checkActiveClaimPaths(owner.cwd, owner.threadId, absolutePaths)).uncoveredPaths,
    runs: {
      create: async ({ parentThreadId, cwd, profileId, name, title, message }) => {
        const response = await ports.subagents.handleRequest({
          jsonrpc: "2.0", id: null, method: "workbench/subagent/create",
          params: { callerThreadId: parentThreadId, cwd, profileId, name, title, message, userVisibleSimpleVersion: `The user started ${name} on a task slice.` },
        });
        if (response.error) throw new Error(response.error.message);
        const result = response.result as { threadId?: unknown } | undefined;
        return WorkbenchThreadIdSchema.parse(result?.threadId);
      },
      unsettledNames: async (parentThreadId, projectId) => {
        const names = new Set<string>();
        for (const record of await children(parentThreadId, projectId)) {
          const entry = await lookup.entry(record.threadId);
          if (!entry || entry.entryKind !== "subagent" || !entry.lifecycle.settled) names.add(record.name.trim().toLocaleLowerCase());
        }
        return names;
      },
      name: async (parentThreadId, projectId, threadId) =>
        (await children(parentThreadId, projectId)).find(record => record.threadId === threadId)?.name ?? null,
      transferClaims: async ({ parentThreadId, cwd, childName, paths }) => await expectOk(await ports.gitArc.executeRequest({
        action: "arcTransferClaims", cwd, threadId: parentThreadId, destination: { kind: "subagent", name: childName }, paths: [...paths],
      }), "Moving the slice's claims to its subagent failed."),
      adoptClaims: async ({ parentThreadId, cwd, childName, paths }) => await expectOk(await ports.gitArc.executeRequest({
        action: "arcAdoptSource", cwd, threadId: parentThreadId, source: { kind: "subagent", name: childName }, paths: [...paths],
      }), "Bringing the slice's claims back from its subagent failed."),
      lock: async (projectId, threadId, pinned) => {
        const response = await ports.threadState.handleRequest("task-slices", {
          method: "workbench/thread-state/pin/set", projectId, threadId, pinned,
        });
        if (response.error) throw new Error(response.error.message);
      },
      stop: threadId => ports.stopThread(threadId),
    },
    activeTurn: async threadId => {
      const harness = await lookup.harness(threadId);
      const turn = harness ? await lookup.provider(harness).threads.latestTurn(threadId) : null;
      return turn?.status === "inProgress" ? WorkbenchTurnIdSchema.parse(turn.id) : null;
    },
    reportWait: (projectId, threadId, sliceId, turnId) => ports.threadState.reportTaskSliceWait(projectId, threadId, sliceId, turnId),
    now: Date.now,
  });
  // A run's own lifecycle decides its slice: completing resolves it, a user stop hands its claims back.
  const stop = ports.threadState.subscribe((_projectId, entry) => {
    if (entry.entryKind !== "subagent" || !entry.pinned) return;
    const outcome = entry.lifecycle.kind === "completed" ? "completed" : entry.lifecycle.kind === "stopped" ? "stopped" : null;
    if (!outcome) return;
    void controller.observeRun(entry.parentThreadId, entry.threadId, outcome).catch((error: unknown) =>
      logProcess({ source: "THREAD", subject: `${entry.threadId} task slice run ${outcome}`, status: "failed", error }));
  });
  return { controller, stop };
}
