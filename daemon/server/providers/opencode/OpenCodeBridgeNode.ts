/*
 * Exports:
 * - default OpenCodeBridgeNode: own OpenCode event subscription, canonical reconciliation, WB thread operations and their stored
 *   listing marks, Workbench's provider config layer, and the once-per-lifetime turn usage backfill.
 */
import ReloadableNode from "../../runtime/ReloadableNode";
import OpenCodeProvider from "./OpenCodeProvider";
import OpenCodeEventController from "./OpenCodeEventController";
import OpenCodeEventStreamController from "./OpenCodeEventStreamController";
import OpenCodeThreadOperations from "./OpenCodeThreadOperations";
import OpenCodeTranscriptAdapter from "./OpenCodeTranscriptAdapter";
import OpenCodeManagedSessionController from "./OpenCodeManagedSessionController";
import OpenCodeCustomModelsController from "./OpenCodeCustomModelsController";
import type { DaemonProcessContext } from "../../daemon-process-context";
import type { DaemonProviderNotification, DaemonRuntimeObjects } from "../../daemon-runtime-objects";
import { logProcess } from "workbench-shared/process/process-log";
import { OpenCodePatchObservationSchema } from "./opencode-workbench-rpc";
import { setTimeout as delay } from "node:timers/promises";
import type { ClientError } from "@opencode/client";
import { selectRows, upsertRow } from "workbench-shared/database/workbench-database-statements";
import { openCodeListingMarks } from "../../lib/workbench/database/schema/opencode-provider-schema";

/** The longest stats range; older turns are never shown, so their usage is not worth recovering. */
const USAGE_BACKFILL_WINDOW_MS = 365 * 24 * 60 * 60 * 1000;

/** The OpenCode client loads lazily with the service, so its error class is matched by shape. */
function isTransportFailure(error: unknown): error is ClientError {
  return error instanceof Error && error.name === "ClientError" && "reason" in error && error.reason === "Transport";
}

