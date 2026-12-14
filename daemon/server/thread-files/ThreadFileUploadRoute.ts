/*
 * Exports:
 * - THREAD_FILE_UPLOAD_ROUTE: the daemon path an app streams one attached file to.
 * - default ThreadFileUploadRoute: admit one streamed upload for a thread and answer where the agent can read it.
 */
import type http from "node:http";
import type { Readable } from "node:stream";
import { z } from "workbench-shared/schema";
import { THREAD_UPLOAD_MAX_BYTES, type ThreadUpload } from "./ThreadToolFileStore";

export const THREAD_FILE_UPLOAD_ROUTE = "/daemon/thread-files/upload";

const query = z.object({
  threadId: z.string().min(1),
  uploadId: z.uuid(),
  name: z.string().min(1).max(1024),
});

function sendJson(response: http.ServerResponse, status: number, value: object) {
  if (response.headersSent || response.writableEnded) return;
  response.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify(value));
}

export default class ThreadFileUploadRoute {
  constructor(private readonly receive: (
    threadId: string, uploadId: string, name: string, body: Readable, signal: AbortSignal,
  ) => Promise<ThreadUpload>) {}

  async handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    const parsed = query.safeParse(Object.fromEntries(new URL(request.url ?? "/", "http://localhost").searchParams));
    if (!parsed.success) {
      request.resume();
      sendJson(response, 400, { error: "An upload needs its thread, upload id and file name." });
      return;
    }
    const declared = Number(request.headers["content-length"]);
    if (Number.isFinite(declared) && declared > THREAD_UPLOAD_MAX_BYTES) {
      request.resume();
      sendJson(response, 413, { error: `The file is larger than ${THREAD_UPLOAD_MAX_BYTES} bytes.` });
      return;
    }
    const cancellation = new AbortController();
    const abandoned = () => { if (!request.complete) cancellation.abort(); };
    request.once("close", abandoned);
    try {
      const { threadId, uploadId, name } = parsed.data;
      const saved = await this.receive(threadId, uploadId, name, request, cancellation.signal);
      sendJson(response, 200, { name: saved.name, path: saved.path });
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message.slice(0, 512) : "The upload failed." });
    } finally {
      request.off("close", abandoned);
    }
  }
}
