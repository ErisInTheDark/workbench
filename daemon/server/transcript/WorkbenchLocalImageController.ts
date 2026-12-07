/*
 * Exports:
 * - LOCAL_IMAGE_ROUTE: the daemon path that serves a local image file by its absolute path.
 * - MAX_LOCAL_IMAGE_BYTES: largest image file the route serves.
 * - default WorkbenchLocalImageController: serve the image file an agent read, as it is on disk now, without storing a copy.
 */
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import type http from "node:http";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { imageMimeTypeForPath } from "workbench-shared/http/image-paths";

export const LOCAL_IMAGE_ROUTE = "/daemon/local-image";
export const MAX_LOCAL_IMAGE_BYTES = 64 * 1024 * 1024;

function sendJson(response: http.ServerResponse, status: number, error: string) {
  response.writeHead(status, { "Cache-Control": "no-store", "Content-Type": "application/json; charset=utf-8" });
  response.end(JSON.stringify({ error }));
}

async function statFile(filePath: string) {
  try {
    return await stat(filePath);
  } catch {
    return null;
  }
}

export default class WorkbenchLocalImageController {
  async handleHttpRequest(request: http.IncomingMessage, response: http.ServerResponse) {
    const filePath = new URL(request.url ?? "/", "http://localhost").searchParams.get("path") ?? "";
    const mimeType = imageMimeTypeForPath(filePath);
    if (!path.isAbsolute(filePath) || !mimeType) {
      sendJson(response, 400, "Expected an absolute image file path.");
      return;
    }
    const file = await statFile(filePath);
    if (!file?.isFile() || file.size > MAX_LOCAL_IMAGE_BYTES) {
      sendJson(response, 404, "Image file not available.");
      return;
    }
    // The file can change or vanish at any time; every open shows what is on disk now.
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Length": file.size,
      "Content-Type": mimeType,
      "X-Content-Type-Options": "nosniff",
    });
    await pipeline(createReadStream(filePath), response);
  }
}
