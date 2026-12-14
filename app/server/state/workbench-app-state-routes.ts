/*
 * Exports:
 * - default WorkbenchAppStateRoutes: own browser-scoped draft attachment HTTP admission: chunk uploads, completion and streamed reads.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { logProcess } from "workbench-shared/process/process-log";
import { z } from "workbench-shared/schema";

import {
  WORKBENCH_BROWSER_STATE_HEADER,
  isWorkbenchBrowserStateId,
} from "workbench-shared/state/workbench-client-state";
import {
  DRAFT_ATTACHMENT_CHUNK_BYTES, DRAFT_ATTACHMENT_MAX_CHUNKS, DraftAttachmentCompletionSchema,
} from "workbench-shared/workbench/thread/draft-attachment-upload";

import WorkbenchBrowserStateRegistry from "./WorkbenchBrowserStateRegistry.ts";

const ATTACHMENT_PATH = "/api/workbench-client-state/attachment";
const MAX_JSON_BYTES = 16 * 1024;
const owner = {
  browserStateId: z.string().min(1),
  daemonRegistrationId: z.string().min(1),
  projectId: z.string().min(1),
  threadId: z.string().min(1),
  attachmentId: z.string().min(1).max(256),
};
const attachmentInput = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("composerDraft"), ...owner }),
  z.object({ kind: z.literal("questionnaireDraft"), ...owner, requestKey: z.string().min(1) }),
]);
const chunkIndex = z.string().regex(/^\d{1,4}$/u).transform(Number).pipe(z.number().max(DRAFT_ATTACHMENT_MAX_CHUNKS - 1));

function sendJson(response: ServerResponse, status: number, value: object) {
  response.writeHead(status, {
    "Cache-Control": "private, no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(value));
}

async function readBody(request: IncomingMessage, maximum: number) {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    bytes += buffer.length;
    if (bytes > maximum) throw new Error("Draft attachment request exceeds its size limit.");
    chunks.push(buffer);
  }
  return Buffer.concat(chunks);
}

async function streamChunks(response: ServerResponse, chunks: Iterable<Uint8Array>) {
  for (const chunk of chunks) {
    if (response.destroyed) return;
    if (response.write(chunk)) continue;
    await new Promise<void>(resolve => {
      const finish = () => {
        response.off("drain", finish);
        response.off("close", finish);
        resolve();
      };
      response.once("drain", finish);
      response.once("close", finish);
    });
  }
  if (!response.destroyed) response.end();
}

export default class WorkbenchAppStateRoutes {
  readonly #registry: WorkbenchBrowserStateRegistry;

  constructor(registry: WorkbenchBrowserStateRegistry) {
    this.#registry = registry;
  }

  async handle(request: IncomingMessage, response: ServerResponse, url: URL) {
    if (!url.pathname.startsWith("/api/workbench-client-state")) return false;
    const action = url.pathname === ATTACHMENT_PATH ? "read"
      : url.pathname === `${ATTACHMENT_PATH}/chunk` ? "chunk"
        : url.pathname === `${ATTACHMENT_PATH}/complete` ? "complete" : null;
    if (!action) {
      sendJson(response, 404, { error: "Unknown Workbench app-state route." });
      return true;
    }
    const method = { read: "GET", chunk: "PUT", complete: "POST" }[action];
    if (request.method !== method) {
      response.writeHead(405, { Allow: method });
      response.end();
      return true;
    }
    try {
      const rawBrowserStateId = request.headers[WORKBENCH_BROWSER_STATE_HEADER];
      if (Array.isArray(rawBrowserStateId)) throw new Error("Workbench browser state ID is invalid.");
      const browserStateId = rawBrowserStateId || undefined;
      const parsed = attachmentInput.parse(Object.fromEntries(
        [...url.searchParams].filter(([key]) => key !== "index"),
      ));
      if (parsed.browserStateId !== "shared" && !isWorkbenchBrowserStateId(parsed.browserStateId)) {
        throw new Error("Browser state ID is invalid.");
      }
      const identity = parsed.kind === "composerDraft"
        ? {
          kind: parsed.kind, daemonRegistrationId: parsed.daemonRegistrationId,
          projectId: parsed.projectId, threadId: parsed.threadId,
        }
        : {
          kind: parsed.kind, daemonRegistrationId: parsed.daemonRegistrationId,
          projectId: parsed.projectId, threadId: parsed.threadId, requestKey: parsed.requestKey,
        };
      const ownerBrowser = parsed.browserStateId === "shared" ? undefined : parsed.browserStateId;
      if (action === "read") {
        const content = await this.#registry.readBrowserAttachment(ownerBrowser, identity, parsed.attachmentId);
        if (!content) {
          sendJson(response, 404, { error: "Draft attachment is unavailable." });
          return true;
        }
        response.writeHead(200, {
          "Cache-Control": "private, no-store",
          "Content-Type": content.mediaType,
          "Content-Length": content.bytes,
          "X-Content-Type-Options": "nosniff",
        });
        await streamChunks(response, content.chunks());
        return true;
      }
      if (browserStateId !== ownerBrowser) throw new Error("Draft attachment belongs to another browser.");
      if (action === "chunk") {
        const index = chunkIndex.parse(url.searchParams.get("index"));
        await this.#registry.putBrowserAttachmentChunk(ownerBrowser, identity, parsed.attachmentId, index,
          await readBody(request, DRAFT_ATTACHMENT_CHUNK_BYTES));
        sendJson(response, 200, { accepted: true });
        return true;
      }
      const completion = DraftAttachmentCompletionSchema.parse(JSON.parse((await readBody(request, MAX_JSON_BYTES)).toString("utf8")));
      sendJson(response, 200, await this.#registry.completeBrowserAttachment(ownerBrowser, identity, parsed.attachmentId, completion));
      return true;
    } catch (error) {
      if (response.headersSent) {
        // Only the error's name: its message can quote attachment content.
        logProcess({ source: "APP", subject: "draft attachment stream", status: "failed", detail: error instanceof Error ? error.name : "unknown failure" });
        response.destroy();
        return true;
      }
      sendJson(response, 400, {
        error: error instanceof Error ? error.message.slice(0, 1_000) : "Workbench app-state request failed.",
      });
      return true;
    }
  }
}
