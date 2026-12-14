/*
 * Exports:
 * - AttachmentTransferSource: the daemon a transfer streams to.
 * - AttachmentTransferContent: one saved attachment's name and chunked content.
 * - default WorkbenchAttachmentTransfers: stream a saved draft file to the daemon of the thread that will own it, retaining
 *   that daemon while it flows and aborting when it goes away, the caller cancels, or the owner disposes.
 */
import { z } from "workbench-shared/schema";
import type { WorkbenchClientStateAttachmentIdentity } from "workbench-shared/state/workbench-client-state";
import type { DaemonId } from "workbench-shared/workbench/identity";
import {
  WorkspaceAttachmentDeliverResultSchema, type WorkspaceAttachmentDeliver,
} from "workbench-shared/workbench/workspace/workspace-commands";
import type WorkbenchDaemonSource from "./WorkbenchDaemonSource";

export type AttachmentTransferSource = Pick<WorkbenchDaemonSource, "id" | "available" | "httpOrigin" | "retain" | "subscribe">;

export interface AttachmentTransferContent {
  kind: "image" | "file";
  name: string | null;
  chunks(): Iterable<Uint8Array>;
}

const UPLOAD_ROUTE = "/daemon/thread-files/upload";
const failureSchema = z.object({ error: z.string() });

export default class WorkbenchAttachmentTransfers {
  readonly #active = new Set<AbortController>();
  #closed = false;

  constructor(private readonly options: {
    sources: { get(id: DaemonId): AttachmentTransferSource | null | undefined };
    state: {
      readBrowserAttachment(browserStateId: string | undefined, identity: WorkbenchClientStateAttachmentIdentity,
        attachmentId: string): Promise<AttachmentTransferContent | null>;
      readBrowserDaemonId(browserStateId: string | undefined, daemonRegistrationId: string): Promise<DaemonId | null>;
    };
    fetcher?: typeof fetch;
  }) {}

  /** A composer or questionnaire draft's file goes to the thread that owns the draft, never anywhere the browser names. */
  async deliverDraftAttachment(request: WorkspaceAttachmentDeliver, signal?: AbortSignal) {
    const browserStateId = request.browserStateId === "shared" ? undefined : request.browserStateId;
    const content = await this.options.state.readBrowserAttachment(browserStateId, request.owner, request.attachmentId);
    if (!content || content.kind !== "file" || !content.name) throw new Error("The saved draft file is unavailable.");
    const daemonId = await this.options.state.readBrowserDaemonId(browserStateId, request.owner.daemonRegistrationId);
    if (!daemonId) throw new Error("The draft's daemon is unknown.");
    return await this.deliver(daemonId, {
      threadId: request.owner.threadId, uploadId: request.attachmentId, name: content.name, chunks: content.chunks(),
    }, signal);
  }

  /** Delivering the same upload id again answers the file the thread already has. */
  async deliver(daemonId: DaemonId, upload: { threadId: string; uploadId: string; name: string; chunks: Iterable<Uint8Array> },
    signal?: AbortSignal) {
    const source = this.options.sources.get(daemonId);
    const origin = source?.available ? source.httpOrigin : null;
    if (this.#closed || !source || !origin) throw new Error("The thread's daemon is unavailable; the file was not sent.");
    const cancellation = new AbortController();
    const cancel = () => cancellation.abort();
    signal?.addEventListener("abort", cancel, { once: true });
    this.#active.add(cancellation);
    const release = source.retain();
    const stop = source.subscribe(() => {
      if (!source.available || source.httpOrigin !== origin) cancellation.abort();
    });
    const iterator = upload.chunks[Symbol.iterator]();
    try {
      const destination = new URL(UPLOAD_ROUTE, origin);
      destination.searchParams.set("wb-daemon", source.id);
      destination.searchParams.set("threadId", upload.threadId);
      destination.searchParams.set("uploadId", upload.uploadId);
      destination.searchParams.set("name", upload.name);
      const body = new ReadableStream<Uint8Array>({
        pull(controller) {
          const next = iterator.next();
          if (next.done) controller.close();
          else controller.enqueue(next.value);
        },
      });
      const response = await (this.options.fetcher ?? fetch)(destination, {
        method: "PUT", body, duplex: "half", redirect: "manual", signal: cancellation.signal,
        headers: { "Content-Type": "application/octet-stream" },
      } as RequestInit & { duplex: "half" });
      const payload: unknown = await response.json().catch(() => null);
      if (!response.ok) {
        const failure = failureSchema.safeParse(payload);
        throw new Error(failure.success ? failure.data.error : `The thread's daemon refused the file (${response.status}).`);
      }
      return WorkspaceAttachmentDeliverResultSchema.parse(payload);
    } catch (error) {
      if (cancellation.signal.aborted) throw new Error("The file transfer was interrupted.", { cause: error });
      throw error;
    } finally {
      iterator.return?.();
      stop();
      release();
      signal?.removeEventListener("abort", cancel);
      this.#active.delete(cancellation);
    }
  }

  dispose() {
    this.#closed = true;
    for (const cancellation of this.#active) cancellation.abort();
    this.#active.clear();
  }
}
