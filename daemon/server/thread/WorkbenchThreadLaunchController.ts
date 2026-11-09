/*
 * Exports:
 * - default WorkbenchThreadLaunchController: own one durable create-and-first-input attempt per immutable launch ID, rejecting mismatched skill activations before reserving, listing the created thread under its launch and first message, and recording addressed feedback once accepted.
 */
import {
  WorkbenchThreadLaunchRequestSchema,
  type WorkbenchThreadLaunchRequest,
  type WorkbenchThreadLaunchLocation,
  type WorkbenchThreadLaunchState,
} from "workbench-shared/workbench/thread/thread-launch";
import { areDeeplyEqual } from "workbench-shared/workbench/deep-equality";
import type { ProcessLogPort } from "workbench-shared/process/process-log";
import type { ThreadPayload, WorkbenchSkillSummary } from "workbench-shared/types";
import { assertWorkbenchSkillActivations } from "workbench-shared/workbench/thread/thread-skill-mentions";
import type WorkbenchDatabaseController from "../database/WorkbenchDatabaseController";
import type WorkbenchProjectCatalogController from "../project/WorkbenchProjectCatalogController";
import type WorkbenchThreadAddressedFeedbackController from "./WorkbenchThreadAddressedFeedbackController";
import type WorkbenchThreadStateFeature from "./WorkbenchThreadStateFeature";
import { WorkbenchThreadCreationNotDispatchedError } from "workbench-shared/workbench/provider/provider-thread";
import type WorkbenchThreadActionController from "./WorkbenchThreadActionController";

export default class WorkbenchThreadLaunchController {
  private readonly active = new Map<string, Promise<WorkbenchThreadLaunchState>>();
  private accepting = true;

  constructor(private readonly owners: {
    /** Skills a message in the project can activate; claimed first-input activations are checked against them. */
    readProjectSkills(projectId: string): Promise<readonly WorkbenchSkillSummary[]>;
    database: Pick<WorkbenchDatabaseController, "reserveThreadLaunch" | "readThreadLaunch" | "advanceThreadLaunch">;
    projects: Pick<WorkbenchProjectCatalogController, "resolveProjectById">;
    actions: Pick<WorkbenchThreadActionController, "handle" | "createForLaunch">;
    threadState: Pick<WorkbenchThreadStateFeature, "admitLaunchedThread">;
    addressedFeedback: Pick<WorkbenchThreadAddressedFeedbackController, "record">;
    log: ProcessLogPort;
  }) {}

  async launch(value: WorkbenchThreadLaunchRequest): Promise<WorkbenchThreadLaunchState> {
    if (!this.accepting) throw new Error("Thread launch owner is draining.");
    const parsed = WorkbenchThreadLaunchRequestSchema.parse(value);
    const retained = await this.owners.database.readThreadLaunch(parsed.launchId);
    if (retained && !areDeeplyEqual(retained.request, parsed)) {
      throw new Error("Launch ID belongs to a different saved intent.");
    }
    // A claimed skill mismatch rejects before anything is reserved, so no thread exists for a launch that cannot send.
    const claimed = parsed.messageContext?.activatedSkillPaths;
    if (!retained && claimed) {
      assertWorkbenchSkillActivations(claimed, parsed.firstInput.flatMap(part => part.type === "text" ? [part.text] : []),
        await this.owners.readProjectSkills(parsed.projectId));
    }
    const location = retained?.location ?? await this.captureLocation(parsed.projectId);
    const state = await this.owners.database.reserveThreadLaunch(parsed, location);
    const existing = this.active.get(parsed.launchId);
    if (existing) return await existing;
    if (state.phase !== "prepared" && state.phase !== "created") return state;
    const stored = await this.owners.database.readThreadLaunch(parsed.launchId);
    if (!stored) throw new Error("Reserved launch was not readable.");
    const operation = this.run(stored.request, stored.location, state);
    this.active.set(parsed.launchId, operation);
    try { return await operation; }
    finally { if (this.active.get(parsed.launchId) === operation) this.active.delete(parsed.launchId); }
  }

  private async captureLocation(projectId: WorkbenchThreadLaunchRequest["projectId"]) {
    const project = await this.owners.projects.resolveProjectById(projectId);
    return { rootPath: project.rootPath, roots: project.roots.map(root => root.rootPath) };
  }

  async read(launchId: string) {
    return (await this.owners.database.readThreadLaunch(launchId))?.state ?? null;
  }

  hasPendingWork() { return this.active.size > 0; }

  beginRuntimeDrain() { this.accepting = false; }