export default ReloadableNode.define<DaemonProcessContext, DaemonRuntimeObjects, DaemonProviderNotification>()({
  access: "agent",
  children: [OpenCodeProvider],
  create: (context, build) => {
    const service = build.get("openCodeService");
    const lifetime = new AbortController();
    let stream: OpenCodeEventStreamController;
    let usageBackfill: Promise<void> | null = null;
    const acquire = async () => {
      const client = await service.acquire(lifetime.signal);
      stream.start();
      // Only once OpenCode is already in use, so the backfill never starts the service itself.
      usageBackfill ??= backfillUsage();
      return client;
    };
    const backfillUsage = async () => {
      const startedAt = Date.now();
      try {
        const threadIds = await build.get("database").readStaleTurnUsageThreadIds("opencode", startedAt - USAGE_BACKFILL_WINDOW_MS);
        let failed = 0;
        let firstError: unknown;
        for (const threadId of threadIds) {
          if (lifetime.signal.aborted) return;
          try {
            await threads.hydrateUsage(threadId);
          } catch (error) {
            if (lifetime.signal.aborted) return;
            failed++;
            firstError ??= error;
          }
        }
        if (!threadIds.length) return;
        logProcess({
          source: "OPENCODE", subject: "turn usage backfill", status: failed ? "failed" : "repaired",
          elapsedMs: Date.now() - startedAt, detail: `${threadIds.length - failed} of ${threadIds.length} threads`,
          ...(failed ? { error: firstError } : {}),
        });
      } catch (error) {
        if (!lifetime.signal.aborted) logProcess({ source: "OPENCODE", subject: "turn usage backfill", status: "failed", error });
      }
    };
    const transcript = new OpenCodeTranscriptAdapter({
      threads: build.get("threadIdentity"),
      items: build.get("transcriptIdentity"),
      transcript: build.get("transcript"),
      assets: build.get("database"),
      modelContext: async (model, directory) => {
        const catalog = await service.readModelCatalog(directory);
        return catalog.models.find(candidate =>
          candidate.providerID === model.providerID && candidate.modelID === model.id
        )?.limit.context ?? null;
      },
    });
    const reader = build.get("transcriptReader");
    const readWorkingRecords = () => build.get("database").readThreadStateRecords({
      selection: "working", provider: "opencode",
    });
    const managed = new OpenCodeManagedSessionController({
      acquire,
      instructions: build.get("threadInstructions"),
      readInstructionTools: () => build.run("mcp", mcp => mcp.listInstructionTools(), "OpenCode instruction tool catalogue"),
      workbenchRoot: context.legacyMigrationProjectRoot,
    });
    const threads = new OpenCodeThreadOperations({
      acquire,
      observe: async facts => {
        await build.get("providerObservations").observe("opencode", facts);
      },
      identities: build.get("threadIdentity"),
      projects: build.get("projectCatalog"),
      questionnaires: build.get("questionnaires"),
      state: build.get("threadState"),
      managed,
      transcript,
      reader,
      reconciliation: build.get("transcriptReconciliation"),
      readWorkingRecords,
      readProviderCursor: (threadId, turnId) => build.get("database").readTranscriptProviderCursor!(threadId, turnId),
      readTurnNativeSessions: threadId => build.get("database").readTurnNativeThreadIds(threadId, "opencode"),
      signal: lifetime.signal,
      collectInputContext: async (threadId, trigger, deliver, signal) => {
        await build.get("agentContext").collect({ harness: "opencode", threadId }, trigger, signal, async (_target, text) => {
          deliver(text);
          return "admitted";
        });
      },
      listingMarks: {
        read: async locationKey => (await build.get("database").query(
          selectRows(openCodeListingMarks, { where: { location_key: locationKey } }),
        ))[0]?.newest_updated_at ?? null,
        write: async (locationKey, updatedAt) => {
          await build.get("database").executeTransaction([upsertRow(openCodeListingMarks,
            { location_key: locationKey, newest_updated_at: updatedAt },
            { conflictColumns: ["location_key"], updateColumns: ["newest_updated_at"] })]);
        },
      },
    });
    const events = new OpenCodeEventController({
      broadcast: notification => context.broadcastProviderNotification("opencode", notification),
      invalidateModelCatalogs: () => service.invalidateModelCatalogs(),
      observe: facts => build.get("providerObservations").observe("opencode", facts),
      threads,
      transcript,
    });
    stream = new OpenCodeEventStreamController({
      subscribe: signal => ({
        async *[Symbol.asyncIterator]() {
          const client = await service.acquire(signal);
          try {
            yield* client.event.subscribe({ signal });
          } catch (error) {
            // A connection-level failure means the service process is gone; the reconnect then starts a fresh one.
            if (isTransportFailure(error)) service.markUnreachable(client);
            throw error;
          }
        },
      }),
      reconcile: ({ signal, wasTouched, sessionID }) => events.reconcileConnection(signal, wasTouched, sessionID),
      onEvent: async event => {
        if (String(event.type) === "rpc.workbench.patchPreview") {
          const parsed = OpenCodePatchObservationSchema.safeParse("data" in event ? event.data : undefined);
          if (!parsed.success) logProcess({ source: "OPENCODE", subject: "companion file-preview observation", status: "invalid" });
          else events.acceptPatchPreview(parsed.data);
        } else await events.accept(event);
      },
      waitBeforeRetry: signal => delay(1000, undefined, { signal }),
      log: logProcess,
    });
    const customModels = new OpenCodeCustomModelsController({
      database: build.get("database"),
      layer: () => service.workbenchConfig,
      client: () => service.acquire(lifetime.signal),
      reload: () => service.reloadConfiguration(),
    });
    return {
      hasPendingWork: () => stream.hasPendingWork() || threads.hasPendingWork(),
      registrations: {
        openCodeCustomModels: customModels,
        openCodeThreadOperations: threads,
        openCodeModelCatalog: {
          read: async (directory, options) => {
            stream.start();
            return service.readModelCatalog(directory, options);
          },
        },
      },
      start: async () => {
        // SQLite is the truth; the file OpenCode loads is regenerated in case it was lost or edited by hand.
        void customModels.publish().catch(error => logProcess({ source: "OPENCODE", subject: "provider config publish", status: "failed", error }));
        if ((await readWorkingRecords()).length) stream.start();
      },
      dispose: async () => {
        lifetime.abort(new Error("OpenCode bridge disposed."));
        await Promise.all([stream.dispose(), threads.settle(), usageBackfill]);
        events.dispose();
      },
    };
  },
  description: "Reload OpenCode request and event translation.",
  lifecycle: "atomic",
  provides: ["openCodeThreadOperations", "openCodeModelCatalog", "openCodeCustomModels"],
  requires: [
    "openCodeService", "projectCatalog", "questionnaires", "threadIdentity", "transcriptIdentity",
    "threadState", "transcript", "transcriptReader", "providerObservations", "transcriptReconciliation", "database",
    "threadInstructions", "agentContext",
  ],
  safeAll: true,
  scope: "server:opencode",
});