  async dispose() {
    this.beginRuntimeDrain();
    const results = await Promise.allSettled([...this.active.values()]);
    const failures = results.filter((result): result is PromiseRejectedResult => result.status === "rejected");
    if (failures.length) throw new AggregateError(failures.map(result => result.reason), "Thread launch disposal found unsettled failures.");
  }

  /** The thread already started; losing this record only hides the delete-feedback row, so it warns instead of failing the launch. */
  private async recordAddressedFeedback(threadId: string, request: WorkbenchThreadLaunchRequest) {
    if (!request.addressedFeedback?.length) return;
    try {
      await this.owners.addressedFeedback.record(threadId, request.addressedFeedback);
    } catch (error) {
      this.owners.log({ source: "THREAD", subject: `${threadId} addressed feedback record`, status: "failed", error });
    }
  }

  /** Listing is presentation: the thread exists either way, so a failure warns instead of failing the launch. */
  private async admitCreatedThread(thread: ThreadPayload, request: WorkbenchThreadLaunchRequest) {
    const preview = request.firstInput.find(part => part.type === "text" && part.text.trim());
    try {
      await this.owners.threadState.admitLaunchedThread(request.projectId, thread, {
        launchId: request.launchId, ...(preview?.type === "text" ? { firstMessagePreview: preview.text } : {}),
      });
    } catch (error) {
      this.owners.log({ source: "THREAD", subject: `${thread.id} launch listing`, status: "failed", error });
    }
  }

  private async run(request: WorkbenchThreadLaunchRequest,
    location: WorkbenchThreadLaunchLocation, initial: WorkbenchThreadLaunchState) {
    let state = initial;
    let dispatched = false;
    let createdThreadId: string | null = null;
    try {
      if (state.phase === "prepared") {
        state = await this.owners.database.advanceThreadLaunch(request.launchId, "prepared", {
          phase: "creating", launchId: request.launchId,
        });
        dispatched = true;
        const thread = await this.owners.actions.createForLaunch({
          projectId: request.projectId,
          profile: { kind: "snapshot", selection: request.profile },
          ...(request.creationContext ? { context: request.creationContext } : {}),
          ...(request.additionalWritableRoots ? { additionalWritableRoots: request.additionalWritableRoots } : {}),
        }, request.launchId, location);
        createdThreadId = thread.id;
        const recorded = await this.owners.database.readThreadLaunch(request.launchId);
        if (recorded?.state.phase !== "created" || recorded.state.threadId !== thread.id) {
          throw new Error("Created thread was not bound to its launch during identity admission.");
        }
        state = recorded.state;
        await this.admitCreatedThread(thread, request);
      }
      if (state.phase !== "created") return state;
      const sending = await this.owners.database.advanceThreadLaunch(request.launchId, "created", {
        phase: "sending", launchId: request.launchId, threadId: state.threadId,
      });
      if (sending.phase !== "sending") throw new Error("Launch did not enter first-input dispatch.");
      state = sending;
      dispatched = true;
      const result = await this.owners.actions.handle("thread/message/submit", {
        intent: "newTurn",
        threadId: sending.threadId,
        clientMessageId: request.clientMessageId,
        input: request.firstInput,
        ...(request.messageContext ? { context: request.messageContext } : {}),
      });
      if (result.kind !== "started") throw new Error("First input returned no started turn.");
      const accepted = await this.owners.database.advanceThreadLaunch(request.launchId, "sending", {
        phase: "accepted", launchId: request.launchId, threadId: sending.threadId, turnId: result.turn.id,
      });
      await this.recordAddressedFeedback(sending.threadId, request);
      return accepted;
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 512) : "Thread launch failed.";
      if (!dispatched) throw error;
      if (error instanceof WorkbenchThreadCreationNotDispatchedError && state.phase === "creating") {
        return await this.owners.database.advanceThreadLaunch(request.launchId, "creating", {
          phase: "failed", launchId: request.launchId, reason,
        });
      }
      const unknown = { phase: "unknown" as const, launchId: request.launchId,
        threadId: "threadId" in state ? state.threadId : createdThreadId, reason };
      try {
        const retained = await this.owners.database.advanceThreadLaunch(request.launchId, state.phase, unknown);
        this.owners.log({ source: "THREAD", subject: `launch ${request.launchId}`, status: "unknown", detail: "do not resend", error });
        return retained;
      } catch (settlementError) {
        const failure = new AggregateError([error, settlementError], "Thread launch outcome could not be persisted.");
        this.owners.log({ source: "THREAD", subject: `launch ${request.launchId}`, status: "unknown", detail: "do not resend; settlement unsaved", error: failure });
        throw failure;
      }
    }
  }
}
